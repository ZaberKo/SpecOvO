import type {
  BatchDocumentComment,
  FeishuSdkClient,
} from "../types.js";
import {
  mapCommentQuoteToCanonicalFiles,
  type CanonicalSpecFileContent,
  type QuoteSourceMatch,
} from "./legacy-gate1-builder.js";

interface RawDriveCommentElement {
  type?: string;
  text_run?: {
    text?: string;
    content?: string;
  };
  docs_link?: {
    url?: string;
  };
  person?: {
    user_id?: string;
  };
}

interface RawDriveCommentReply {
  reply_id?: string;
  user_id?: string;
  create_time?: number;
  update_time?: number;
  content?: {
    elements?: RawDriveCommentElement[];
  };
}

interface RawDriveCommentItem {
  comment_id?: string;
  user_id?: string;
  is_solved?: boolean;
  is_whole?: boolean;
  quote?: string;
  reply_list?: {
    replies?: RawDriveCommentReply[];
  };
}

interface RawDriveApiResponse<T> {
  code?: number;
  msg?: string;
  data?: T;
}

const SAFE_TOKEN_RE = /^[a-zA-Z0-9_-]{3,128}$/;

function assertValidDriveToken(token: string, label: string): string {
  const trimmed = token.trim();
  if (!SAFE_TOKEN_RE.test(trimmed)) {
    throw new Error(`Invalid Feishu Drive ${label}: "${token}"`);
  }
  return trimmed;
}

function extractReplyElementText(reply: RawDriveCommentReply): string {
  const elements = reply.content?.elements ?? [];
  const parts: string[] = [];
  for (const el of elements) {
    if (el.text_run) {
      const txt = el.text_run.text ?? el.text_run.content ?? "";
      if (txt) {
        parts.push(txt);
      }
    } else if (el.docs_link?.url) {
      parts.push(el.docs_link.url);
    } else if (el.person?.user_id) {
      parts.push(`@${el.person.user_id}`);
    }
  }
  return parts.join("").trim();
}

export interface MappedBatchDocumentComment extends BatchDocumentComment {
  sourceMatches: QuoteSourceMatch[];
}

export interface CommentResolutionInput {
  commentId: string;
  replyText: string;
  isWhole?: boolean;
}

/**
 * Explicit batch Cloud Docs inline selection comments client.
 * Fetches unresolved (`is_solved=false`) `docx` comments only when a verified Maintainer
 * triggers `[ Request Changes ]`, pairs each highlighted `quote` with `reply_list` feedback,
 * posts resolution replies, and marks resolved comment threads `is_solved=true`.
 */
export class CloudDocBatchCommentsClient {
  private readonly client: FeishuSdkClient;

  constructor(client: FeishuSdkClient) {
    this.client = client;
  }

