import type { ThreadOrchestratorManager } from '../agents/index.js';
import type {
  SpecRevisionAuthor,
  SpecRevisionCommentResolution,
  SpecRevisionRequest,
  SpecRevisionResult,
} from './types.js';

const MAX_FEEDBACK_CHARS = 2000;

function clip(text: string, max = MAX_FEEDBACK_CHARS): string {
  const collapsed = text.replace(/\0/g, '').trim();
  return collapsed.length > max ? `${collapsed.slice(0, max - 1)}…` : collapsed;
}

/**
 * Builds the deterministic batch-revision instruction handed to the thread's persistent
 * `Orchestrator`, pairing each inline `quote` + `reply_list` feedback with its canonical
 * Git source file and line range and instructing `Orchestrator` to call the typed
 * `record_comment_resolutions` tool rather than emitting brittle regex-scraped text lines.
 */
export function buildBatchRevisionPrompt(request: SpecRevisionRequest): string {
  const header =
    request.reason === 'gate2_request_changes'
      ? `[System Notice: A Project Maintainer requested changes at Gate 2 for change \`${request.task.slug}\` (Code worktree is preserved for incremental rework). If the feedback modifies, adds, or removes product requirements, scenarios, or explicitly requested Global Updates, update the Spec delta under changes/${request.task.slug}/ (proposal.md, specs/**, tasks.md); if the feedback reports pure implementation bugs against the existing Spec, leave changes/${request.task.slug}/{proposal.md,specs/**} untouched. Never edit baseline OVERVIEW.md, CONSTITUTION.md, or specs/** directly, and never heuristically auto-promote remarks into CONSTITUTION.md unless explicitly requested.]`
      : `[System Notice: A Project Maintainer requested changes on the Gate-1 review Cloud Doc for change \`${request.task.slug}\`. Apply every inline comment below to the canonical Git files under changes/${request.task.slug}/ so the next review is Round ${request.nextRound}. Never edit baseline OVERVIEW.md, CONSTITUTION.md, or specs/** directly.]`;

  const commentLines = request.comments.map((comment, index) => {
    const target =
      comment.sourceMatches.length > 0
        ? comment.sourceMatches
            .map((m) => `${m.relativePath}:${m.startLine}-${m.endLine}`)
            .join(', ')
        : comment.isWhole
          ? 'whole document'
          : 'unmapped selection';
    const quote = comment.quote ? `\n   Quote: "${clip(comment.quote, 600)}"` : '';
    return `${index + 1}. [comment ${comment.commentId}] Target: ${target}${quote}\n   Feedback: ${clip(comment.feedback)}`;
  });

  const remarkLine = request.remark?.trim()
    ? `\nOverall Maintainer remark: ${clip(request.remark)}`
    : '';

  return [
    header,
    `Change directory: ${request.changeDir}`,
    commentLines.length > 0
      ? `Inline comments (${commentLines.length}):\n${commentLines.join('\n')}`
      : 'No inline comments were left.',
    remarkLine,
    'After editing the canonical files, invoke the `record_comment_resolutions` tool with one `{ commentId, resolutionSummary }` entry per comment.',
  ]
    .filter((part) => part.length > 0)
    .join('\n\n');
}

/**
 * Default `SpecRevisionAuthor`: routes the batch revision into the thread's persistent
 * `Orchestrator` (which edits files inside the `Spec worktree` and records structured
 * per-comment resolutions via the `TypeBox`-validated `record_comment_resolutions` tool).
 */
export class OrchestratorSpecRevisionAuthor implements SpecRevisionAuthor {
  private readonly orchestrator: ThreadOrchestratorManager;

  public constructor(orchestrator: ThreadOrchestratorManager) {
    this.orchestrator = orchestrator;
  }

  public async reviseChangePackage(request: SpecRevisionRequest): Promise<SpecRevisionResult> {
    const approvedSpecSha =
      request.task.latestApprovedSpecCommitSha ?? request.task.gate1ApprovedSpecCommitSha;
    const turn = await this.orchestrator.handleThreadMessage({
      projectConfig: { ...request.project, initialized: true },
      threadId: request.task.threadId,
      senderId: request.operatorId,
      messageText: buildBatchRevisionPrompt(request),
      changeSlug: request.task.slug,
      specWorktreePath: request.specWorktreePath,
      ...(request.task.codeWorktreePath ? { codeWorktreePath: request.task.codeWorktreePath } : {}),
      sandboxStage: request.reason === 'gate2_request_changes' ? 'post_gate_1' : 'pre_gate_1',
      ...(approvedSpecSha ? { approvedSpecCommitSha: approvedSpecSha } : {}),
      allowBatchQuestions: true,
    });

    const recorded = turn.recordedCommentResolutions ?? {};
    const resolutions: SpecRevisionCommentResolution[] = request.comments.map((comment) => {
      const fromTool = recorded[comment.commentId];
      const target = comment.sourceMatches[0]?.relativePath;
      return {
        commentId: comment.commentId,
        resolutionSummary: fromTool
          ? clip(fromTool, 500)
          : target
            ? `Revised ${target} for Round ${request.nextRound}.`
            : `Addressed in Round ${request.nextRound}.`,
      };
    });

    return {
      resolutions,
      summary: turn.replyText,
    };
  }
}
