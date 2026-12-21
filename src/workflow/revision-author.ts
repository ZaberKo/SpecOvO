import { extractLastJsonFence, type ThreadOrchestratorManager } from '../agents/index.js';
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
 * Git source file and line range and instructing `Orchestrator` to apply edits to
 * `changes/<slug>/` (using `lark-cli drive` when connected and optionally returning a
 * fenced JSON `{ "resolutions": { "<commentId>": "<summary>" } }` map).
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
    'Unresolved inline comments have already been fetched and line-mapped above, and SpecOvO host will post your resolution replies and mark each comment thread resolved after your turn. Focus strictly on editing the canonical files under `changes/<slug>/` (you may inspect extra comment context via `lark-cli drive +list-comments` when `docToken` is present, do NOT call `+resolve-comment` manually), and include a fenced ```json { "resolutions": { "<commentId>": "<one-sentence fix summary>" } } ``` block in your reply.',
  ]
    .filter((part) => part.length > 0)
    .join('\n\n');
}

function parseResolutionsFromReply(replyText: string): Record<string, string> {
  const parsed = extractLastJsonFence(replyText);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {};
  }
  const obj = parsed as Record<string, unknown>;
  const out: Record<string, string> = {};

  const source = 'resolutions' in obj ? obj.resolutions : obj;
  if (Array.isArray(source)) {
    for (const item of source) {
      if (typeof item === 'object' && item !== null) {
        const rec = item as Record<string, unknown>;
        const id = typeof rec.commentId === 'string' ? rec.commentId.trim() : '';
        const summary =
          typeof rec.resolutionSummary === 'string'
            ? rec.resolutionSummary.trim()
            : typeof rec.summary === 'string'
              ? rec.summary.trim()
              : '';
        if (id && summary) {
          out[id] = summary;
        }
      }
    }
    return out;
  }

  if (typeof source === 'object' && source !== null) {
    for (const [id, value] of Object.entries(source as Record<string, unknown>)) {
      if (typeof value === 'string' && id.trim().length > 0 && value.trim().length > 0) {
        out[id.trim()] = value.trim();
      }
    }
  }
  return out;
}

/**
 * Default `SpecRevisionAuthor`: routes the batch revision into the thread's persistent
 * `Orchestrator` (which edits files inside the `Spec worktree` and optionally emits a
 * fenced JSON `resolutions` map in its reply, falling back cleanly to per-file summaries).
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

    const recorded = parseResolutionsFromReply(turn.replyText);
    const resolutions: SpecRevisionCommentResolution[] = request.comments.map((comment) => {
      const fromReply = recorded[comment.commentId];
      const target = comment.sourceMatches[0]?.relativePath;
      return {
        commentId: comment.commentId,
        resolutionSummary: fromReply
          ? clip(fromReply, 500)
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
