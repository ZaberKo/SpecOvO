import crypto from 'node:crypto';
import type { FeishuSdkClient } from '../feishu/types.js';
import type { SpecovoStore } from '../storage/store.js';
import { describeError } from './errors.js';

export const ADMIN_CLAIM_TOKEN_BYTES = 16;
export const ADMIN_CLAIM_TTL_MS = 15 * 60 * 1000;
export const ADMIN_CLAIM_MAX_ATTEMPTS = 5;

export type AdminClaimVerifyResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'inactive' | 'expired' | 'invalid' | 'locked' };

export interface AdminClaimTokenManagerOptions {
  readonly ttlMs?: number;
  readonly maxAttempts?: number;
  readonly now?: () => number;
}

function sha256Digest(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

/**
 * Deterministically parses a Bot DM `/claim <token>` command via whitespace tokenization
 * (zero natural-language regex heuristics). Returns the candidate token string if the DM
 * starts with `/claim`, or `undefined` for non-claim messages.
 */
export function parseAdminClaimCommand(
  text: string,
): { readonly isClaimCommand: true; readonly token: string } | { readonly isClaimCommand: false } {
  const trimmed = text.trim();
  if (!trimmed) {
    return { isClaimCommand: false };
  }
  const tokens = trimmed.split(/\s+/);
  if (tokens[0]?.toLowerCase() !== '/claim') {
    return { isClaimCommand: false };
  }
  return {
    isClaimCommand: true,
    token: tokens.length === 2 ? tokens[1]! : '',
  };
}

/**
 * In-memory, single-use Global Admin pairing token manager:
 * - Issues a 128-bit CSPRNG token (`crypto.randomBytes(16).toString('hex')`, 32 lowercase hex chars,
 *   no prefix) strictly when `feishu.jsonc` `globalAdmins` is empty.
 * - Stores only the `SHA-256` digest in RAM (never written to disk).
 * - Enforces constant-time verification (`crypto.timingSafeEqual`), 15-minute TTL, and 5-attempt lockout.
 */
export class AdminClaimTokenManager {
  private readonly ttlMs: number;
  private readonly maxAttempts: number;
  private readonly now: () => number;

  private activeDigest: Buffer | undefined;
  private expiresAtMs = 0;
  private failedAttempts = 0;

  public constructor(options: AdminClaimTokenManagerOptions = {}) {
    this.ttlMs = Math.max(1_000, options.ttlMs ?? ADMIN_CLAIM_TTL_MS);
    this.maxAttempts = Math.max(1, options.maxAttempts ?? ADMIN_CLAIM_MAX_ATTEMPTS);
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Issues a fresh 32-char lowercase hex pairing token (128-bit entropy) if and only if
   * `globalAdmins` is currently empty. Returns `undefined` if at least one Global Admin exists.
   */
  public issueIfNeeded(globalAdmins: readonly string[]): string | undefined {
    const hasAdmin = globalAdmins.some((entry) => entry.trim().length > 0);
    if (hasAdmin) {
      this.invalidate();
      return undefined;
    }
    const rawToken = crypto.randomBytes(ADMIN_CLAIM_TOKEN_BYTES).toString('hex');
    this.activeDigest = sha256Digest(rawToken);
    this.expiresAtMs = this.now() + this.ttlMs;
    this.failedAttempts = 0;
    return rawToken;
  }

  public isActive(): boolean {
    if (!this.activeDigest) {
      return false;
    }
    if (this.now() >= this.expiresAtMs) {
      this.invalidate();
      return false;
    }
    return true;
  }

  public invalidate(): void {
    this.activeDigest = undefined;
    this.expiresAtMs = 0;
    this.failedAttempts = 0;
  }

  public verifyAndConsume(candidateToken: string): AdminClaimVerifyResult {
    if (!this.activeDigest) {
      return { ok: false, reason: 'inactive' };
    }
    if (this.now() >= this.expiresAtMs) {
      this.invalidate();
      return { ok: false, reason: 'expired' };
    }
    const trimmed = candidateToken.trim();
    const candidateDigest = sha256Digest(trimmed);
    const matched =
      trimmed.length === ADMIN_CLAIM_TOKEN_BYTES * 2 &&
      crypto.timingSafeEqual(candidateDigest, this.activeDigest);
    if (matched) {
      this.invalidate();
      return { ok: true };
    }
    this.failedAttempts += 1;
    if (this.failedAttempts >= this.maxAttempts) {
      this.invalidate();
      return { ok: false, reason: 'locked' };
    }
    return { ok: false, reason: 'invalid' };
  }
}

export interface HandleAdminClaimDmOptions {
  readonly dm: {
    readonly senderId: string;
    readonly text: string;
  };
  readonly store: SpecovoStore;
  readonly claimManager: AdminClaimTokenManager;
  readonly getClient: () => FeishuSdkClient | undefined;
  readonly getBotName?: () => string | undefined;
  readonly logger: {
    info(message: string): void;
    warn(message: string): void;
  };
  readonly onClaimed?: (adminOpenId: string) => void | Promise<void>;
}

async function sendDirectTextReply(
  getClient: () => FeishuSdkClient | undefined,
  logger: { warn(message: string): void },
  recipientOpenId: string,
  text: string,
): Promise<void> {
  const client = getClient();
  if (!client) {
    return;
  }
  try {
    await client.im.message.create({
      params: { receive_id_type: 'open_id' },
      data: {
        receive_id: recipientOpenId,
        msg_type: 'text',
        content: JSON.stringify({ text }),
      },
    });
  } catch (error) {
    logger.warn(
      `Failed to send Feishu DM reply to "${recipientOpenId}": ${describeError(error)}`,
    );
  }
}

/**
 * Handles inbound Feishu Bot DMs when `globalAdmins` is not yet configured or when a user
 * sends `/claim <token>`. Returns `true` when the DM was consumed by the pairing protocol,
 * or `false` when normal Global Admin DM session routing should proceed.
 */
export async function handleAdminClaimDm(options: HandleAdminClaimDmOptions): Promise<boolean> {
  const { dm, store, claimManager, getClient, getBotName, logger, onClaimed } = options;
  const feishu = store.readFeishuConfig();
  const parsedClaim = parseAdminClaimCommand(dm.text);
  const hasAdmins = feishu.globalAdmins.some((id) => id.trim().length > 0);

  if (hasAdmins) {
    if (!parsedClaim.isClaimCommand) {
      return false;
    }
    claimManager.invalidate();
    await sendDirectTextReply(
      getClient,
      logger,
      dm.senderId,
      'Global Admin is already configured. `/claim` is permanently closed.',
    );
    return true;
  }

  if (!parsedClaim.isClaimCommand) {
    await sendDirectTextReply(
      getClient,
      logger,
      dm.senderId,
      'No Global Admin is configured yet. Check your SpecOvO host startup log and DM `/claim <token>` to claim Global Admin.',
    );
    return true;
  }

  const result = claimManager.verifyAndConsume(parsedClaim.token);
  if (!result.ok) {
    const reply =
      result.reason === 'invalid'
        ? 'Invalid claim token.'
        : 'Claim token is expired or locked. Restart `pnpm specovo start` on the host to generate a fresh one-time token.';
    await sendDirectTextReply(getClient, logger, dm.senderId, reply);
    return true;
  }

  store.updateFeishuConfig((current) => ({
    ...current,
    globalAdmins: [...new Set([...current.globalAdmins, dm.senderId])],
  }));
  logger.info(`Global Admin claimed by ${dm.senderId} via one-time pairing token`);

  const botName = getBotName?.()?.trim();
  const botMention = botName ? `@${botName}` : '@<bot-name>';
  const successLines = [
    `✓ You are now a SpecOvO Global Admin (${dm.senderId}).`,
    'You can chat with me naturally right here anytime (for example, ask to open Global Config or check all registered projects).',
    `To initialize a project repository in a Feishu group, a Group Owner or Group Admin can add me to that group and mention ${botMention} with a project name or remote Git URL.`,
  ];
  await sendDirectTextReply(getClient, logger, dm.senderId, successLines.join('\n'));

  if (onClaimed) {
    try {
      await onClaimed(dm.senderId);
    } catch (error) {
      logger.warn(
        `Failed to deliver post-claim Global Config Card to "${dm.senderId}": ${describeError(error)}`,
      );
    }
  }
  return true;
}
