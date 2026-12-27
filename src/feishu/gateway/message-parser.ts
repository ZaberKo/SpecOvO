import type {
  FeishuIncomingMessageEvent,
  ParsedFeishuAttachmentRef,
  ParsedFeishuSegment,
} from "../types.js";

export function formatBotMention(botName?: string): string {
  const trimmed = botName?.trim();
  return trimmed ? `@${trimmed}` : "@<bot-name>";
}

export function buildPreInitBlockReply(botName?: string): string {
  return `This project is awaiting initial Spec setup by a Project Maintainer. Once baseline specifications are initialized and approved, team members can submit requests by mentioning ${formatBotMention(botName)}.`;
}

export function buildUnboundRepoPathPrompt(botName?: string): string {
  const mention = formatBotMention(botName);
  return `To bind this Feishu/Lark group to a project, simply tell ${mention} a project name (to create a new repository) or a remote Git URL (https://..., ssh://..., or git@...).`;
}

export const DEFAULT_PRE_INIT_BLOCK_REPLY = buildPreInitBlockReply();

export const DEFAULT_UNBOUND_NON_MAINTAINER_REPLY =
  "Initializing a new SpecOvO project group requires a Feishu Group Owner or Group Admin.";

export const DEFAULT_UNBOUND_NON_ADMIN_REPLY = DEFAULT_UNBOUND_NON_MAINTAINER_REPLY;

export const DEFAULT_UNBOUND_REPO_PATH_PROMPT = buildUnboundRepoPathPrompt();

export interface ParsedFeishuMessageContent {
  rawText: string;
  cleanText: string;
  isBotMention: boolean;
  segments: ParsedFeishuSegment[];
  attachments: ParsedFeishuAttachmentRef[];
}

const MAX_RESOURCE_KEY_LENGTH = 512;

/**
 * Feishu CardKit 2.0 upgrade placeholder returned by `im.v1.message.get` for modern interactive cards.
 */
export const FEISHU_CARD_UPGRADE_PLACEHOLDER = "请升级至最新版本客户端，以查看内容";

const FEISHU_CARD_UPGRADE_PLACEHOLDERS = new Set<string>([
  FEISHU_CARD_UPGRADE_PLACEHOLDER,
  "Please update to the latest version to view the content",
  "Please upgrade to the latest version to view the content",
]);

const ALLOWED_CARD_URL_PROTOCOLS = new Set<string>([
  "http:",
  "https:",
  "lark:",
  "feishu:",
]);

function isUpgradePlaceholderText(text: string): boolean {
  return FEISHU_CARD_UPGRADE_PLACEHOLDERS.has(text.trim());
}

function sanitizeCardUrlString(raw: unknown): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, "").trim();
  if (!cleaned) {
    return undefined;
  }
  try {
    const parsed = new URL(cleaned);
    if (!ALLOWED_CARD_URL_PROTOCOLS.has(parsed.protocol.toLowerCase())) {
      return undefined;
    }
    return cleaned;
  } catch {
    return undefined;
  }
}

function extractSafeCardUrl(candidate: unknown): string | undefined {
  const direct = sanitizeCardUrlString(candidate);
  if (direct) {
    return direct;
  }
  const rec = asRecord(candidate);
  if (!rec) {
    return undefined;
  }
  for (const key of [
    "url",
    "default_url",
    "pc_url",
    "web_url",
    "href",
    "ios_url",
    "android_url",
  ]) {
    const resolved = sanitizeCardUrlString(rec[key]);
    if (resolved) {
      return resolved;
    }
  }
  return undefined;
}

function extractBehaviorsUrl(behaviors: unknown): string | undefined {
  if (!Array.isArray(behaviors)) {
    return undefined;
  }
  for (const item of behaviors) {
    const rec = asRecord(item);
    if (!rec) {
      continue;
    }
    const type = typeof rec.type === "string" ? rec.type.trim().toLowerCase() : "";
    if (type && type !== "open_url") {
      continue;
    }
    const url = extractSafeCardUrl(rec);
    if (url) {
      return url;
    }
  }
  return undefined;
}

function extractPlainLabelFromCardText(value: unknown): string {
  if (typeof value === "string") {
    const trimmed = value.replace(/\0/g, "").trim();
    return isUpgradePlaceholderText(trimmed) ? "" : trimmed;
  }
  const rec = asRecord(value);
  if (!rec) {
    return "";
  }
  for (const key of ["content", "text", "title", "label"]) {
    const candidate = rec[key];
    if (typeof candidate === "string") {
      const trimmed = candidate.replace(/\0/g, "").trim();
      if (trimmed && !isUpgradePlaceholderText(trimmed)) {
        return trimmed;
      }
    }
  }
  const i18n = asRecord(rec.i18n);
  if (i18n) {
    for (const locale of ["zh_cn", "en_us", "ja_jp"]) {
      const localized = i18n[locale];
      if (typeof localized === "string" && localized.trim()) {
        return localized.replace(/\0/g, "").trim();
      }
    }
    for (const val of Object.values(i18n)) {
      if (typeof val === "string" && val.trim()) {
        return val.replace(/\0/g, "").trim();
      }
    }
  }
  return "";
}

