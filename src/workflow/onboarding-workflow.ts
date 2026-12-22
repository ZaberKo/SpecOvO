import fs from 'node:fs/promises';
import path from 'node:path';
import {
  inspectGate1PackageReadiness,
  readProposalDigest,
  type ProvisionedProjectWorkspace,
} from '../agents/index.js';
import { isVerifiedMaintainer, type DualWorktreeManager } from '../execution/index.js';
import { DEFAULT_PRE_INIT_BLOCK_REPLY } from '../feishu/gateway/index.js';
import type { RoutedOrchestratorTurn } from '../feishu/types.js';
import {
  DEFAULT_FEISHU_APP_SECRET_ENV_VAR,
  assertSafeIdentifier,
  ensureGlobalLarkCliProfile,
  type ProjectConfig,
  type SpecovoStore,
} from '../storage/index.js';
import { commitChangePackage, resolveChangeDir } from './change-package.js';
import { WorkflowError } from './errors.js';
import type { GateWorkflowEngine } from './gate-workflow.js';
import { replyInThread, streamOrchestratorTurnInThread } from './thread-messaging.js';
import {
  SILENT_WORKFLOW_LOGGER,
  type GateSubmissionResult,
  type OnboardingMentionInput,
  type OnboardingTurnResult,
  type ProjectOnboardingWorkflowOptions,
  type WorkflowLogger,
} from './types.js';

export const INITIALIZATION_TASK_SLUG = 'initialize-baseline-spec';

const SAFE_CAPABILITY_REL_PATH = /^[a-zA-Z0-9][a-zA-Z0-9._-]*\/[a-zA-Z0-9][a-zA-Z0-9._-]*\.md$/;

/**
 * Structured baseline `spec/` draft compiled after an empty-repo `spec-grill` or
 * Legacy Spec Bootstrap Skill `Maintainer` interview converges.
 */
export interface BaselineSpecDraft {
  readonly title?: string;
  readonly why?: string;
  readonly outOfScope?: readonly string[];
  readonly overviewSections?: {
    readonly missionAndPositioning?: string;
    readonly glossary?: string;
    readonly architectureSummary?: string;
  };
  readonly constitutionSections?: {
    readonly techStackAndDependencies?: string;
    readonly architecturalBoundaries?: string;
    readonly conventionsAndTaste?: string;
  };
  /**
   * Optional initial capability specifications keyed by `<domain>/<capability>.md`
   * (or `specs/<domain>/<capability>.md`), typically populated when bootstrapping a
   * pre-existing codebase via the Legacy Spec Bootstrap Skill hook.
   */
  readonly capabilities?: Readonly<Record<string, string>>;
}

interface ActiveInitializationContext {
  readonly projectId: string;
  readonly threadId: string;
  readonly rootMessageId: string;
  readonly maintainerId: string;
  readonly maintainerName?: string;
}