  /**
   * Fetch all unresolved comments on a `docx` review Cloud Doc via:
   * `GET /open-apis/drive/v1/files/:file_token/comments?file_type=docx&is_solved=false`
   */
  async fetchUnresolvedComments(fileToken: string): Promise<BatchDocumentComment[]> {
    const safeToken = assertValidDriveToken(fileToken, "file_token");
    const collected: BatchDocumentComment[] = [];
    let pageToken: string | undefined;
    let pageGuard = 0;

    do {
      pageGuard += 1;
      if (pageGuard > 100) {
        break;
      }

      const response = await this.client.request<
        RawDriveApiResponse<{
          items?: RawDriveCommentItem[];
          has_more?: boolean;
          page_token?: string;
        }>
      >({
        method: "GET",
        url: `/open-apis/drive/v1/files/${encodeURIComponent(safeToken)}/comments`,
        params: {
          file_type: "docx",
          is_solved: false,
          user_id_type: "open_id",
          page_size: 100,
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      });

      if (response.code !== undefined && response.code !== 0) {
        throw new Error(
          `Failed to list unresolved Cloud Doc comments for "${safeToken}": ${response.msg ?? String(response.code)}`,
        );
      }

      for (const item of response.data?.items ?? []) {
        if (item.is_solved === true) {
          continue;
        }
        const commentId = item.comment_id?.trim();
        if (!commentId) {
          continue;
        }
        const replies = (item.reply_list?.replies ?? [])
          .map((reply) => ({
            ...(reply.reply_id ? { replyId: reply.reply_id } : {}),
            ...(reply.user_id ? { userId: reply.user_id } : {}),
            text: extractReplyElementText(reply),
            ...(reply.create_time !== undefined ? { createTime: reply.create_time } : {}),
          }))
          .filter((r) => r.text.length > 0);

        const combinedFeedback = replies.map((r) => r.text).join("\n").trim();
        collected.push({
          commentId,
          ...(item.user_id ? { userId: item.user_id } : {}),
          isWhole: item.is_whole === true,
          isSolved: false,
          ...(item.quote?.trim() ? { quote: item.quote.trim() } : {}),
          replies,
          combinedFeedback,
        });
      }

      pageToken =
        response.data?.has_more && response.data.page_token?.trim()
          ? response.data.page_token.trim()
          : undefined;
    } while (pageToken);

    return collected;
  }

  /**
   * Fetch all unresolved comments and map each inline `quote` back to the exact
   * canonical Git `proposal.md` / `specs/**` source file(s) and line range(s).
   */
  async fetchAndMapUnresolvedComments(
    fileToken: string,
    canonicalFiles: readonly CanonicalSpecFileContent[],
  ): Promise<MappedBatchDocumentComment[]> {
    const comments = await this.fetchUnresolvedComments(fileToken);
    return comments.map((comment) => ({
      ...comment,
      sourceMatches: comment.quote
        ? mapCommentQuoteToCanonicalFiles(comment.quote, canonicalFiles)
        : [],
    }));
  }

  /**
   * Post a resolution reply inside an inline Cloud Doc comment thread.
   */
  async postCommentReply(params: {
    fileToken: string;
    commentId: string;
    replyText: string;
    isWhole?: boolean;
  }): Promise<{ replyId?: string }> {
    const safeToken = assertValidDriveToken(params.fileToken, "file_token");
    const safeCommentId = assertValidDriveToken(params.commentId, "comment_id");
    const text = params.replyText.trim();
    if (!text) {
      throw new Error("Comment replyText must be non-empty");
    }

    if (params.isWhole) {
      // Feishu whole-document comments do not accept `/replies`; post a follow-up full-doc note before marking solved.
      const createRes = await this.client.drive.fileComment.create({
        path: { file_token: safeToken },
        params: { file_type: "docx", user_id_type: "open_id" },
        data: {
          reply_list: {
            replies: [
              {
                content: {
                  elements: [
                    {
                      type: "text_run",
                      text_run: { text },
                    },
                  ],
                },
              },
            ],
          },
        },
      });
      if (createRes.code !== undefined && createRes.code !== 0) {
        throw new Error(
          `Failed to post whole-doc resolution comment on "${safeToken}": ${createRes.msg ?? String(createRes.code)}`,
        );
      }
      const createdReplyId = createRes.data?.reply_list?.replies?.[0]?.reply_id;
      return createdReplyId ? { replyId: createdReplyId } : {};
    }

    const res = await this.client.request<
      RawDriveApiResponse<{
        reply_id?: string;
      }>
    >({
      method: "POST",
      url: `/open-apis/drive/v1/files/${encodeURIComponent(safeToken)}/comments/${encodeURIComponent(safeCommentId)}/replies`,
      params: {
        file_type: "docx",
      },
      data: {
        content: {
          elements: [
            {
              type: "text_run",
              text_run: {
                text,
              },
            },
          ],
        },
      },
    });

    if (res.code !== undefined && res.code !== 0) {
      throw new Error(
        `Failed to reply to Cloud Doc comment "${safeCommentId}": ${res.msg ?? String(res.code)}`,
      );
    }

    return res.data?.reply_id ? { replyId: res.data.reply_id } : {};
  }

  /**
   * Mark a Cloud Doc comment thread solved (`is_solved = true`).
   */
  async markCommentSolved(fileToken: string, commentId: string): Promise<void> {
    const safeToken = assertValidDriveToken(fileToken, "file_token");
    const safeCommentId = assertValidDriveToken(commentId, "comment_id");

    const res = await this.client.drive.fileComment.patch({
      path: {
        file_token: safeToken,
        comment_id: safeCommentId,
      },
      params: {
        file_type: "docx",
      },
      data: {
        is_solved: true,
      },
    });

    if (res.code !== undefined && res.code !== 0) {
      throw new Error(
        `Failed to mark Cloud Doc comment "${safeCommentId}" solved: ${res.msg ?? String(res.code)}`,
      );
    }
  }

  /**
   * Reply to and mark solved an entire batch of processed inline selection comments.
   */
  async resolveCommentBatch(
    fileToken: string,
    resolutions: readonly CommentResolutionInput[],
  ): Promise<void> {
    for (const item of resolutions) {
      await this.postCommentReply({
        fileToken,
        commentId: item.commentId,
        replyText: item.replyText,
        isWhole: item.isWhole,
      });
      await this.markCommentSolved(fileToken, item.commentId);
    }
  }
}