function formatCardMarkdownLink(label: string, url: string): string {
  const cleanLabel = label.replace(/\r?\n/g, " ").trim();
  if (cleanLabel && cleanLabel !== url) {
    return `[${cleanLabel}](${url})`;
  }
  return url;
}

function extractInlineCardNode(node: unknown, onUrlEmitted?: (url: string) => void): string {
  const record = asRecord(node);
  if (!record) {
    return "";
  }
  const tag = typeof record.tag === "string" ? record.tag.trim().toLowerCase() : "";
  if (tag === "a") {
    const text = typeof record.text === "string" ? record.text.replace(/\0/g, "") : "";
    const safeHref = extractSafeCardUrl(record.href) ?? extractSafeCardUrl(record.url);
    if (safeHref) {
      onUrlEmitted?.(safeHref);
      return formatCardMarkdownLink(text, safeHref);
    }
    return text;
  }
  if (tag === "button") {
    const buttonUrl =
      extractSafeCardUrl(record.url) ??
      extractSafeCardUrl(record.multi_url) ??
      extractSafeCardUrl(record.open_url) ??
      extractBehaviorsUrl(record.behaviors);
    if (!buttonUrl) {
      return "";
    }
    onUrlEmitted?.(buttonUrl);
    const label = extractPlainLabelFromCardText(record.text);
    return formatCardMarkdownLink(label, buttonUrl);
  }
  if (tag === "at") {
    const name = typeof record.user_name === "string" ? record.user_name.trim() : "";
    return name ? `@${name}` : "";
  }
  if (typeof record.text === "string") {
    return record.text;
  }
  if (typeof record.content === "string") {
    return record.content;
  }
  return "";
}

function extractCardTableLines(
  node: Record<string, unknown>,
  onUrlEmitted?: (url: string) => void,
): string[] {
  const columnsRaw = Array.isArray(node.columns) ? node.columns : [];
  const rowsRaw = Array.isArray(node.rows) ? node.rows : [];
  const columns: Array<{ readonly key: string; readonly label: string }> = [];

  for (const colEntry of columnsRaw) {
    const col = asRecord(colEntry);
    if (!col) {
      continue;
    }
    const key = typeof col.name === "string" ? col.name.trim() : "";
    if (!key) {
      continue;
    }
    const label =
      (typeof col.display_name === "string" && col.display_name.trim()) ||
      key;
    columns.push({ key, label });
  }

  if (columns.length === 0) {
    return [];
  }

  const lines: string[] = [];
  lines.push(`| ${columns.map((c) => c.label).join(" | ")} |`);
  lines.push(`| ${columns.map(() => "---").join(" | ")} |`);

  for (const rowEntry of rowsRaw) {
    const row = asRecord(rowEntry);
    if (!row) {
      continue;
    }
    const cells = columns.map((col) => {
      const cellVal = row[col.key];
      if (cellVal === null || cellVal === undefined) {
        return "";
      }
      if (typeof cellVal === "string" || typeof cellVal === "number" || typeof cellVal === "boolean") {
        return String(cellVal).replace(/\r?\n/g, " ").trim();
      }
      const cellObj = asRecord(cellVal);
      if (cellObj) {
        const label =
          typeof cellObj.text === "string"
            ? cellObj.text.replace(/\r?\n/g, " ").trim()
            : typeof cellObj.content === "string"
              ? cellObj.content.replace(/\r?\n/g, " ").trim()
              : "";
        const cellUrl = extractSafeCardUrl(cellObj);
        if (cellUrl) {
          onUrlEmitted?.(cellUrl);
          return formatCardMarkdownLink(label, cellUrl);
        }
        return label;
      }
      return "";
    });
    lines.push(`| ${cells.join(" | ")} |`);
  }

  return lines;
}

/**
 * Pure JSON AST extractor for Feishu `interactive` card payloads (including Feishu Cloud Doc /
 * Wiki / Sheet / Bitable "Share to Chat" cards and third-party notification cards).
 * Traverses `header` / `i18n_header`, `card_link` / container URLs, `elements`, `body.elements`,
 * `i18n_elements`, `action.actions`, `button` URLs (`url`, `multi_url`, `open_url`, `behaviors`),
 * `div.extra`, `a`, and `markdown`/`lark_md`/`plain_text`/`text`/`div`/`table` nodes with zero
 * regexes, deduplicating identical URLs and filtering out Feishu's CardKit upgrade placeholder.
 */
function isUrlTokenBoundaryBefore(ch: string | undefined): boolean {
  return (
    ch === undefined ||
    ch === " " ||
    ch === "\t" ||
    ch === "\n" ||
    ch === "\r" ||
    ch === "(" ||
    ch === "[" ||
    ch === "<" ||
    ch === '"' ||
    ch === "'" ||
    ch === "|"
  );
}

