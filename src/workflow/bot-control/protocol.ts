import type { ChangeLifecycleStage, WorkflowStageVerb } from '../../feishu/types.js';

export type BotTurnScope = 'dm' | 'unbound_group' | 'bound_group';

export interface BotTurnTokenPayload {
  readonly scope: BotTurnScope;
  readonly senderId: string;
  readonly chatId: string;
  readonly threadId: string;
  readonly rootMessageId: string;
  readonly messageId: string;
  readonly eventId?: string;
  readonly projectId?: string;
  readonly exp: number;
}

export interface BotControlExecResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr?: string;
}

export interface ControlSocketResponse {
  readonly ok: boolean;
  readonly stdout?: string;
  readonly stderr?: string;
}

export interface WorkflowStartRequest {
  readonly projectId: string;
  readonly chatId: string;
  readonly threadId: string;
  readonly rootMessageId: string;
  readonly messageId: string;
  readonly senderId: string;
  readonly slug: string;
  readonly baseRef?: string;
}

export type WorkflowStartResult =
  | {
      readonly ok: true;
      readonly slug: string;
      readonly worktreePath: string;
      readonly branch?: string;
      readonly codeBaseRef?: string;
      readonly codeTargetBranch?: string;
    }
  | { readonly ok: false; readonly reason: string };

export interface WorkflowFinishRequest {
  readonly projectId: string;
  readonly slug: string;
  readonly chatId: string;
  readonly threadId: string;
  readonly senderId: string;
  readonly targetBranch?: string;
  readonly commitSha?: string;
}

export type WorkflowFinishResult =
  | {
      readonly ok: true;
      readonly slug: string;
      readonly stage: 'merged';
      readonly targetBranch?: string;
      readonly commitSha?: string;
    }
  | { readonly ok: false; readonly reason: string };

export interface WorkflowAbandonRequest {
  readonly projectId: string;
  readonly slug: string;
  readonly chatId: string;
  readonly callerThreadId?: string;
  readonly senderId: string;
  readonly allowGlobalAdmin?: boolean;
}

export type WorkflowAbandonResult =
  | {
      readonly ok: true;
      readonly slug: string;
      readonly stage: 'abandoned';
    }
  | { readonly ok: false; readonly reason: string };

export const WORKFLOW_STAGE_VERBS = ['grill', 'plan', 'apply', 'verify', 'sync'] as const;

export const WORKFLOW_STAGE_VERB_TO_LIFECYCLE: Readonly<
  Record<WorkflowStageVerb, ChangeLifecycleStage>
> = {
  grill: 'intake',
  plan: 'plan_review',
  apply: 'coding',
  verify: 'verifying',
  sync: 'merging',
};

export interface WorkflowStageRequest {
  readonly projectId: string;
  readonly slug?: string;
  readonly chatId?: string;
  readonly senderId: string;
  readonly threadId: string;
  readonly rootMessageId: string;
  readonly stageVerb: WorkflowStageVerb;
  readonly workflowStage: ChangeLifecycleStage;
  readonly note?: string;
}

export type WorkflowStageResult =
  | {
      readonly ok: true;
      readonly slug?: string;
      readonly stageVerb?: WorkflowStageVerb;
      readonly workflowStage?: ChangeLifecycleStage;
      readonly message?: string;
    }
  | { readonly ok: false; readonly reason: string };

/**
 * Semantic ASCII `kebab-case` workflow slug required by `specovo-bot start <workflow-slug>`
 * (mirrors Spec-as-Source `<repo>/spec/changes/<slug>/` naming rules).
 */
export const SEMANTIC_WORKFLOW_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,47}$/;