function normalizeCapabilityKey(rawKey: string): string {
  const normalized = rawKey.replace(/\\/g, '/').replace(/^\/+/, '').replace(/^specs\//, '');
  if (!SAFE_CAPABILITY_REL_PATH.test(normalized) || normalized.includes('..')) {
    throw new WorkflowError(
      'INVALID_CHANGE_PACKAGE',
      `Invalid baseline capability path "${rawKey}"; expected "<domain>/<capability>.md".`,
    );
  }
  return normalized;
}

/**
 * Compiles a structured `BaselineSpecDraft` into canonical `proposal.md`, delta
 * `specs/<domain>/<capability>.md` files, and (when capabilities are present) a
 * completed baseline `tasks.md` checklist ready for Gate-1 review and `spec-sync`.
 */
export function buildBaselineChangeFiles(
  projectId: string,
  draft: BaselineSpecDraft,
): {
  readonly proposalMarkdown: string;
  readonly tasksMarkdown?: string;
  readonly deltaSpecs: Readonly<Record<string, string>>;
} {
  const deltaSpecs: Record<string, string> = {};
  const capabilityKeys: string[] = [];

  for (const [rawPath, content] of Object.entries(draft.capabilities ?? {})) {
    const key = normalizeCapabilityKey(rawPath);
    if (content.trim().length === 0) {
      throw new WorkflowError(
        'INVALID_CHANGE_PACKAGE',
        `Baseline capability "${key}" must not be empty.`,
      );
    }
    deltaSpecs[key] = content.endsWith('\n') ? content : `${content}\n`;
    capabilityKeys.push(key);
  }
  capabilityKeys.sort();

  const title = draft.title?.trim() || `Initialize Baseline Spec for ${projectId}`;
  const why =
    draft.why?.trim() ||
    `Establish the foundational OVERVIEW.md, CONSTITUTION.md, and initial capability specifications for project ${projectId}.`;
  const outOfScope =
    draft.outOfScope && draft.outOfScope.length > 0
      ? draft.outOfScope.map((item) => `- ${item.trim()}`).join('\n')
      : '- Application code changes during baseline specification onboarding.';

  const affectedSection =
    capabilityKeys.length > 0
      ? capabilityKeys.map((key) => `- \`${key}\` (new)`).join('\n')
      : 'None';

  const globalLines: string[] = [];
  const overview = draft.overviewSections;
  if (
    overview?.missionAndPositioning?.trim() ||
    overview?.glossary?.trim() ||
    overview?.architectureSummary?.trim()
  ) {
    globalLines.push('### `spec/OVERVIEW.md`', '');
    if (overview.missionAndPositioning?.trim()) {
      globalLines.push(
        '#### `## 1. Mission & Positioning`',
        '',
        overview.missionAndPositioning.trim(),
        '',
      );
    }
    if (overview.glossary?.trim()) {
      globalLines.push('#### `## 2. Glossary`', '', overview.glossary.trim(), '');
    }
    if (overview.architectureSummary?.trim()) {
      globalLines.push(
        '#### `## 3. Architecture Summary`',
        '',
        overview.architectureSummary.trim(),
        '',
      );
    }
  }

  const constitution = draft.constitutionSections;
  if (
    constitution?.techStackAndDependencies?.trim() ||
    constitution?.architecturalBoundaries?.trim() ||
    constitution?.conventionsAndTaste?.trim()
  ) {
    globalLines.push('### `spec/CONSTITUTION.md`', '');
    if (constitution.techStackAndDependencies?.trim()) {
      globalLines.push(
        '#### `## 1. Tech Stack & Dependency Allowlist`',
        '',
        constitution.techStackAndDependencies.trim(),
        '',
      );
    }
    if (constitution.architecturalBoundaries?.trim()) {
      globalLines.push(
        '#### `## 2. Architectural & Security Boundaries`',
        '',
        constitution.architecturalBoundaries.trim(),
        '',
      );
    }
    if (constitution.conventionsAndTaste?.trim()) {
      globalLines.push(
        '#### `## 3. Conventions & Taste`',
        '',
        constitution.conventionsAndTaste.trim(),
        '',
      );
    }
  }

  if (globalLines.length === 0 && capabilityKeys.length === 0) {
    globalLines.push(
      '### `spec/OVERVIEW.md`',
      '',
      '#### `## 1. Mission & Positioning`',
      '',
      `Authoritative specification baseline for project \`${projectId}\`.`,
      '',
      '### `spec/CONSTITUTION.md`',
      '',
      '#### `## 1. Tech Stack & Dependency Allowlist`',
      '',
      '- Managed under SpecOvO Spec-as-Source governance.',
      '',
    );
  }

  const proposalParts = [
    `# Change Proposal: ${title}`,
    '',
    '## Why',
    '',
    why,
    '',
    '## Affected Capabilities',
    '',
    affectedSection,
    '',
    '## Out of Scope',
    '',
    outOfScope,
  ];
  if (globalLines.length > 0) {
    proposalParts.push('', '## Global Updates', '', ...globalLines);
  }

  const proposalMarkdown = `${proposalParts.join('\n').trimEnd()}\n`;

  return {
    proposalMarkdown,
    deltaSpecs,
  };
}

/**
 * Maintainer-only first-time `@Bot` project initialization workflow (Task 5.2):
 * - Politely blocks regular `Member` `@Bot` mentions in-thread while `project.initialized === false`
 *   without provisioning resources or creating an `Orchestrator` session;
 * - On the first `Maintainer` `@Bot`, auto-provisions the standalone `Spec Repo`,
 *   isolated 2-sheet `Project Control Base`, `spec/` Feishu Cloud Docs tree, and
 *   initialization `Spec worktree`;
 * - Delegates empty `Target Code Repo` onboarding to foundational `spec-grill` and
 *   non-empty `Target Code Repo` onboarding to the pluggable `LegacySpecBootstrapSkillHook`
 *   (module probe + 1-question-at-a-time `Maintainer` interview via `ThreadOrchestratorManager`);
 * - Pushes the resulting baseline `spec/` through `Maintainer` Gate approval and baseline
 *   `Spec Repo` merge, flipping `project.initialized = true` to unlock daily `Member` intake.
 */
export class ProjectOnboardingWorkflow {
  private readonly options: ProjectOnboardingWorkflowOptions;
  private readonly store: SpecovoStore;
  private readonly worktreeManager: DualWorktreeManager;
  private readonly gate: GateWorkflowEngine;
  private readonly preInitBlockMessage: string;
  private readonly nowFn: () => Date;
  private readonly logger: WorkflowLogger;

  private readonly activeContexts = new Map<string, ActiveInitializationContext>();
  private readonly provisionedWorkspaces = new Map<string, ProvisionedProjectWorkspace>();
  private readonly provisioningLocks = new Map<string, Promise<ProvisionedProjectWorkspace>>();

  public constructor(options: ProjectOnboardingWorkflowOptions) {
    this.options = options;
    this.store = options.store;
    this.worktreeManager = options.worktreeManager;
    this.gate = options.gate;
    this.preInitBlockMessage = options.preInitBlockMessage ?? DEFAULT_PRE_INIT_BLOCK_REPLY;
    this.nowFn = options.now ?? (() => new Date());
    this.logger = options.logger ?? SILENT_WORKFLOW_LOGGER;

    if (options.worktreePort) {
      options.worktreePort.setInitialWorkspaceProvisioner((projectId) =>
        this.provisionInitialWorkspace(projectId),
      );
    }
  }

  public isProjectInitialized(projectId: string): boolean {
    return this.store.readProjectConfig(projectId).initialized;
  }

  public getActiveInitializationThreadId(projectId: string): string | undefined {
    return this.activeContexts.get(projectId)?.threadId;
  }

  /**
   * Adapts a `RoutedOrchestratorTurn` from `FeishuThreadRouter` into `handleMention`.
   */
  public async handleRoutedTurn(turn: RoutedOrchestratorTurn): Promise<OnboardingTurnResult> {
    return this.handleMention({
      projectId: turn.projectId,
      threadId: turn.threadId,
      rootMessageId: turn.rootMessageId,
      messageId: turn.messageId,
      senderId: turn.senderId,
      ...(turn.senderName ? { senderName: turn.senderName } : {}),
      text: turn.text,
    });
  }

  /**
   * Processes an `@Bot` mention or initialization sub-thread reply while `project.initialized === false`.
   */
  public async handleMention(input: OnboardingMentionInput): Promise<OnboardingTurnResult> {
    assertSafeIdentifier(input.projectId, 'projectId');
    const project = this.store.readProjectConfig(input.projectId);

    if (project.initialized) {
      return {
        status: 'already_initialized',
        replyText: '',
        provisionedWorkspace: false,
        interviewQuestionCount: 0,
      };
    }

    const client = this.options.getClient(project.id);

    // 1. Politely block regular Member @Bot invocations before initialization (zero provisioning, zero session).
    const globalAdmins = this.store.readFeishuConfig().globalAdmins;
    if (
      !isVerifiedMaintainer(project, input.senderId) &&
      !globalAdmins.includes(input.senderId)
    ) {
      await replyInThread(client, input.messageId, this.preInitBlockMessage);
      return {
        status: 'blocked_member',
        replyText: this.preInitBlockMessage,
        provisionedWorkspace: false,
        interviewQuestionCount: 0,
      };
    }

    // 2. Recover any persisted initialization task from disk across service restarts.
    let active = this.activeContexts.get(project.id);
    if (!active && this.store.listTaskSlugs(project.id).includes(INITIALIZATION_TASK_SLUG)) {
      const existingTask = this.store.readTaskState(project.id, INITIALIZATION_TASK_SLUG);
      if (existingTask.stage !== 'merged' && existingTask.stage !== 'abandoned') {
        active = {
          projectId: project.id,
          threadId: existingTask.threadId,
          rootMessageId: existingTask.progressCardMessageId ?? input.rootMessageId,
          maintainerId: existingTask.requesterId,
          ...(existingTask.requesterName ? { maintainerName: existingTask.requesterName } : {}),
        };
        this.activeContexts.set(project.id, active);
      }
    }

    if (active && active.threadId !== input.threadId) {
      const busyReply =
        'Baseline Spec initialization is already in progress in the dedicated initialization thread. Please continue the interview or review there.';
      await replyInThread(client, input.messageId, busyReply);
      return {
        status: 'initialization_in_progress_elsewhere',
        replyText: busyReply,
        provisionedWorkspace: false,
        interviewQuestionCount: 0,
      };
    }

    if (!active) {
      active = {
        projectId: project.id,
        threadId: input.threadId,
        rootMessageId: input.rootMessageId,
        maintainerId: input.senderId,
        ...(input.senderName ? { maintainerName: input.senderName } : {}),
      };
      this.activeContexts.set(project.id, active);
    }

    const hadWorkspaceBefore = this.provisionedWorkspaces.has(project.id);
    const existingSpecWorktree = this.store
      .listTaskSlugs(project.id)
      .includes(INITIALIZATION_TASK_SLUG)
      ? this.store.readTaskState(project.id, INITIALIZATION_TASK_SLUG).specWorktreePath
      : undefined;
    const proposalDigestBefore = existingSpecWorktree
      ? await readProposalDigest(existingSpecWorktree, INITIALIZATION_TASK_SLUG)
      : undefined;
    const readinessBefore = existingSpecWorktree
      ? await inspectGate1PackageReadiness(existingSpecWorktree, INITIALIZATION_TASK_SLUG)
      : undefined;

    // 3. Delegate to ThreadOrchestratorManager inside a CardKit 2.0 StreamingReplyCardSession.
    const turn = await streamOrchestratorTurnInThread({
      client,
      replyToMessageId: input.messageId,
      projectId: project.id,
      canonicalThreadId: input.threadId,
      initialStatus: hadWorkspaceBefore
        ? 'Continuing baseline Spec interview...'
        : 'Provisioning Spec workspace & preparing interview...',
      ...(this.options.onThreadAlias ? { onThreadAlias: this.options.onThreadAlias } : {}),
      runTurn: (onToolStep) =>
        this.options.orchestrator.handleThreadMessage({
          projectConfig: this.store.readProjectConfig(project.id),
          threadId: input.threadId,
          senderId: input.senderId,
          ...(input.senderName ? { senderName: input.senderName } : {}),
          messageText: input.text,
          messageId: input.messageId,
          changeSlug: INITIALIZATION_TASK_SLUG,
          ...(existingSpecWorktree ? { specWorktreePath: existingSpecWorktree } : {}),
          onToolStep,
        }),
    });

    // Ensure workspace was provisioned even if a custom worktreePort bypassed our callback.
    if (!this.provisionedWorkspaces.has(project.id)) {
      await this.provisionInitialWorkspace(project.id);
    }

    // Post-turn canonical disk readiness check: if Orchestrator authored a complete
    // baseline change package during this turn (with zero open questions), submit it
    // for Maintainer Gate-1 approval automatically without a bespoke submission tool.
    if (
      turn.interviewQuestionCount === 0 &&
      !turn.spawnedAsyncSubagentId &&
      !this.options.orchestrator.getActiveBackgroundSubagent(project.id, input.threadId)
    ) {
      const initTask = this.store
        .listTaskSlugs(project.id)
        .includes(INITIALIZATION_TASK_SLUG)
        ? this.store.readTaskState(project.id, INITIALIZATION_TASK_SLUG)
        : undefined;
      if (
        initTask?.specWorktreePath &&
        (initTask.stage === 'initializing' || initTask.stage === 'intake')
      ) {
        const proposalDigestAfter = await readProposalDigest(
          initTask.specWorktreePath,
          INITIALIZATION_TASK_SLUG,
        );
        const readiness = await inspectGate1PackageReadiness(
          initTask.specWorktreePath,
          INITIALIZATION_TASK_SLUG,
        );
        if (
          readiness.ready &&
          proposalDigestAfter !== undefined &&
          (proposalDigestAfter !== proposalDigestBefore || !readinessBefore?.ready)
        ) {
          await this.submitBaselineForApproval(project.id);
        }
      }
    }

    return {
      status: 'interviewing',
      replyText: turn.replyText,
      ...(turn.onboardingMode ? { onboardingMode: turn.onboardingMode } : {}),
      provisionedWorkspace: !hadWorkspaceBefore || Boolean(turn.provisionedWorkspace),
      interviewQuestionCount: turn.interviewQuestionCount,
    };
  }

  /**
   * Idempotently provisions `Spec Repo`, `Project Control Base`, `spec/` Cloud Docs tree,
   * and the `initialize-baseline-spec` `Spec worktree` + Tier-3 `TaskState`.
   */
  public async provisionInitialWorkspace(projectId: string): Promise<ProvisionedProjectWorkspace> {
    assertSafeIdentifier(projectId, 'projectId');
    const cached = this.provisionedWorkspaces.get(projectId);
    if (cached) {
      return cached;
    }
    const inflight = this.provisioningLocks.get(projectId);
    if (inflight) {
      return inflight;
    }

    const promise = this.provisionInitialWorkspaceInternal(projectId);
    this.provisioningLocks.set(projectId, promise);
    try {
      const workspace = await promise;
      this.provisionedWorkspaces.set(projectId, workspace);
      return workspace;
    } finally {
      this.provisioningLocks.delete(projectId);
    }
  }

  private async provisionInitialWorkspaceInternal(
    projectId: string,
  ): Promise<ProvisionedProjectWorkspace> {
    let project: ProjectConfig = this.store.readProjectConfig(projectId);

    // 1. Flattened standalone Spec Repo under SPECOVO_HOME/projects/<id>/spec/
    const specRepoPath = await this.worktreeManager.ensureSpecRepo(project);

    // 1b. Best-effort global lark-cli profile under SPECOVO_HOME/lark-home/
    try {
      const feishuCfg = this.store.readFeishuConfig();
      const effectiveEnv = this.store.getEffectiveEnv();
      const secretEnvVar = feishuCfg.appSecretEnvVar ?? DEFAULT_FEISHU_APP_SECRET_ENV_VAR;
      const appSecret = effectiveEnv[secretEnvVar];
      if (feishuCfg.appId) {
        await ensureGlobalLarkCliProfile({
          larkHomeDir: this.store.paths.larkHomeDir,
          appId: feishuCfg.appId,
          ...(appSecret ? { appSecret } : {}),
          ...(feishuCfg.domain ? { brand: feishuCfg.domain } : {}),
        });
      }
    } catch (error) {
      this.logger.warn('Best-effort global lark-cli profile initialization skipped during onboarding', {
        projectId: project.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    // 2. 1:1 spec/ Feishu Cloud Docs tree (root + specs/ + changes/ + changes/archive/ + living skeleton)
    const mirror = this.gate.getMirror(projectId);
    const folders = await mirror.ensureBaseFolders(project.cloudDocsRootToken ?? '');
    await mirror.syncLivingSpecTree(specRepoPath);

    if (project.cloudDocsRootToken !== folders.rootFolderToken) {
      project = this.store.updateProjectConfig(projectId, (current) => ({
        ...current,
        cloudDocsRootToken: folders.rootFolderToken,
      }));
    }

    // 3. Isolated 2-sheet Project Control Base (Changes Flow Table + Project Config Table)
    const baseBinding = await this.options.provisioner.ensureProjectControlBase(projectId);
    project = this.store.readProjectConfig(projectId);
    if (
      project.controlBaseToken !== baseBinding.appToken ||
      project.changesFlowTableId !== baseBinding.changesFlowTableId ||
      project.projectConfigTableId !== baseBinding.projectConfigTableId
    ) {
      project = this.store.updateProjectConfig(projectId, (current) => ({
        ...current,
        controlBaseToken: baseBinding.appToken,
        changesFlowTableId: baseBinding.changesFlowTableId,
        projectConfigTableId: baseBinding.projectConfigTableId,
      }));
    }

    // 4. Isolated Spec worktree & Tier-3 TaskState for baseline spec authoring and Gate approval
    const specProvision = await this.worktreeManager.provisionSpecWorktree({
      project,
      slug: INITIALIZATION_TASK_SLUG,
    });

    const context = this.activeContexts.get(projectId);
    const requesterId = context?.maintainerId ?? project.maintainers[0] ?? 'maintainer';
    const threadId = context?.threadId ?? `init_${projectId}`;
    const nowIso = this.nowFn().toISOString();

    if (!this.store.listTaskSlugs(projectId).includes(INITIALIZATION_TASK_SLUG)) {
      this.store.writeTaskState({
        slug: INITIALIZATION_TASK_SLUG,
        projectId,
        title: `Initialize baseline Spec (${project.name ?? projectId})`,
        threadId,
        requesterId,
        ...(context?.maintainerName ? { requesterName: context.maintainerName } : {}),
        stage: 'initializing',
        specBranch: specProvision.branch,
        specWorktreePath: specProvision.worktreePath,
        revisionRound: 0,
        flaggedDecisions: [],
        checkedDecisions: [],
        approvalState: {},
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    }

    if (context?.rootMessageId) {
      this.gate.registerThreadAnchor(projectId, INITIALIZATION_TASK_SLUG, context.rootMessageId);
      await this.gate.ensureProgressCard(projectId, INITIALIZATION_TASK_SLUG);
    }

    this.logger.info('Provisioned first-time project initialization workspace', {
      projectId,
      specRepoPath,
      controlBaseToken: baseBinding.appToken,
      cloudDocsRootToken: folders.rootFolderToken,
    });

    return {
      specRepoPath,
      specWorktreePath: specProvision.worktreePath,
      controlBaseToken: baseBinding.appToken,
      cloudDocsRootToken: folders.rootFolderToken,
    };
  }

  /**
   * Writes a compiled `BaselineSpecDraft` into `<specWorktree>/changes/initialize-baseline-spec/`
   * and commits it onto `specovo/spec/initialize-baseline-spec`.
   */
  public async writeBaselineChangePackage(
    projectId: string,
    draft: BaselineSpecDraft,
  ): Promise<string> {
    assertSafeIdentifier(projectId, 'projectId');
    const project = this.store.readProjectConfig(projectId);
    if (project.initialized) {
      throw new WorkflowError(
        'PROJECT_ALREADY_INITIALIZED',
        `Project "${projectId}" is already initialized.`,
      );
    }

    const workspace = await this.provisionInitialWorkspace(projectId);
    const specWorktreePath =
      workspace.specWorktreePath ??
      this.worktreeManager.getSpecWorktreePath(projectId, INITIALIZATION_TASK_SLUG);
    const changeDir = resolveChangeDir(specWorktreePath, INITIALIZATION_TASK_SLUG);
    await fs.mkdir(changeDir, { recursive: true });

    const built = buildBaselineChangeFiles(projectId, draft);
    await fs.writeFile(path.join(changeDir, 'proposal.md'), built.proposalMarkdown, 'utf8');
    if (built.tasksMarkdown !== undefined) {
      await fs.writeFile(path.join(changeDir, 'tasks.md'), built.tasksMarkdown, 'utf8');
    }

    for (const [relCap, content] of Object.entries(built.deltaSpecs)) {
      const targetPath = path.join(changeDir, 'specs', ...relCap.split('/'));
      await fs.mkdir(path.dirname(targetPath), { recursive: true });
      await fs.writeFile(targetPath, content, 'utf8');
    }

    await commitChangePackage(
      specWorktreePath,
      INITIALIZATION_TASK_SLUG,
      `Draft initial baseline specification for ${projectId}`,
    );
    return changeDir;
  }

  /**
   * Submits the authored baseline `spec/` change package through the standard Gate-1
   * pre-review auditor, single-page folded Cloud Doc, and `Maintainer` DM approval cards.
   * Once approved by a verified `Maintainer`, `GateWorkflowEngine` merges the baseline
   * `spec/` into `Spec Repo` `baseBranch`, syncs living Cloud Docs, and flips `initialized: true`.
   */
  public async submitBaselineForApproval(
    projectId: string,
    draft?: BaselineSpecDraft,
  ): Promise<GateSubmissionResult> {
    assertSafeIdentifier(projectId, 'projectId');
    const project = this.store.readProjectConfig(projectId);
    if (project.initialized) {
      throw new WorkflowError(
        'PROJECT_ALREADY_INITIALIZED',
        `Project "${projectId}" is already initialized.`,
      );
    }

    if (!this.store.listTaskSlugs(projectId).includes(INITIALIZATION_TASK_SLUG)) {
      if (!this.activeContexts.has(projectId)) {
        throw new WorkflowError(
          'INITIALIZATION_CONTEXT_MISSING',
          `Project "${projectId}" has not started Maintainer @Bot initialization yet.`,
        );
      }
      await this.provisionInitialWorkspace(projectId);
    }

    if (draft) {
      await this.writeBaselineChangePackage(projectId, draft);
    }

    return this.gate.submitGate1ForReview(projectId, INITIALIZATION_TASK_SLUG);
  }
}