function isUrlTokenBoundaryAfter(ch: string | undefined): boolean {
  return (
    ch === undefined ||
    ch === " " ||
    ch === "\t" ||
    ch === "\n" ||
    ch === "\r" ||
    ch === ")" ||
    ch === "]" ||
    ch === ">" ||
    ch === '"' ||
    ch === "'" ||
    ch === "|"
  );
}

function containsExactUrlToken(entry: string, url: string): boolean {
  if (!url) {
    return false;
  }
  let searchFrom = 0;
  while (searchFrom <= entry.length - url.length) {
    const idx = entry.indexOf(url, searchFrom);
    if (idx === -1) {
      return false;
    }
    const before = idx > 0 ? entry[idx - 1] : undefined;
    const afterIdx = idx + url.length;
    const after = afterIdx < entry.length ? entry[afterIdx] : undefined;
    if (isUrlTokenBoundaryBefore(before) && isUrlTokenBoundaryAfter(after)) {
      return true;
    }
    searchFrom = idx + 1;
  }
  return false;
}

export function extractInteractiveCardText(rawCard: unknown): string {
  const collected: string[] = [];
  const emittedUrls = new Set<string>();
  const deferredContainerUrls: string[] = [];

  const isUrlAlreadyPresent = (url: string): boolean => {
    if (emittedUrls.has(url)) {
      return true;
    }
    return collected.some((entry) => containsExactUrlToken(entry, url));
  };

  const recordDeferredUrl = (url: string | undefined): void => {
    if (url && !deferredContainerUrls.includes(url)) {
      deferredContainerUrls.push(url);
    }
  };

  const pushText = (value: unknown): void => {
    if (typeof value !== "string") {
      return;
    }
    const filteredLines = value
      .replace(/\0/g, "")
      .split("\n")
      .filter((line) => !isUpgradePlaceholderText(line));
    const cleaned = filteredLines.join("\n").trim();
    if (!cleaned) {
      return;
    }
    collected.push(cleaned);
  };

  const visitElements = (elements: readonly unknown[], depth: number): void => {
    if (depth > 32) {
      return;
    }
    for (const element of elements) {
      if (Array.isArray(element)) {
        // Feishu `im.v1.message.get` often returns legacy card `elements` as 2D inline rows.
        const line = element
          .map((item) => extractInlineCardNode(item, (url) => emittedUrls.add(url)))
          .join("")
          .replace(/\0/g, "")
          .trim();
        if (line && !isUpgradePlaceholderText(line)) {
          collected.push(line);
        }
        continue;
      }
      visitNode(element, depth + 1);
    }
  };

  const visitHeaderRecord = (header: Record<string, unknown>, depth: number): void => {
    visitNode(header.title, depth + 1);
    visitNode(header.subtitle, depth + 1);
  };

  const visitNode = (node: unknown, depth: number): void => {
    if (depth > 32 || node === null || node === undefined) {
      return;
    }
    if (typeof node === "string") {
      pushText(node);
      return;
    }
    if (Array.isArray(node)) {
      visitElements(node, depth + 1);
      return;
    }
    const record = asRecord(node);
    if (!record) {
      return;
    }

    const tag = typeof record.tag === "string" ? record.tag.trim().toLowerCase() : "";

    if (tag === "markdown" || tag === "lark_md" || tag === "plain_text") {
      const raw = typeof record.content === "string" ? record.content : record.text;
      const linkUrl = extractSafeCardUrl(record.href) ?? extractSafeCardUrl(record.url);
      if (linkUrl && typeof raw === "string" && raw.trim() && !isUrlAlreadyPresent(linkUrl)) {
        emittedUrls.add(linkUrl);
        pushText(formatCardMarkdownLink(raw, linkUrl));
      } else {
        pushText(raw);
      }
      return;
    }

    if (tag === "text") {
      const raw = typeof record.text === "string" ? record.text : record.content;
      const linkUrl = extractSafeCardUrl(record.href) ?? extractSafeCardUrl(record.url);
      if (linkUrl && typeof raw === "string" && raw.trim() && !isUrlAlreadyPresent(linkUrl)) {
        emittedUrls.add(linkUrl);
        pushText(formatCardMarkdownLink(raw, linkUrl));
      } else {
        pushText(raw);
      }
      return;
    }

    if (tag === "a") {
      const formatted = extractInlineCardNode(record, (url) => emittedUrls.add(url));
      pushText(formatted);
      return;
    }

    if (tag === "button") {
      const buttonUrl =
        extractSafeCardUrl(record.url) ??
        extractSafeCardUrl(record.multi_url) ??
        extractSafeCardUrl(record.open_url) ??
        extractBehaviorsUrl(record.behaviors);
      if (!buttonUrl || isUrlAlreadyPresent(buttonUrl)) {
        return;
      }
      emittedUrls.add(buttonUrl);
      const label = extractPlainLabelFromCardText(record.text);
      pushText(formatCardMarkdownLink(label, buttonUrl));
      return;
    }

    if (tag === "action") {
      if (Array.isArray(record.actions)) {
        visitElements(record.actions, depth + 1);
      }
      return;
    }

    if (tag === "div") {
      if (record.text !== undefined) {
        visitNode(record.text, depth + 1);
      }
      if (Array.isArray(record.fields)) {
        for (const field of record.fields) {
          const fieldRecord = asRecord(field);
          if (fieldRecord?.text !== undefined) {
            visitNode(fieldRecord.text, depth + 1);
          }
        }
      }
      if (record.extra !== undefined) {
        visitNode(record.extra, depth + 1);
      }
      return;
    }

    if (tag === "table") {
      for (const line of extractCardTableLines(record, (url) => emittedUrls.add(url))) {
        pushText(line);
      }
      return;
    }

    if (tag === "note") {
      if (Array.isArray(record.elements)) {
        visitElements(record.elements, depth + 1);
      }
      return;
    }

    if (tag === "column_set") {
      recordDeferredUrl(
        extractSafeCardUrl(record.url) ??
          extractSafeCardUrl(record.open_url) ??
          extractBehaviorsUrl(record.behaviors),
      );
      if (Array.isArray(record.columns)) {
        visitElements(record.columns, depth + 1);
      }
      return;
    }

    if (
      tag === "column" ||
      tag === "collapsible_panel" ||
      tag === "interactive_container" ||
      tag === "form"
    ) {
      recordDeferredUrl(
        extractSafeCardUrl(record.url) ??
          extractSafeCardUrl(record.open_url) ??
          extractBehaviorsUrl(record.behaviors),
      );
      const header = asRecord(record.header);
      if (header) {
        visitHeaderRecord(header, depth);
      }
      if (Array.isArray(record.elements)) {
        visitElements(record.elements, depth + 1);
      }
      return;
    }

    if (tag === "img" || tag === "standard_icon" || tag === "hr") {
      return;
    }

    // Container-level card structures (`card`, `card_link`, `header`, `i18n_header`, `title`, `body`, `elements`, `i18n_elements`).
    recordDeferredUrl(
      extractSafeCardUrl(record.card_link) ??
        extractSafeCardUrl(record.open_url) ??
        extractSafeCardUrl(record.multi_url) ??
        extractSafeCardUrl(record.url) ??
        extractSafeCardUrl(record.href) ??
        extractBehaviorsUrl(record.behaviors),
    );

    if (record.card !== undefined) {
      visitNode(record.card, depth + 1);
    }

    const header = asRecord(record.header);
    const i18nHeader = asRecord(record.i18n_header);
    if (header) {
      visitHeaderRecord(header, depth);
    } else if (i18nHeader) {
      let chosenHeader: Record<string, unknown> | undefined;
      for (const locale of ["zh_cn", "en_us", "ja_jp"]) {
        const candidate = asRecord(i18nHeader[locale]);
        if (candidate) {
          chosenHeader = candidate;
          break;
        }
      }
      if (!chosenHeader) {
        for (const candidate of Object.values(i18nHeader)) {
          const recCandidate = asRecord(candidate);
          if (recCandidate) {
            chosenHeader = recCandidate;
            break;
          }
        }
      }
      if (chosenHeader) {
        visitHeaderRecord(chosenHeader, depth);
      }
    }

    if (record.title !== undefined && !header && !i18nHeader) {
      visitNode(record.title, depth + 1);
    }

    const body = asRecord(record.body);
    if (body) {
      recordDeferredUrl(
        extractSafeCardUrl(body.card_link) ??
          extractSafeCardUrl(body.open_url) ??
          extractSafeCardUrl(body.url) ??
          extractBehaviorsUrl(body.behaviors),
      );
      if (Array.isArray(body.elements)) {
        visitElements(body.elements, depth + 1);
      }
    }

    if (Array.isArray(record.elements)) {
      visitElements(record.elements, depth + 1);
    }

    if (Array.isArray(record.actions)) {
      visitElements(record.actions, depth + 1);
    }

    const i18nElements = asRecord(record.i18n_elements);
    if (i18nElements) {
      let chosenLocaleElements: readonly unknown[] | undefined;
      for (const locale of ["zh_cn", "en_us", "ja_jp"]) {
        const candidate = i18nElements[locale];
        if (Array.isArray(candidate) && candidate.length > 0) {
          chosenLocaleElements = candidate;
          break;
        }
      }
      if (!chosenLocaleElements) {
        for (const candidate of Object.values(i18nElements)) {
          if (Array.isArray(candidate) && candidate.length > 0) {
            chosenLocaleElements = candidate;
            break;
          }
        }
      }
      if (chosenLocaleElements) {
        visitElements(chosenLocaleElements, depth + 1);
      }
    }

    // Plain object carrying `{ content: "..." }` or `{ text: "..." }` without a `tag`.
    if (
      !tag &&
      !header &&
      !i18nHeader &&
      !body &&
      !Array.isArray(record.elements) &&
      !Array.isArray(record.actions) &&
      !i18nElements &&
      record.card === undefined
    ) {
      if (typeof record.content === "string") {
        pushText(record.content);
      } else if (typeof record.text === "string") {
        pushText(record.text);
      }
    }
  };

  visitNode(rawCard, 0);

  for (const url of deferredContainerUrls) {
    if (!isUrlAlreadyPresent(url)) {
      emittedUrls.add(url);
      collected.push(url);
    }
  }

  return collected.join("\n").trim();
}