export const SPECOVO_BOT_USAGE = [
  'Usage: specovo-bot <command> [options]',
  '',
  'Commands:',
  '  status [--project <project>] [--workflow <slug>]',
  '      Inspect accessible projects, current repo branch, active workflows, recent history, or a single workflow.',
  '  card config [--project <project>]',
  '      Send Global Config Card (Global Admin DM without --project) or Project Config Card (in-thread in bound groups).',
  '  card dashboard [--project <project>]',
  '      Ensure and refresh the single pinned Project Board in main chat + chat_tab Board Doc (or send Project Dashboard Card in Global Admin DM).',
  '  card approval --phase <plan|acceptance> --file <md-path> [--workflow <slug>]',
  '      Parse point-first TextFold review Markdown, upload any local verification screenshots, supersede any prior pending card, and post a new in-thread Approval Card.',
  '  init <project> [--repo <git-url>]',
  '      Initialize/connect a project repository for this unbound group (Group Owner / Group Admin only).',
  '  start <workflow-slug> [--base <ref>]',
  '      Start a new workflow in this bound group thread with a semantic ASCII kebab-case slug and optional Git base ref (branch, tag, or commit; defaults to current HEAD).',
  '  stage <grill|plan|apply|verify|sync> [--note "<short-status>"]',
  '      Explicitly transition the active workflow stage, refresh tasks.md progress, and update the in-thread Workflow Card + Project Board.',
  '  finish [--branch <target-branch>]',
  '      Finalize an approved, merged workflow in this bound group thread (auto-detecting target branch and commit SHA from Git): sync Cloud Docs spec mirror, tear down worktree, detach thread, Unpin Workflow Card, refresh Project Board, and broadcast Merged delivery.',
  '  finish --abandon [<workflow-slug>] [--project <project>]',
  '      Abandon an unfinished workflow (this thread when <workflow-slug> is omitted, another thread in this project by <workflow-slug>, or with --project <project> in Global Admin DM): stop subagents/Herdr, delete worktree, detach thread, Unpin Workflow Card as Abandoned, and refresh Project Board.',
].join('\n');

export function isHelpFlag(token: string | undefined): boolean {
  return token === '--help' || token === '-h' || token === 'help';
}

export function isValidStageVerb(value: string): value is WorkflowStageVerb {
  return (WORKFLOW_STAGE_VERBS as readonly string[]).includes(value);
}

export function parseFlagOption(
  args: readonly string[],
  startIndex: number,
  flagName: string,
): { value: string; nextIndex: number } | { error: string } | undefined {
  const token = args[startIndex];
  if (token === flagName) {
    const val = args[startIndex + 1]?.trim();
    if (!val || val.startsWith('-')) {
      return { error: `Missing value for ${flagName}` };
    }
    return { value: val, nextIndex: startIndex + 2 };
  }
  if (token?.startsWith(`${flagName}=`)) {
    const val = token.slice(flagName.length + 1).trim();
    if (!val || val.startsWith('-')) {
      return { error: `Missing value for ${flagName}=` };
    }
    return { value: val, nextIndex: startIndex + 1 };
  }
  return undefined;
}

export function parseStageArgs(
  args: readonly string[],
): { ok: true; stage: WorkflowStageVerb; note?: string } | { ok: false; error: string } {
  let stage: WorkflowStageVerb | undefined;
  let note: string | undefined;

  for (let i = 0; i < args.length; ) {
    const token = args[i]!;
    if (token === '--note') {
      const val = args[i + 1]?.trim();
      if (!val) {
        return { ok: false, error: 'Missing value for --note' };
      }
      note = val;
      i += 2;
      continue;
    }
    if (token.startsWith('--note=')) {
      const val = token.slice('--note='.length).trim();
      if (!val) {
        return { ok: false, error: 'Missing value for --note=' };
      }
      note = val;
      i += 1;
      continue;
    }
    if (token.startsWith('-')) {
      return {
        ok: false,
        error: `Unsupported option "${token}". Usage: specovo-bot stage <grill|plan|apply|verify|sync> [--note "<short-status>"]`,
      };
    }
    if (!stage) {
      const normalized = token.trim().toLowerCase();
      if (!isValidStageVerb(normalized)) {
        return {
          ok: false,
          error: `Invalid stage "${token}". Expected one of: ${WORKFLOW_STAGE_VERBS.join(', ')}. Usage: specovo-bot stage <grill|plan|apply|verify|sync> [--note "<short-status>"]`,
        };
      }
      stage = normalized;
      i += 1;
      continue;
    }
    return {
      ok: false,
      error: `Unexpected extra argument "${token}". Usage: specovo-bot stage <grill|plan|apply|verify|sync> [--note "<short-status>"]`,
    };
  }

  if (!stage) {
    return {
      ok: false,
      error:
        'Missing <stage>. Expected one of: grill, plan, apply, verify, sync. Usage: specovo-bot stage <grill|plan|apply|verify|sync> [--note "<short-status>"]',
    };
  }

  return {
    ok: true,
    stage,
    ...(note !== undefined ? { note } : {}),
  };
}
