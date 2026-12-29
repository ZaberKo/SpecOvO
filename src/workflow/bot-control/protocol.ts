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
  readonly noMerge?: boolean;
  readonly allowGlobalAdmin?: boolean;
}

export type WorkflowFinishResult =
  | {
      readonly ok: true;
      readonly slug: string;
      readonly stage: 'merged' | 'finished';
      readonly branch?: string;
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

export function formatSpecovoBotUsage(scope?: BotTurnScope): string {
  if (scope === 'bound_group') {
    return [
      'Usage: specovo-bot <command> [options]',
      '',
      'Project Group Scope: Automatically targets this group\'s bound project (`--project` is not used here).',
      'Workflow Resolution: Omitting `--workflow <slug>` targets the active workflow attached to this thread;',
      '                     pass `--workflow <slug>` explicitly when this thread has no active workflow.',
      '',
      'Commands:',
      '  status [--workflow <slug>]',
      '      Inspect current repo branch, currentThreadWorkflow, active workflows, recent history, or one workflow.',
      '  card config',
      '      Post this project\'s Config Card in the current thread (Maintainers edit; Members view read-only).',
      '  card dashboard',
      '      Ensure and refresh the single pinned Project Board in main chat + top chat_tab Board Doc.',
      '  card approval --phase <plan|acceptance> --file <md-path> [--workflow <slug>]',
      '      Parse point-first TextFold review Markdown, upload local screenshots, and post an in-thread Approval Card.',
      '  start <workflow-slug> [--base <ref>]',
      '      Start a new workflow in this idle thread with a unique semantic ASCII kebab-case slug and optional Git base ref.',
      '  stage <grill|plan|apply|verify|sync> [--note "<short-status>"] [--workflow <slug>]',
      '      Transition this thread\'s active workflow stage, refresh tasks.md progress, and update Workflow Card + Project Board.',
      '  finish [--branch <target-branch>] [--workflow <slug>]',
      '      Finalize a workflow whose branch is already merged into <target-branch>: verify merge ancestry, sync Cloud Docs,',
      '      delete worktree + merged branch, detach thread, Unpin Workflow Card as Merged, and post Merged broadcast.',
      '  finish --no-merge [--workflow <slug>]',
      '      Finalize without target-branch merge: delete worktree & close Herdr while preserving Git branch specovo/<slug>,',
      '      detach thread, Unpin Workflow Card as Finished, refresh Project Board, and post Finished broadcast.',
      '  finish --abandon [--workflow <slug>]',
      '      Abandon an unfinished workflow (this thread when --workflow is omitted, or another thread by --workflow <slug>):',
      '      stop subagents/Herdr, delete worktree + branch, detach thread, and Unpin Workflow Card as Abandoned.',
    ].join('\n');
  }

  if (scope === 'dm') {
    return [
      'Usage: specovo-bot <command> [options]',
      '',
      'Global Admin DM Scope: Pass `--project <project>` when targeting a specific project (and `--workflow <slug>` on finish).',
      '',
      'Commands:',
      '  status [--project <project>] [--workflow <slug>]',
      '      Inspect global defaults and all projects, one project (`--project`), or one workflow (`--project` + `--workflow`).',
      '  card config [--project <project>]',
      '      Send Global Config Card (without `--project`) or a project\'s Config Card (`--project <project>`).',
      '  card dashboard --project <project>',
      '      Send a preview of the project\'s Workflows Dashboard Card in DM and sync its Project Board.',
      '  finish [--branch <target-branch> | --no-merge | --abandon] --project <project> --workflow <slug>',
      '      Close out a workflow in <project> from DM (`--abandon` to discard, `--no-merge` to close keeping specovo/<slug>,',
      '      or `--branch <target-branch>` once specovo/<slug> is already merged in Git).',
    ].join('\n');
  }

  if (scope === 'unbound_group') {
    return [
      'Usage: specovo-bot <command> [options]',
      '',
      'Unbound Group Scope: Initialize/connect this Feishu group to a project repository (Group Owner / Group Admin only).',
      '',
      'Commands:',
      '  status',
      '      Check whether this Feishu group is bound to a project yet.',
      '  init <project> [--repo <git-url>]',
      '      Initialize a new repository or clone <git-url> under reposDir and bind it to this Feishu group.',
    ].join('\n');
  }

  return [
    'Usage: specovo-bot <command> [options]',
    '',
    'Commands:',
    '  status [--workflow <slug>] [--project <project>]',
    '      Inspect accessible projects, current repo branch, currentThreadWorkflow, active workflows, or one workflow (`--project` is Global Admin DM only).',
    '  card config [--project <project>]',
    '      Send Global Config Card (Global Admin DM) or Project Config Card (in-thread in project groups; `--project` in DM only).',
    '  card dashboard [--project <project>]',
    '      Refresh the single pinned Project Board in main chat + chat_tab Board Doc (or `--project <project>` preview in Global Admin DM).',
    '  card approval --phase <plan|acceptance> --file <md-path> [--workflow <slug>]',
    '      Parse point-first TextFold review Markdown, upload local verification screenshots, and post a new in-thread Approval Card.',
    '  init <project> [--repo <git-url>]',
    '      Initialize/connect a project repository for an unbound group (Group Owner / Group Admin only).',
    '  start <workflow-slug> [--base <ref>]',
    '      Start a new workflow in a bound group thread with a unique semantic ASCII kebab-case slug and optional Git base ref.',
    '  stage <grill|plan|apply|verify|sync> [--note "<short-status>"] [--workflow <slug>]',
    '      Explicitly transition the active workflow stage, refresh tasks.md progress, and update the in-thread Workflow Card + Project Board.',
    '  finish [--branch <target-branch> | --no-merge | --abandon] [--workflow <slug>] [--project <project>]',
    '      Close out a workflow (`Merged` after Git merge verification, `--no-merge` `Finished` preserving specovo/<slug>, or `--abandon` `Abandoned`;',
    '      omitting `--workflow` targets the current thread\'s active workflow; `--project` is Global Admin DM only).',
  ].join('\n');
}

export const SPECOVO_BOT_USAGE = formatSpecovoBotUsage();

export function peekTurnTokenScope(token: string | undefined): BotTurnScope | undefined {
  const clean = token?.trim();
  if (!clean) {
    return undefined;
  }
  const dot = clean.indexOf('.');
  if (dot <= 0) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(
      Buffer.from(clean.slice(0, dot), 'base64url').toString('utf8'),
    ) as { scope?: unknown };
    if (
      parsed?.scope === 'bound_group' ||
      parsed?.scope === 'dm' ||
      parsed?.scope === 'unbound_group'
    ) {
      return parsed.scope;
    }
  } catch {
    // Ignore malformed token preview; socket server performs authoritative HMAC verification.
  }
  return undefined;
}