/**
 * Validates a Feishu resource key (`image_key` / `file_key`), rejecting empty values,
 * path separators (`/`, `\`), parent traversal (`..`), whitespace, or control characters.
 */
export function isValidFeishuResourceKey(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  if (value.length === 0 || value.length > MAX_RESOURCE_KEY_LENGTH) {
    return false;
  }
  if (
    value.includes("/") ||
    value.includes("\\") ||
    value.includes("..") ||
    /\s/.test(value) ||
    /[\x00-\x1f\x7f]/.test(value)
  ) {
    return false;
  }
  return true;
}

/**
 * Normalizes a Feishu-supplied `file_name` without synthesizing placeholder names.
 */
export function sanitizeFeishuOriginalName(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const cleaned = value.replace(/\0/g, "").trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

interface ResolvedPostPayload {
  readonly title?: string;
  readonly content: readonly unknown[];
  readonly files: readonly unknown[];
}

function looksLikePostLocaleBody(record: Record<string, unknown>): boolean {
  return (
    Array.isArray(record.content) ||
    Array.isArray(record.files) ||
    (typeof record.title === "string" && record.title.trim().length > 0)
  );
}

function pickPostLocaleContainer(root: Record<string, unknown>): Record<string, unknown> | undefined {
  if (looksLikePostLocaleBody(root)) {
    return root;
  }
  for (const preferredLocale of ["zh_cn", "en_us", "ja_jp"]) {
    const candidate = asRecord(root[preferredLocale]);
    if (candidate && looksLikePostLocaleBody(candidate)) {
      return candidate;
    }
  }
  for (const value of Object.values(root)) {
    const candidate = asRecord(value);
    if (candidate && looksLikePostLocaleBody(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function resolvePostPayload(parsed: Record<string, unknown>): ResolvedPostPayload {
  const postWrapper = asRecord(parsed.post);
  const searchRoot = postWrapper ?? parsed;
  const body = pickPostLocaleContainer(searchRoot);

  const title =
    typeof body?.title === "string" && body.title.replace(/\0/g, "").trim().length > 0
      ? body.title.replace(/\0/g, "").trim()
      : undefined;

  const content = Array.isArray(body?.content) ? body.content : [];

  const files: unknown[] = [];
  const pushFiles = (candidate: unknown): void => {
    if (Array.isArray(candidate)) {
      files.push(...candidate);
    }
  };
  if (body) {
    pushFiles(body.files);
  }
  if (postWrapper && postWrapper !== body) {
    pushFiles(postWrapper.files);
  }
  if (parsed !== body && parsed !== postWrapper) {
    pushFiles(parsed.files);
  }

  return {
    ...(title ? { title } : {}),
    content,
    files,
  };
}

function matchesBotIdentity(
  candidateId: string | undefined,
  candidateName: string | undefined,
  normalizedBotId: string | undefined,
): boolean {
  const cleanId = candidateId?.trim();
  if (normalizedBotId !== undefined && normalizedBotId.length > 0) {
    return cleanId === normalizedBotId;
  }
  return Boolean(
    cleanId?.toLowerCase().includes("bot") ||
      candidateName?.toLowerCase().includes("bot") ||
      candidateName?.toLowerCase().includes("specovo"),
  );
}

function cleanTextFragment(
  text: string,
  matchedMentionKeys: ReadonlySet<string>,
  stripPlainAtBot: boolean,
): string {
  let cleaned = text.replace(/\0/g, "");
  for (const key of matchedMentionKeys) {
    cleaned = cleaned.split(key).join(" ");
  }
  if (stripPlainAtBot) {
    cleaned = cleaned.replace(/^\s*@bot\b[:\s,]*/i, "");
  }
  let inCodeFence = false;
  const lines = cleaned.split("\n").map((line) => {
    const trimmed = line.trim();
    if (trimmed.startsWith("```")) {
      inCodeFence = !inCodeFence;
      return trimmed;
    }
    if (inCodeFence) {
      return line;
    }
    return line.replace(/[ \t]{2,}/g, " ").trim();
  });
  return lines.join("\n").trim();
}

function formatLinkNode(record: Record<string, unknown>): string {
  const text = typeof record.text === "string" ? record.text.replace(/\0/g, "") : "";
  const href = typeof record.href === "string" ? record.href.replace(/\0/g, "").trim() : "";
  if (href && text && text.trim() !== href) {
    return `[${text}](${href})`;
  }
  if (text) {
    return text;
  }
  return href;
}

function formatCodeBlockNode(record: Record<string, unknown>): string {
  const code = typeof record.text === "string" ? record.text.replace(/\0/g, "") : "";
  const lang = typeof record.language === "string" ? record.language.replace(/\0/g, "").trim() : "";
  if (!code) {
    return "";
  }
  return `\`\`\`${lang}\n${code}\n\`\`\``;
}

function renderInlinePostNodeText(record: Record<string, unknown>): string {
  const tag = typeof record.tag === "string" ? record.tag.trim().toLowerCase() : "";
  switch (tag) {
    case "a":
      return formatLinkNode(record);
    case "code": {
      const text = typeof record.text === "string" ? record.text.replace(/\0/g, "") : "";
      return text ? `\`${text}\`` : "";
    }
    case "code_block":
    case "pre":
      return formatCodeBlockNode(record);
    case "br":
      return "\n";
    case "hr":
      return "\n---\n";
    case "md":
    case "lark_md": {
      if (typeof record.text === "string") {
        return record.text.replace(/\0/g, "");
      }
      if (typeof record.content === "string") {
        return record.content.replace(/\0/g, "");
      }
      return "";
    }
    case "at": {
      const userName = typeof record.user_name === "string" ? record.user_name.replace(/\0/g, "").trim() : "";
      return userName ? `@${userName}` : "";
    }
    default:
      if (typeof record.text === "string") {
        return record.text.replace(/\0/g, "");
      }
      return "";
  }
}

export function extractPostPlainText(parsed: Record<string, unknown>): string {
  const resolved = resolvePostPayload(parsed);
  const parts: string[] = [];
  if (resolved.title) {
    parts.push(resolved.title);
  }
  for (const paragraph of resolved.content) {
    if (!Array.isArray(paragraph)) {
      continue;
    }
    const lineParts: string[] = [];
    for (const node of paragraph) {
      const record = asRecord(node);
      if (!record) {
        continue;
      }
      const tag = typeof record.tag === "string" ? record.tag.trim().toLowerCase() : "";
      if (tag === "img" || tag === "media") {
        continue;
      }
      const rendered = renderInlinePostNodeText(record);
      if (rendered) {
        lineParts.push(rendered);
      }
    }
    const joined = lineParts.join("");
    if (joined.trim().length > 0) {
      parts.push(joined);
    }
  }
  return parts.join("\n").replace(/\0/g, "").trim();
}

interface ParsedPostResult {
  readonly rawText: string;
  readonly cleanText: string;
  readonly isBotMention: boolean;
  readonly segments: ParsedFeishuSegment[];
  readonly attachments: ParsedFeishuAttachmentRef[];
}

function parsePostMessageContent(
  parsed: Record<string, unknown>,
  matchedMentionKeys: ReadonlySet<string>,
  initialIsBotMention: boolean,
  normalizedBotId: string | undefined,
): ParsedPostResult {
  const resolved = resolvePostPayload(parsed);
  const segments: ParsedFeishuSegment[] = [];
  const attachments: ParsedFeishuAttachmentRef[] = [];
  const seenFileKeys = new Set<string>();
  const rawParagraphs: string[] = [];

  let isBotMention = initialIsBotMention;
  let currentCleanBuffer = "";

  const flushCleanBuffer = (): void => {
    const cleaned = cleanTextFragment(
      currentCleanBuffer,
      matchedMentionKeys,
      isBotMention && !normalizedBotId,
    );
    currentCleanBuffer = "";
    if (cleaned.length > 0) {
      segments.push({ kind: "text", text: cleaned });
    }
  };

  const appendCleanText = (fragment: string): void => {
    if (!fragment) {
      return;
    }
    currentCleanBuffer += fragment;
  };

  if (resolved.title) {
    rawParagraphs.push(resolved.title);
    appendCleanText(resolved.title);
  }

  for (const paragraph of resolved.content) {
    if (!Array.isArray(paragraph)) {
      continue;
    }
    const rawLineParts: string[] = [];
    let wroteParagraphBreak = false;
    const ensureParagraphBreak = (): void => {
      if (!wroteParagraphBreak && currentCleanBuffer.length > 0 && !currentCleanBuffer.endsWith("\n")) {
        currentCleanBuffer += "\n";
      }
      wroteParagraphBreak = true;
    };

    for (const node of paragraph) {
      const record = asRecord(node);
      if (!record) {
        continue;
      }
      const tag = typeof record.tag === "string" ? record.tag.trim().toLowerCase() : "";

      if (tag === "img") {
        const imageKey = record.image_key;
        if (isValidFeishuResourceKey(imageKey)) {
          flushCleanBuffer();
          const ref: ParsedFeishuAttachmentRef = {
            sourceType: "image",
            resourceKey: imageKey,
          };
          attachments.push(ref);
          segments.push({
            kind: "attachment",
            sourceType: "image",
            resourceKey: imageKey,
          });
        }
        continue;
      }

      if (tag === "media") {
        const fileKey = record.file_key;
        if (isValidFeishuResourceKey(fileKey)) {
          const originalName = sanitizeFeishuOriginalName(record.file_name);
          flushCleanBuffer();
          seenFileKeys.add(fileKey);
          const ref: ParsedFeishuAttachmentRef = {
            sourceType: "file",
            resourceKey: fileKey,
            ...(originalName ? { originalName } : {}),
          };
          attachments.push(ref);
          segments.push({
            kind: "attachment",
            sourceType: "file",
            resourceKey: fileKey,
            ...(originalName ? { originalName } : {}),
          });
        }
        continue;
      }

      if (tag === "at") {
        const candidateId =
          (typeof record.open_id === "string" ? record.open_id : undefined) ??
          (typeof record.user_id === "string" ? record.user_id : undefined) ??
          (typeof record.id === "string" ? record.id : undefined);
        const userName =
          typeof record.user_name === "string" ? record.user_name.replace(/\0/g, "").trim() : undefined;
        const rendered = userName ? `@${userName}` : candidateId ? `@${candidateId}` : "@bot";
        rawLineParts.push(rendered);

        if (matchesBotIdentity(candidateId, userName, normalizedBotId)) {
          isBotMention = true;
          // Strip matched bot mention cleanly from text segments.
          if (currentCleanBuffer.length > 0 && !/\s$/.test(currentCleanBuffer)) {
            currentCleanBuffer += " ";
          }
        } else if (userName) {
          ensureParagraphBreak();
          appendCleanText(`@${userName}`);
        }
        continue;
      }

      const rendered = renderInlinePostNodeText(record);
      if (rendered) {
        rawLineParts.push(rendered);
        ensureParagraphBreak();
        appendCleanText(rendered);
      }
    }

    const rawLine = rawLineParts.join("");
    if (rawLine.trim().length > 0) {
      rawParagraphs.push(rawLine);
    }
  }

  // Check plain `@bot` mention fallback across accumulated text when botOpenId is unset.
  const rawText = rawParagraphs.join("\n").replace(/\0/g, "").trim();
  if (!isBotMention && !normalizedBotId && /(?:^|\s)@bot\b/i.test(rawText)) {
    isBotMention = true;
  }

  flushCleanBuffer();

  // If plain `@bot` was detected mid-post after an earlier text segment was flushed, strip it from text segments.
  if (isBotMention && !normalizedBotId) {
    for (let index = 0; index < segments.length; index += 1) {
      const seg = segments[index];
      if (seg?.kind !== "text") {
        continue;
      }
      const stripped = seg.text.replace(/^\s*@bot\b[:\s,]*/i, "").trim();
      if (stripped !== seg.text) {
        if (stripped.length > 0) {
          segments[index] = { kind: "text", text: stripped };
        } else {
          segments.splice(index, 1);
          index -= 1;
        }
      }
    }
  }

  // Append top-level / locale-level `post.files` after body content.
  for (const fileEntry of resolved.files) {
    const fileRecord = asRecord(fileEntry);
    if (!fileRecord) {
      continue;
    }
    if (fileRecord.is_folder === true) {
      continue;
    }
    const fileKey = fileRecord.file_key;
    if (!isValidFeishuResourceKey(fileKey) || seenFileKeys.has(fileKey)) {
      continue;
    }
    seenFileKeys.add(fileKey);
    const originalName = sanitizeFeishuOriginalName(fileRecord.file_name);
    const ref: ParsedFeishuAttachmentRef = {
      sourceType: "file",
      resourceKey: fileKey,
      ...(originalName ? { originalName } : {}),
    };
    attachments.push(ref);
    segments.push({
      kind: "attachment",
      sourceType: "file",
      resourceKey: fileKey,
      ...(originalName ? { originalName } : {}),
    });
  }

  const cleanText = segments
    .filter((segment): segment is { readonly kind: "text"; readonly text: string } => segment.kind === "text")
    .map((segment) => segment.text)
    .join("\n")
    .trim();

  return {
    rawText,
    cleanText,
    isBotMention,
    segments,
    attachments,
  };
}

export function parseFeishuMessageContent(
  input: {
    readonly messageType?: string;
    readonly content?: string;
    readonly mentions?: ReadonlyArray<{
      readonly key?: string;
      readonly id?: string | { readonly open_id?: string };
      readonly name?: string;
    }>;
  },
  botOpenId?: string,
): ParsedFeishuMessageContent {
  const messageType = input.messageType?.trim().toLowerCase() ?? "";

  // Voice bubbles (`message_type: "audio"`) are ignored with zero attachments.
  if (messageType === "audio") {
    return {
      rawText: "",
      cleanText: "",
      isBotMention: false,
      segments: [],
      attachments: [],
    };
  }

  const mentions = input.mentions ?? [];
  const normalizedBotId = botOpenId?.trim();
  const matchedMentionKeys = new Set<string>();
  let isBotMention = false;

  for (const mention of mentions) {
    const mentionOpenId =
      typeof mention.id === "string"
        ? mention.id.trim()
        : mention.id?.open_id?.trim();
    if (matchesBotIdentity(mentionOpenId, mention.name, normalizedBotId)) {
      isBotMention = true;
      if (mention.key) {
        matchedMentionKeys.add(mention.key);
      }
    }
  }

  const rawContent = input.content ?? "";
  let parsedJson: Record<string, unknown> | undefined;
  try {
    const candidate: unknown = JSON.parse(rawContent);
    parsedJson = asRecord(candidate);
  } catch {
    parsedJson = undefined;
  }

  if (messageType === "image") {
    const imageKey = parsedJson?.image_key;
    if (isValidFeishuResourceKey(imageKey)) {
      const ref: ParsedFeishuAttachmentRef = {
        sourceType: "image",
        resourceKey: imageKey,
      };
      return {
        rawText: "",
        cleanText: "",
        isBotMention,
        segments: [{ kind: "attachment", sourceType: "image", resourceKey: imageKey }],
        attachments: [ref],
      };
    }
    return {
      rawText: "",
      cleanText: "",
      isBotMention,
      segments: [],
      attachments: [],
    };
  }

  if (messageType === "file") {
    if (parsedJson && parsedJson.is_folder !== true && isValidFeishuResourceKey(parsedJson.file_key)) {
      const fileKey = parsedJson.file_key;
      const originalName = sanitizeFeishuOriginalName(parsedJson.file_name);
      const ref: ParsedFeishuAttachmentRef = {
        sourceType: "file",
        resourceKey: fileKey,
        ...(originalName ? { originalName } : {}),
      };
      return {
        rawText: "",
        cleanText: "",
        isBotMention,
        segments: [
          {
            kind: "attachment",
            sourceType: "file",
            resourceKey: fileKey,
            ...(originalName ? { originalName } : {}),
          },
        ],
        attachments: [ref],
      };
    }
    return {
      rawText: "",
      cleanText: "",
      isBotMention,
      segments: [],
      attachments: [],
    };
  }

  if (messageType === "post" && parsedJson) {
    return parsePostMessageContent(parsedJson, matchedMentionKeys, isBotMention, normalizedBotId);
  }

  if (messageType === "interactive" && parsedJson) {
    const cardText = extractInteractiveCardText(parsedJson);
    return {
      rawText: cardText,
      cleanText: cardText,
      isBotMention,
      segments: cardText.length > 0 ? [{ kind: "text", text: cardText }] : [],
      attachments: [],
    };
  }

  let rawText = "";
  if (parsedJson && typeof parsedJson.text === "string") {
    rawText = parsedJson.text;
  } else if (!parsedJson) {
    rawText = rawContent;
  }

  // Strip ASCII NUL bytes while preserving normal whitespace/newlines.
  rawText = rawText.replace(/\0/g, "").trim();

  // Support plain `@Bot` prefix when `botOpenId` is unset in deterministic fixtures.
  if (!isBotMention && !normalizedBotId && /(?:^|\s)@bot\b/i.test(rawText)) {
    isBotMention = true;
  }

  let cleanText = rawText;
  for (const key of matchedMentionKeys) {
    cleanText = cleanText.split(key).join(" ");
  }
  if (isBotMention) {
    cleanText = cleanText.replace(/^\s*@bot\b[:\s,]*/i, "");
  }
  cleanText = cleanText.replace(/[ \t]{2,}/g, " ").trim();

  return {
    rawText,
    cleanText,
    isBotMention,
    segments: cleanText.length > 0 ? [{ kind: "text", text: cleanText }] : [],
    attachments: [],
  };
}

export function parseIncomingFeishuMessage(
  event: FeishuIncomingMessageEvent,
  botOpenId?: string,
): ParsedFeishuMessageContent {
  return parseFeishuMessageContent(
    {
      messageType: event.message.message_type,
      content: event.message.content,
      mentions: event.message.mentions,
    },
    botOpenId,
  );
}

export function parseFeishuCreateTimeMs(
  createTime?: string,
  fallbackIso?: string,
  fallbackNowMs: number = Date.now(),
): number {
  if (createTime) {
    const numeric = Number(createTime);
    if (Number.isFinite(numeric) && numeric > 0) {
      return Math.floor(numeric < 10_000_000_000 ? numeric * 1000 : numeric);
    }
  }
  if (fallbackIso) {
    const parsed = Date.parse(fallbackIso);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed);
    }
  }
  return Math.max(0, Math.floor(fallbackNowMs));
}
