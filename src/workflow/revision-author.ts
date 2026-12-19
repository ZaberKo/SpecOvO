import type { ThreadOrchestratorManager } from '../agents/index.js';
import type {
  SpecRevisionAuthor,
  SpecRevisionCommentResolution,
  SpecRevisionRequest,
  SpecRevisionResult,
} from './types.js';

const RESOLUTION_LINE_PATTERN = /^\s*RESOLVED\s+([A-Za-z0-9_-]{1,128})\s*:\s*(.+)$/;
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
    request.reason === 'gate2_requirement_change'
      ? `[System Notice: Gate-2 feedback requests a requirement / rule change for change \`${request.task.slug}\`. The Code worktree was rolled back. Revise ONLY the Spec delta under spec/changes/${request.task.slug}/ (proposal.md, specs/**, tasks.md) so it can re-enter Gate-1 review as Round ${request.nextRound}. Never edit baseline OVERVIEW.md, CONSTITUTION.md, or specs/** directly; express rule changes as Global Updates only if explicitly requested.]`
      : `[System Notice: A Project Maintainer requested changes on the Gate-1 review Cloud Doc for change \`${request.task.slug}\`. Apply every inline comment below to the canonical Git files under spec/changes/${request.task.slug}/ so the next review is Round ${request.nextRound}. Never edit baseline OVERVIEW.md, CONSTITUTION.md, or specs/** directly.]`;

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
    commentLines.length > 0 ? `Inline comments (${commentLines.length}):\n${commentLines.join('\n')}` : 'No inline comments were left.',
    remarkLine,
    'After editing, end your reply with one line per comment formatted exactly as `RESOLVED <commentId>: <one-sentence fix summary>`.',
  ]
    .filter((part) => part.length > 0)
    .join('\n\n');
}

export function parseResolutionLines(replyText: string): Map<string, string> {
  const resolved = new Map<string, string>();
  for (const line of replyText.split(/\r?\n/)) {
    const match = RESOLUTION_LINE_PATTERN.exec(line);
    if (match?.[1] && match[2]) {
      resolved.set(match[1], clip(match[2], 500));
    }
  }
  return resolved;
}

/**
 * Default `SpecRevisionAuthor`: routes the batch revision into the thread's persistent
 * `Orchestrator` (which owns comment-driven `Spec` revisions and edits files inside the
 * `Spec worktree` through its sandboxed write/edit tools).
 */
export class OrchestratorSpecRevisionAuthor implements SpecRevisionAuthor {
  private readonly orchestrator: ThreadOrchestratorManager;

  public constructor(orchestrator: ThreadOrchestratorManager) {
    this.orchestrator = orchestrator;
  }

  public async reviseChangePackage(request: SpecRevisionRequest): Promise<SpecRevisionResult> {
    // Force `initialized: true` on the transient turn input so `ThreadOrchestratorManager`
    // runs the full tool-enabled `Orchestrator` revision turn rather than re-entering the
    // read-only `LegacySpecBootstrapSkillHook.handleInterviewTurn` interview callback when
    // revising a baseline initialization Spec at Gate 1 (`SpecovoStore` stays `initialized: false`).
    const turn = await this.orchestrator.handleThreadMessage({
      projectConfig: { ...request.project, initialized: true },
      threadId: request.task.threadId,
      senderId: request.operatorId,
      messageText: buildBatchRevisionPrompt(request),
      changeSlug: request.task.slug,
      specWorktreePath: request.specWorktreePath,
      intentOverride: 'requirement_change',
      allowBatchQuestions: true,
    });

    const parsed = parseResolutionLines(turn.replyText);
    const resolutions: SpecRevisionCommentResolution[] = request.comments.map((comment) => {
      const fromReply = parsed.get(comment.commentId);
      const target = comment.sourceMatches[0]?.relativePath;
      return {
        commentId: comment.commentId,
        resolutionSummary:
          fromReply ??
          (target
            ? `Revised ${target} for Round ${request.nextRound}.`
            : `Addressed in Round ${request.nextRound}.`),
      };
    });

    return {
      resolutions,
      summary: turn.replyText,
    };
  }
}