export function isHelpFlag(token: string | undefined): boolean {
  return token === '--help' || token === '-h' || token === 'help';
}

export function isValidStageVerb(value: string): boolean {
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
):
  | { ok: true; stage: WorkflowStageVerb; note?: string; workflow?: string }
  | { ok: false; error: string } {
  let stage: WorkflowStageVerb | undefined;
  let note: string | undefined;
  let workflow: string | undefined;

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
    const wfFlag = parseFlagOption(args, i, '--workflow');
    if (wfFlag) {
      if ('error' in wfFlag) {
        return { ok: false, error: wfFlag.error };
      }
      workflow = wfFlag.value;
      i = wfFlag.nextIndex;
      continue;
    }
    const projFlag = parseFlagOption(args, i, '--project');
    if (projFlag) {
      return {
        ok: false,
        error:
          '`--project` is only available in Global Admin Direct Messages; `specovo-bot stage` runs inside a bound project group and automatically targets this group\'s project.',
      };
    }
    if (token.startsWith('-')) {
      return {
        ok: false,
        error: `Unsupported option "${token}". Usage: specovo-bot stage <grill|plan|apply|verify|sync> [--note "<short-status>"] [--workflow <slug>]`,
      };
    }
    if (!stage) {
      const normalized = token.trim().toLowerCase();
      if (!isValidStageVerb(normalized)) {
        return {
          ok: false,
          error: `Invalid stage "${token}". Expected one of: ${WORKFLOW_STAGE_VERBS.join(', ')}. Usage: specovo-bot stage <grill|plan|apply|verify|sync> [--note "<short-status>"] [--workflow <slug>]`,
        };
      }
      stage = normalized as WorkflowStageVerb;
      i += 1;
      continue;
    }
    return {
      ok: false,
      error: `Unexpected extra argument "${token}". Usage: specovo-bot stage <grill|plan|apply|verify|sync> [--note "<short-status>"] [--workflow <slug>]`,
    };
  }

  if (!stage) {
    return {
      ok: false,
      error:
        'Missing <stage>. Expected one of: grill, plan, apply, verify, sync. Usage: specovo-bot stage <grill|plan|apply|verify|sync> [--note "<short-status>"] [--workflow <slug>]',
    };
  }

  return {
    ok: true,
    stage,
    ...(note !== undefined ? { note } : {}),
    ...(workflow !== undefined ? { workflow } : {}),
  };
}
