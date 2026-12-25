import { SchemaValidationError } from "../storage/errors.js";

/**
 * Formats an error or failure reason for Feishu UI surfaces (cards, toasts, chat replies)
 * while stripping host filesystem paths and internal config filenames (`~/.specovo/...`,
 * `/tmp/...`, `/home/...`, `config.jsonc`, `feishu.jsonc`, `project.jsonc`, `auth.json`, `.env`)
 * and preserving legitimate remote URLs (`https://...`, `http://...`, `ssh://...`).
 */
export function sanitizeFeishuErrorMessage(error: unknown): string {
  if (error instanceof SchemaValidationError) {
    return error.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ");
  }
  const raw =
    typeof error === "string"
      ? error
      : error instanceof Error
        ? error.message
        : String(error);

  // Temporarily protect remote URLs so `https://github.com/org/repo` is not redacted as a local path.
  const preservedUrls: string[] = [];
  const withPlaceholders = raw.replace(
    /\b(?:https?|ssh|git):\/\/[^\s),;:'"]+/gi,
    (match) => {
      const idx = preservedUrls.push(match) - 1;
      return `__SPECOVO_URL_${idx}__`;
    },
  );

  const sanitized = withPlaceholders
    .replace(/~\/\.specovo(?:\/[^\s),;:'"]*)?/g, "configuration")
    .replace(/~\/[^\s),;:'"]+/g, "<path>")
    .replace(/(^|[\s(['":,=])(?:[A-Za-z]:\\|\/)[^\s),;:'"]+/g, "$1<path>")
    .replace(
      /(?:^|(?<=[\s(['":,=]))(?:\.env|(?:[A-Za-z0-9._-]+\.(?:jsonc|jsonl))|auth\.json|cursor\.json|active-streams\.json)(?=$|[\s)\]'":,;!?])/g,
      "configuration",
    )
    .replace(/\s+/g, " ")
    .trim();

  return sanitized.replace(/__SPECOVO_URL_(\d+)__/g, (_m, idx) => preservedUrls[Number(idx)] ?? "");
}
