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
 * Git source file and line range.
 */
export function buildBatchRevisionPrompt(request: SpecRevisionRequest): string {
  const header =
    request.reason === 'gate2_request_changes'
      ? `[System Notice: A reviewer requested changes at Outcome Acceptance for workflow \`${request.task.slug}\` (single workflow worktree preserved). If the feedback modifies requirements or scenarios, update \`spec/changes/${request.task.slug}/\` first; otherwise apply incremental code rework.]`
      : `[System Notice: A reviewer requested changes on the Plan Review Cloud Doc for workflow \`${request.task.slug}\`. Apply every inline comment below to \`spec/changes/${request.task.slug}/\` for Round ${request.nextRound}.]`;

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
    ? `\nOverall reviewer feedback: ${clip(request.remark)}`
    : '';

  const docTokenLine = request.docToken?.trim()
    ? `Review Cloud Doc token: ${request.docToken.trim()}`
    : '';

  return [
    header,
    `Change directory: ${request.changeDir}`,
    docTokenLine,
    commentLines.length > 0
      ? `Inline comments (${commentLines.length}):\n${commentLines.join('\n')}`
      : 'No inline comments were left.',
    remarkLine,
  ]
    .filter((part) => part.length > 0)
    .join('\n\n');
}

/**
 * Default `SpecRevisionAuthor`: routes revision feedback into the thread's persistent
 * `Orchestrator` operating on the single flattened workflow worktree.
 */
export class OrchestratorSpecRevisionAuthor implements SpecRevisionAuthor {
  private readonly orchestrator: ThreadOrchestratorManager;

  public constructor(orchestrator: ThreadOrchestratorManager) {
    this.orchestrator = orchestrator;
  }

  public async reviseChangePackage(request: SpecRevisionRequest): Promise<SpecRevisionResult> {
    const turn = await this.orchestrator.handleThreadMessage({
      projectConfig: request.project,
      threadId: request.task.threadId,
      senderId: request.operatorId,
      messageText: buildBatchRevisionPrompt(request),
      changeSlug: request.task.slug,
      specWorktreePath: request.specWorktreePath,
      codeWorktreePath: request.specWorktreePath,
      allowBatchQuestions: true,
    });

    const resolutions: SpecRevisionCommentResolution[] = request.comments.map((comment) => {
      const target = comment.sourceMatches[0]?.relativePath;
      return {
        commentId: comment.commentId,
        resolutionSummary: target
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
