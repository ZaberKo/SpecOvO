import { SchemaValidationError } from "../storage/errors.js";

/**
 * Formats an error or failure reason for Feishu UI surfaces (cards, toasts, chat replies)
 * while stripping host filesystem paths and internal config filenames (`~/.specovo/...`,
 * `/tmp/...`, `/home/...`, `config.jsonc`, `feishu.jsonc`, `project.jsonc`, `auth.json`, `.env`).
 */
export function sanitizeFeishuErrorMessage(error: unknown): string {
  if (error instanceof SchemaValidationError) {
    return error.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ");
  }
  const raw = typeof error === "string" ? error : error instanceof Error ? error.message : String(error);
  return raw
    .replace(/~\/\.specovo(?:\/[^\s),;:'"]*)?/g, "configuration")
    .replace(/(?:[A-Za-z]:\\|\/)[^\s),;:'"]+/g, "<path>")
    .replace(
      /\b(?:config\.jsonc|feishu\.jsonc|project\.jsonc|auth\.json|\.env)\b/g,
      "configuration",
    )
    .replace(/\s+/g, " ")
    .trim();
}
