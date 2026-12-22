import crypto from 'node:crypto';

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
export function parseAdminClaimCommand(text: string): { readonly isClaimCommand: true; readonly token: string } | { readonly isClaimCommand: false } {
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
