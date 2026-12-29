import path from 'node:path';

export interface DisplayPathRoots {
  readonly worktreePath?: string;
  readonly repoPath?: string;
  readonly projectDir?: string;
  readonly skillsDir?: string;
  readonly specovoHome?: string;
}

export interface StreamingThinkingBlock {
  readonly id: string;
  readonly kind: 'thinking';
  readonly status: 'streaming' | 'done';
  readonly content: string;
  readonly durationMs?: number;
}

export interface StreamingToolBlock {
  readonly id: string;
  readonly kind: 'tool';
  readonly toolCallId: string;
  readonly toolName: string;
  readonly status: 'running' | 'done' | 'error';
  readonly title: string;
  readonly detailMarkdown: string;
  readonly compactToolLabel?: string;
  readonly compactArg?: string;
  readonly durationMs?: number;
}

export interface StreamingSubagentBlock {
  readonly id: string;
  readonly kind: 'subagent';
  readonly subagentId: string;
  readonly toolCallId?: string;
  readonly description: string;
  readonly prompt?: string;
  readonly status: 'running' | 'done' | 'error' | 'interrupted';
  readonly children: readonly (StreamingThinkingBlock | StreamingToolBlock)[];
  readonly summary?: string;
  readonly durationMs?: number;
}

export interface StreamingTextBlock {
  readonly id: string;
  readonly kind: 'text';
  readonly status: 'streaming' | 'done';
  readonly content: string;
}

export type StreamingTurnBlock =
  | StreamingThinkingBlock
  | StreamingToolBlock
  | StreamingSubagentBlock
  | StreamingTextBlock;

export type StreamingTurnEvent =
  | {
      readonly type: 'thinking_start';
      readonly streamId?: string;
      readonly contentIndex?: number;
      readonly subagentId?: string;
      readonly subagentDescription?: string;
      readonly parentToolCallId?: string;
    }
  | {
      readonly type: 'thinking_delta';
      readonly delta: string;
      readonly fullThinking?: string;
      readonly streamId?: string;
      readonly contentIndex?: number;
      readonly subagentId?: string;
      readonly subagentDescription?: string;
      readonly parentToolCallId?: string;
    }
  | {
      readonly type: 'thinking_end';
      readonly content: string;
      readonly durationMs?: number;
      readonly streamId?: string;
      readonly contentIndex?: number;
      readonly subagentId?: string;
      readonly subagentDescription?: string;
      readonly parentToolCallId?: string;
    }
  | {
      readonly type: 'text_start';
      readonly streamId?: string;
      readonly contentIndex?: number;
    }
  | {
      readonly type: 'text_delta';
      readonly delta: string;
      readonly fullText?: string;
      readonly streamId?: string;
      readonly contentIndex?: number;
    }
  | {
      readonly type: 'text_end';
      readonly content: string;
      readonly streamId?: string;
      readonly contentIndex?: number;
    }
  | {
      readonly type: 'tool_start';
      readonly toolCallId: string;
      readonly toolName: string;
      readonly arguments: Record<string, unknown>;
      readonly pathRoots?: DisplayPathRoots;
      readonly subagentId?: string;
      readonly subagentDescription?: string;
      readonly parentToolCallId?: string;
    }
  | {
      readonly type: 'tool_end';
      readonly toolCallId: string;
      readonly toolName: string;
      readonly arguments: Record<string, unknown>;
      readonly outputText: string;
      readonly isError: boolean;
      readonly durationMs?: number;
      readonly pathRoots?: DisplayPathRoots;
      readonly subagentId?: string;
      readonly subagentDescription?: string;
      readonly parentToolCallId?: string;
    }
  | {
      readonly type: 'subagent_start';
      readonly subagentId: string;
      readonly description: string;
      readonly prompt?: string;
      readonly toolCallId?: string;
      readonly pathRoots?: DisplayPathRoots;
    }
  | {
      readonly type: 'subagent_end';
      readonly subagentId: string;
      readonly toolCallId?: string;
      readonly status: 'done' | 'error' | 'interrupted';
      readonly summary?: string;
      readonly durationMs?: number;
      readonly pathRoots?: DisplayPathRoots;
    };

export type StreamingTurnEventHandler = (
  event: StreamingTurnEvent,
) => void | Promise<void>;

export const TURN_EVENT_OBSERVER_SYMBOL = Symbol.for(
  'specovo.streaming.turnEventObserver',
);

export function attachTurnEventObserver<T extends object>(
  target: T,
  handler: StreamingTurnEventHandler,
): T {
  (target as Record<symbol, unknown>)[TURN_EVENT_OBSERVER_SYMBOL] = handler;
  return target;
}

export function extractTurnEventObserver(
  candidate: unknown,
): StreamingTurnEventHandler | undefined {
  if (!candidate || (typeof candidate !== 'object' && typeof candidate !== 'function')) {
    return undefined;
  }
  const fn = (candidate as Record<symbol, unknown>)[TURN_EVENT_OBSERVER_SYMBOL];
  return typeof fn === 'function' ? (fn as StreamingTurnEventHandler) : undefined;
}

const RAW_GIT_DIFF_FENCE_RE =
  /```(?:diff|patch)?\n(?:diff --git |--- a\/|\+\+\+ b\/|@@ -)[\s\S]*?```/g;
const RAW_UNFENCED_DIFF_LINE_RE =
  /^(?:diff --git |index [0-9a-f]{7,}\.\.[0-9a-f]{7,}|--- a\/|\+\+\+ b\/|@@ -\d+)/m;
const MAX_TOOL_DETAIL_CHARS = 3500;

function escapeMarkdownEntities(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Strip accidental raw Git diff walls so conversational assistant prose never exposes
 * raw source-code diffs directly in chat threads.
 */
export function stripRawDiffWalls(text: string): string {
  let sanitized = text.replace(
    RAW_GIT_DIFF_FENCE_RE,
    '_(Source-code diff omitted — govern via Spec & verification Cloud Docs.)_',
  );
  if (RAW_UNFENCED_DIFF_LINE_RE.test(sanitized)) {
    const lines = sanitized.split('\n');
    const kept: string[] = [];
    let omittedDiffLines = false;
    for (const line of lines) {
      if (
        line.startsWith('diff --git ') ||
        line.startsWith('--- a/') ||
        line.startsWith('+++ b/') ||
        line.startsWith('@@ -') ||
        /^index [0-9a-f]{7,}\.\.[0-9a-f]{7,}/.test(line)
      ) {
        omittedDiffLines = true;
        continue;
      }
      kept.push(line);
    }
    if (omittedDiffLines) {
      kept.push('_(Source-code diff omitted.)_');
    }
    sanitized = kept.join('\n');
  }
  return sanitized.trim();
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function cleanPosixRoot(raw: string | undefined): string | undefined {
  if (!raw) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  const resolved = path.resolve(trimmed).replace(/\\/g, '/').replace(/\/+$/, '');
  return resolved.length > 1 ? resolved : undefined;
}

/**
 * Normalizes known host workspace/project/skill directory prefixes into clean
 * workspace-relative or symbolic display paths (`./`, ``, `$SKILLS`, `$SPECOVO`)
 * without ever emitting `<path>` placeholders or corrupting `/tmp/...`, `2>/dev/null`,
 * `https://...`, `ssh://...`, or `git@...`.
 */
export function normalizeDisplayPaths(
  text: string,
  roots?: DisplayPathRoots,
): string {
  if (!text || !roots) {
    return text;
  }

  const mappings: Array<{
    readonly prefix: string;
    readonly withSlash: string;
    readonly exact: string;
  }> = [];

  const pushMapping = (
    rawRoot: string | undefined,
    withSlash: string,
    exact: string,
  ): void => {
    const clean = cleanPosixRoot(rawRoot);
    if (!clean) {
      return;
    }
    if (!mappings.some((entry) => entry.prefix === clean)) {
      mappings.push({ prefix: clean, withSlash, exact });
    }
  };

  pushMapping(roots.worktreePath, './', '.');
  pushMapping(roots.repoPath, './', '.');
  pushMapping(roots.projectDir, '', '$PROJECT');
  pushMapping(roots.skillsDir, '$SKILLS/', '$SKILLS');
  pushMapping(roots.specovoHome, '$SPECOVO/', '$SPECOVO');

  if (mappings.length === 0) {
    return text;
  }

  // Longest prefix first so worktree/project/skills win over parent specovoHome.
  mappings.sort((a, b) => b.prefix.length - a.prefix.length);

  let normalized = text;
  for (const mapping of mappings) {
    const escaped = escapeRegExp(mapping.prefix);
    const withSlashRe = new RegExp(`${escaped}/`, 'g');
    normalized = normalized.replace(withSlashRe, mapping.withSlash);

    // Replace exact root only when followed by non-path-word boundary so sibling dirs
    // like `/home/zaber/.specovo-other` are untouched.
    const exactRe = new RegExp(`${escaped}(?=$|[\\s"'\\)\\],;:?&#])`, 'g');
    normalized = normalized.replace(exactRe, mapping.exact);
  }

  return normalized;
}

function formatToolDisplayPath(
  rawPath: unknown,
  roots?: DisplayPathRoots,
): string {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return '(file)';
  }
  const trimmed = rawPath.trim();
  const normalized = normalizeDisplayPaths(trimmed, roots);
  return normalized.startsWith('./') && normalized.length > 2
    ? normalized.slice(2)
    : normalized;
}

export function formatDuration(durationMs?: number): string {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) {
    return '';
  }
  if (durationMs < 1000) {
    return `${Math.round(durationMs)}ms`;
  }
  if (durationMs < 60_000) {
    return `${(durationMs / 1000).toFixed(1)}s`;
  }
  const mins = Math.floor(durationMs / 60_000);
  const secs = Math.round((durationMs % 60_000) / 1000);
  if (secs === 60) {
    return `${mins + 1}m`;
  }
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

export function clipSingleLine(raw: string, maxLen = 88): string {
  const single = raw.replace(/\s+/g, ' ').trim();
  if (single.length <= maxLen) {
    return single;
  }
  return `${single.slice(0, Math.max(1, maxLen - 1))}…`;
}

export function boundSectionText(raw: string, maxChars = MAX_TOOL_DETAIL_CHARS): string {
  const cleaned = raw.replace(/\r\n/g, '\n').replace(/\0/g, '');
  if (cleaned.length <= maxChars) {
    return cleaned;
  }
  let cutIndex = maxChars;
  const lastNewline = cleaned.lastIndexOf('\n', maxChars);
  if (lastNewline > maxChars - 240 && lastNewline > 0) {
    cutIndex = lastNewline;
  } else if (cutIndex > 0 && cutIndex < cleaned.length) {
    const prevCode = cleaned.charCodeAt(cutIndex - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      cutIndex -= 1;
    }
  }
  const head = cleaned.slice(0, cutIndex);
  const remainder = cleaned.slice(cutIndex);
  const extraLines = Math.max(
    1,
    remainder.split('\n').length - (remainder.startsWith('\n') ? 1 : 0),
  );
  return `${head}\n… (${extraLines} more ${extraLines === 1 ? 'line' : 'lines'})`;
}

function buildCodeFence(
  lang: string,
  content: string,
  maxChars = MAX_TOOL_DETAIL_CHARS,
): string {
  const bounded = boundSectionText(content, maxChars);
  const fence = bounded.includes('```') ? '~~~~' : '```';
  return `${fence}${lang}\n${bounded}\n${fence}`;
}

function inferFenceLangFromPath(displayPath: string): string {
  const ext = path.extname(displayPath).toLowerCase();
  switch (ext) {
    case '.md':
    case '.mdx':
      return 'markdown';
    case '.ts':
    case '.mts':
    case '.cts':
      return 'ts';
    case '.js':
    case '.mjs':
    case '.cjs':
      return 'js';
    case '.json':
    case '.jsonc':
      return 'json';
    case '.sh':
    case '.bash':
      return 'bash';
    case '.yaml':
    case '.yml':
      return 'yaml';
    default:
      return 'text';
  }
}

function formatEditDiff(
  args: Record<string, unknown>,
  roots?: DisplayPathRoots,
): string | undefined {
  const pairs: Array<{ oldText: string; newText: string }> = [];
  if (Array.isArray(args.edits)) {
    for (const item of args.edits) {
      if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        if (typeof rec.oldText === 'string' && typeof rec.newText === 'string') {
          pairs.push({ oldText: rec.oldText, newText: rec.newText });
        }
      }
    }
  } else if (typeof args.oldText === 'string' && typeof args.newText === 'string') {
    pairs.push({ oldText: args.oldText, newText: args.newText });
  }
  if (pairs.length === 0) {
    return undefined;
  }
  const chunks: string[] = [];
  for (const pair of pairs) {
    const oldNorm = normalizeDisplayPaths(pair.oldText, roots).replace(/\r\n/g, '\n');
    const newNorm = normalizeDisplayPaths(pair.newText, roots).replace(/\r\n/g, '\n');
    const oldLines = oldNorm.split('\n').map((line) => `- ${line}`);
    const newLines = newNorm.split('\n').map((line) => `+ ${line}`);
    chunks.push([...oldLines, ...newLines].join('\n'));
  }
  return chunks.join('\n...\n');
}

function extractStringListArg(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
      .map((entry) => entry.trim());
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) {
      return [];
    }
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parsed
            .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
            .map((entry) => entry.trim());
        }
      } catch {
        // Treat as literal string below
      }
    }
    return [trimmed];
  }
  return [];
}

function summarizeGenericCompactArg(
  args: Record<string, unknown>,
  roots?: DisplayPathRoots,
): string | undefined {
  for (const [key, val] of Object.entries(args)) {
    if (val === undefined || val === null) {
      continue;
    }
    if (typeof val === 'string' && val.trim()) {
      const normalized = clipSingleLine(normalizeDisplayPaths(val.trim(), roots), 60);
      return key === 'path' || key === 'command' || key === 'url' || key === 'id'
        ? normalized
        : `${key}=${normalized}`;
    }
    if (typeof val === 'number' || typeof val === 'boolean') {
      return `${key}=${String(val)}`;
    }
    if (Array.isArray(val) && val.length > 0) {
      const first = val[0];
      if (typeof first === 'string' && first.trim()) {
        const head = clipSingleLine(normalizeDisplayPaths(first.trim(), roots), 48);
        return val.length === 1 ? head : `${head} (+${val.length - 1})`;
      }
    }
  }
  return undefined;
}

/**
 * Strips heredoc payloads (`<<'EOF' ... EOF`) and joins backslash line continuations
 * across a multiline shell script so compact progress summaries retain substantive
 * commands (`herdr ...`, `specovo-bot ...`, `pnpm test`) following a heredoc prompt.
 */
export function stripShellHeredocsAndContinuations(raw: string): string {
  if (!raw) {
    return '';
  }
  const joinedContinuations = raw.replace(/\\\r?\n\s*/g, ' ');
  const lines = joinedContinuations.split(/\r?\n/);
  const kept: string[] = [];
  let activeDelimiter: string | null = null;
  let skipClosingSubshellParen = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (activeDelimiter !== null) {
      if (trimmed === activeDelimiter) {
        activeDelimiter = null;
      }
      continue;
    }
    if (skipClosingSubshellParen) {
      skipClosingSubshellParen = false;
      if (trimmed === ')' || trimmed === ')"' || trimmed === ")'") {
        continue;
      }
    }
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const hdMatch =
      /<<-?\s*(?:(['"])([A-Za-z_][A-Za-z0-9_]*)\1|([A-Za-z_][A-Za-z0-9_]*))/.exec(
        trimmed,
      );
    if (hdMatch) {
      activeDelimiter = hdMatch[2] ?? hdMatch[3] ?? null;
      const beforeHd = trimmed.slice(0, hdMatch.index).trim();
      skipClosingSubshellParen = /\$\([^)]*$/.test(beforeHd);
      const withoutHdToken = trimmed
        .replace(
          /<<-?\s*(?:(['"])[A-Za-z_][A-Za-z0-9_]*\1|[A-Za-z_][A-Za-z0-9_]*)/,
          '',
        )
        .trim();
      if (/^[A-Za-z_][A-Za-z0-9_]*=\$\(cat\s*$/.test(withoutHdToken)) {
        continue;
      }
      if (withoutHdToken) {
        kept.push(withoutHdToken);
      }
      continue;
    }
    kept.push(trimmed);
  }

  return kept.join(' ; ');
}

export function formatToolBlock(params: {
  readonly toolName: string;
  readonly arguments: Record<string, unknown>;
  readonly status: 'running' | 'done' | 'error';
  readonly outputText?: string;
  readonly durationMs?: number;
  readonly pathRoots?: DisplayPathRoots;
  readonly isSubagentCaller?: boolean;
}): {
  readonly title: string;
  readonly detailMarkdown: string;
  readonly compactToolLabel: string;
  readonly compactArg?: string;
} {
  const { toolName, status, durationMs, pathRoots, isSubagentCaller } = params;
  const args = params.arguments ?? {};
  const statusIcon = status === 'running' ? '⋯' : status === 'error' ? '✗' : '✓';
  const dur = status === 'running' ? '' : formatDuration(durationMs);
  const durSuffix = dur ? ` · ${dur}` : '';
  const rawOutput = params.outputText ?? '';
  const normalizedOutput = normalizeDisplayPaths(rawOutput, pathRoots);

  if (toolName === 'bash') {
    const rawCmd = typeof args.command === 'string' ? args.command : '';
    const normalizedCmd = normalizeDisplayPaths(rawCmd, pathRoots).trim();
    const firstNonEmpty =
      normalizedCmd
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0) ?? '(bash)';
    const isMultiline = normalizedCmd.includes('\n');
    const cmdHeader = clipSingleLine(
      isMultiline ? `${firstNonEmpty} …` : firstNonEmpty,
      78,
    );
    const title = `${statusIcon} $ ${cmdHeader}${durSuffix}`;

    const parts: string[] = [];
    if (normalizedCmd) {
      parts.push(buildCodeFence('bash', normalizedCmd, 1800));
    }
    if (status !== 'running') {
      const trimmedOut = normalizedOutput.trim();
      if (trimmedOut) {
        parts.push(buildCodeFence('text', trimmedOut, MAX_TOOL_DETAIL_CHARS));
      } else {
        parts.push('_(no output)_');
      }
    }
    const strippedCompactCmd = stripShellHeredocsAndContinuations(normalizedCmd);
    const hasReviewerHeredocContext =
      /spec-verify|reviewer-report-r/i.test(normalizedCmd) &&
      !/reviewer/i.test(strippedCompactCmd);
    const compactSource = strippedCompactCmd
      ? `${clipSingleLine(strippedCompactCmd, 2000)}${hasReviewerHeredocContext ? '\n# __specovo_reviewer__' : ''}`
      : clipSingleLine(cmdHeader, 200);
    return {
      title,
      detailMarkdown: parts.join('\n\n') || ' ',
      compactToolLabel: 'bash',
      compactArg: compactSource,
    };
  }

  if (toolName === 'read') {
    const displayPath = formatToolDisplayPath(args.path, pathRoots);
    const offset = typeof args.offset === 'number' ? args.offset : undefined;
    const limit = typeof args.limit === 'number' ? args.limit : undefined;
    const rangeTag =
      offset !== undefined && limit !== undefined
        ? `:${offset}-${offset + limit - 1}`
        : offset !== undefined
          ? `:${offset}+`
          : '';
    const pathWithRange = `${displayPath}${rangeTag}`;
    const title = `${statusIcon} read  ${clipSingleLine(pathWithRange, 74)}${durSuffix}`;

    const parts: string[] = [
      rangeTag
        ? `\`${displayPath}\` _(lines ${rangeTag.slice(1)})_`
        : `\`${displayPath}\``,
    ];
    if (status !== 'running') {
      const trimmedOut = normalizedOutput.trim();
      if (trimmedOut) {
        parts.push(buildCodeFence('text', trimmedOut, MAX_TOOL_DETAIL_CHARS));
      } else {
        parts.push('_(empty file)_');
      }
    }
    return {
      title,
      detailMarkdown: parts.join('\n\n'),
      compactToolLabel: 'read',
      compactArg: clipSingleLine(pathWithRange, 70),
    };
  }

  if (toolName === 'edit') {
    const displayPath = formatToolDisplayPath(args.path, pathRoots);
    const title = `${statusIcon} edit  ${clipSingleLine(displayPath, 74)}${durSuffix}`;
    const parts: string[] = displayPath.length > 74 ? [`\`${displayPath}\``] : [];
    const diffText = formatEditDiff(args, pathRoots);
    if (diffText) {
      parts.push(buildCodeFence('diff', diffText, 2400));
    }
    if (status !== 'running') {
      const trimmedOut = normalizedOutput.trim();
      if (trimmedOut) {
        if (status === 'error' || trimmedOut.includes('\n')) {
          parts.push(buildCodeFence('text', trimmedOut, 1500));
        } else {
          parts.push(escapeMarkdownEntities(trimmedOut));
        }
      }
    }
    return {
      title,
      detailMarkdown: parts.join('\n\n') || `\`${displayPath}\``,
      compactToolLabel: 'edit',
      compactArg: clipSingleLine(displayPath, 70),
    };
  }

  if (toolName === 'write') {
    const displayPath = formatToolDisplayPath(args.path, pathRoots);
    const title = `${statusIcon} write  ${clipSingleLine(displayPath, 73)}${durSuffix}`;
    const parts: string[] = displayPath.length > 73 ? [`\`${displayPath}\``] : [];
    if (typeof args.content === 'string') {
      const normalizedContent = normalizeDisplayPaths(args.content, pathRoots);
      parts.push(
        buildCodeFence(
          inferFenceLangFromPath(displayPath),
          normalizedContent,
          2400,
        ),
      );
    }
    if (status !== 'running') {
      const trimmedOut = normalizedOutput.trim();
      if (trimmedOut) {
        if (status === 'error' || trimmedOut.includes('\n')) {
          parts.push(buildCodeFence('text', trimmedOut, 1200));
        } else {
          parts.push(escapeMarkdownEntities(trimmedOut));
        }
      }
    }
    return {
      title,
      detailMarkdown: parts.join('\n\n') || `\`${displayPath}\``,
      compactToolLabel: 'write',
      compactArg: clipSingleLine(displayPath, 70),
    };
  }

  if (toolName === 'send_message') {
    const rawTo =
      typeof args.to === 'string' && args.to.trim()
        ? args.to.trim()
        : typeof args.id === 'string' && args.id.trim()
          ? args.id.trim()
          : '';
    const displayTo =
      isSubagentCaller ||
      !rawTo ||
      rawTo.toLowerCase() === 'main' ||
      rawTo.toLowerCase() === 'orchestrator'
        ? 'Orchestrator'
        : rawTo;
    const title = `${statusIcon} send_message → ${clipSingleLine(displayTo, 48)}${durSuffix}`;
    const msgBody =
      typeof args.message === 'string'
        ? args.message
        : typeof args.text === 'string'
          ? args.text
          : typeof args.content === 'string'
            ? args.content
            : '';
    const normalizedMsg = msgBody.trim()
      ? normalizeDisplayPaths(msgBody.trim(), pathRoots)
      : '';
    const parts: string[] = [];
    if (normalizedMsg) {
      parts.push(buildCodeFence('text', normalizedMsg, 1800));
    }
    if (status !== 'running' && normalizedOutput.trim()) {
      parts.push(buildCodeFence('text', normalizedOutput.trim(), 1200));
    }
    return {
      title,
      detailMarkdown: parts.join('\n\n') || '_(Sending message…)_',
      compactToolLabel: `send_message → ${clipSingleLine(displayTo, 32)}`,
      ...(normalizedMsg
        ? { compactArg: `"${clipSingleLine(normalizedMsg, 52)}"` }
        : {}),
    };
  }

  if (toolName === 'subagent_status') {
    const target =
      typeof args.id === 'string' && args.id.trim()
        ? args.id.trim()
        : typeof args.subagentId === 'string' && args.subagentId.trim()
          ? args.subagentId.trim()
          : '';
    const targetLabel = target ? clipSingleLine(target, 48) : '(all)';
    const title = `${statusIcon} subagent_status ${targetLabel}${durSuffix}`;
    const parts: string[] = [];
    if (Object.keys(args).length > 0) {
      parts.push(
        buildCodeFence(
          'json',
          normalizeDisplayPaths(JSON.stringify(args, null, 2), pathRoots),
          1200,
        ),
      );
    }
    if (status !== 'running' && normalizedOutput.trim()) {
      const trimmedOut = normalizedOutput.trim();
      let formattedJson: string | undefined;
      if (trimmedOut.startsWith('[') || trimmedOut.startsWith('{')) {
        try {
          formattedJson = JSON.stringify(JSON.parse(trimmedOut), null, 2);
        } catch {
          formattedJson = undefined;
        }
      }
      parts.push(
        formattedJson
          ? buildCodeFence('json', formattedJson, 1800)
          : buildCodeFence('text', trimmedOut, 1800),
      );
    }
    return {
      title,
      detailMarkdown: parts.join('\n\n') || '_(Inspecting direct subagents…)_',
      compactToolLabel: target ? 'subagent_status' : 'subagent_status (all)',
      ...(target ? { compactArg: clipSingleLine(target, 48) } : {}),
    };
  }

  if (toolName === 'web_search') {
    const queriesFromList = extractStringListArg(args.queries);
    const queryList =
      queriesFromList.length > 0
        ? queriesFromList
        : typeof args.query === 'string' && args.query.trim().length > 0
          ? [args.query.trim()]
          : [];
    const querySummary =
      queryList.length === 0
        ? '(web)'
        : queryList.length <= 2
          ? queryList.join(' · ')
          : `${queryList[0]} (+${queryList.length - 1})`;
    const providerList = extractStringListArg(args.provider);
    const providerTag =
      providerList.length === 1 && providerList[0] !== 'auto'
        ? ` [${providerList[0]}]`
        : providerList.length > 1
          ? ` [${providerList.join(', ')}]`
          : '';
    const summaryWithProvider = `${querySummary}${providerTag}`;
    const title = `${statusIcon} web_search  ${clipSingleLine(summaryWithProvider, 70)}${durSuffix}`;
    const parts: string[] = [];
    if (Object.keys(args).length > 0) {
      parts.push(
        buildCodeFence(
          'json',
          normalizeDisplayPaths(JSON.stringify(args, null, 2), pathRoots),
          1200,
        ),
      );
    }
    if (status !== 'running' && normalizedOutput.trim()) {
      parts.push(buildCodeFence('text', normalizedOutput.trim(), MAX_TOOL_DETAIL_CHARS));
    }
    const compactQuotes =
      queryList.length === 0
        ? undefined
        : queryList.length <= 2
          ? `${queryList.map((q) => `"${q}"`).join(' · ')}${providerTag}`
          : `"${queryList[0]}" (+${queryList.length - 1})${providerTag}`;
    return {
      title,
      detailMarkdown: parts.join('\n\n') || ' ',
      compactToolLabel: 'web_search',
      ...(compactQuotes ? { compactArg: clipSingleLine(compactQuotes, 68) } : {}),
    };
  }

  if (toolName === 'fetch_content') {
    const urlsFromList = extractStringListArg(args.urls);
    const urlList =
      urlsFromList.length > 0
        ? urlsFromList
        : typeof args.url === 'string' && args.url.trim().length > 0
          ? [args.url.trim()]
          : [];
    const urlSummary =
      urlList.length === 0
        ? '(url)'
        : urlList.length === 1
          ? urlList[0]!
          : `${urlList[0]} (+${urlList.length - 1})`;
    const modeTag =
      typeof args.mode === 'string' && args.mode.trim() && args.mode.trim() !== 'readable'
        ? ` (${args.mode.trim()})`
        : '';
    const fullUrlSummary = `${urlSummary}${modeTag}`;
    const title = `${statusIcon} fetch_content  ${clipSingleLine(fullUrlSummary, 67)}${durSuffix}`;
    const parts: string[] = [];
    if (Object.keys(args).length > 0) {
      parts.push(
        buildCodeFence(
          'json',
          normalizeDisplayPaths(JSON.stringify(args, null, 2), pathRoots),
          1200,
        ),
      );
    }
    if (status !== 'running' && normalizedOutput.trim()) {
      parts.push(buildCodeFence('text', normalizedOutput.trim(), MAX_TOOL_DETAIL_CHARS));
    }
    return {
      title,
      detailMarkdown: parts.join('\n\n') || ' ',
      compactToolLabel: 'fetch_content',
      ...(urlList.length > 0 ? { compactArg: clipSingleLine(fullUrlSummary, 68) } : {}),
    };
  }

  if (toolName === 'get_search_content') {
    const responseId =
      typeof args.responseId === 'string' && args.responseId.trim()
        ? args.responseId.trim()
        : '(stored)';
    const findList = extractStringListArg(args.findText);
    const selectorParts: string[] = [];
    if (findList.length === 1) {
      selectorParts.push(`find="${findList[0]}"`);
    } else if (findList.length > 1) {
      selectorParts.push(`find=[${findList.length}]`);
    }
    if (typeof args.query === 'string' && args.query.trim()) {
      selectorParts.push(`query="${args.query.trim()}"`);
    } else if (typeof args.queryIndex === 'number') {
      selectorParts.push(`q#${args.queryIndex}`);
    }
    if (typeof args.url === 'string' && args.url.trim()) {
      selectorParts.push(clipSingleLine(args.url.trim(), 28));
    } else if (typeof args.urlIndex === 'number') {
      selectorParts.push(`url#${args.urlIndex}`);
    }
    if (typeof args.offset === 'number') {
      selectorParts.push(`@${args.offset}`);
    }
    const selectorTag = selectorParts.length > 0 ? ` ${selectorParts.join(' ')}` : '';
    const summaryText = `${responseId}${selectorTag}`;
    const title = `${statusIcon} get_search_content  ${clipSingleLine(summaryText, 62)}${durSuffix}`;
    const parts: string[] = [];
    if (Object.keys(args).length > 0) {
      parts.push(
        buildCodeFence(
          'json',
          normalizeDisplayPaths(JSON.stringify(args, null, 2), pathRoots),
          1200,
        ),
      );
    }
    if (status !== 'running' && normalizedOutput.trim()) {
      parts.push(buildCodeFence('text', normalizedOutput.trim(), MAX_TOOL_DETAIL_CHARS));
    }
    return {
      title,
      detailMarkdown: parts.join('\n\n') || ' ',
      compactToolLabel: 'get_search_content',
      compactArg: clipSingleLine(summaryText, 68),
    };
  }

  if (toolName === 'source_check') {
    const rawClaim =
      typeof args.claim === 'string' && args.claim.trim()
        ? normalizeDisplayPaths(args.claim.trim(), pathRoots)
        : '';
    const claim = rawClaim || '(claim)';
    const title = `${statusIcon} source_check  ${clipSingleLine(claim, 68)}${durSuffix}`;
    const parts: string[] = [];
    if (Object.keys(args).length > 0) {
      parts.push(
        buildCodeFence(
          'json',
          normalizeDisplayPaths(JSON.stringify(args, null, 2), pathRoots),
          1200,
        ),
      );
    }
    if (status !== 'running' && normalizedOutput.trim()) {
      parts.push(buildCodeFence('text', normalizedOutput.trim(), MAX_TOOL_DETAIL_CHARS));
    }
    return {
      title,
      detailMarkdown: parts.join('\n\n') || ' ',
      compactToolLabel: 'source_check',
      ...(rawClaim ? { compactArg: `"${clipSingleLine(rawClaim, 64)}"` } : {}),
    };
  }

  const cleanToolName = clipSingleLine(toolName, 48);
  const genericArg = summarizeGenericCompactArg(args, pathRoots);
  const title = genericArg
    ? `${statusIcon} ${cleanToolName}  ${clipSingleLine(genericArg, 56)}${durSuffix}`
    : `${statusIcon} ${clipSingleLine(toolName, 76)}${durSuffix}`;
  const parts: string[] = [];
  if (Object.keys(args).length > 0) {
    const argsJson = normalizeDisplayPaths(JSON.stringify(args, null, 2), pathRoots);
    parts.push(buildCodeFence('json', argsJson, 1500));
  }
  if (status !== 'running' && normalizedOutput.trim()) {
    parts.push(buildCodeFence('text', normalizedOutput.trim(), 2400));
  }
  return {
    title,
    detailMarkdown: parts.join('\n\n') || ' ',
    compactToolLabel: cleanToolName,
    ...(genericArg ? { compactArg: genericArg } : {}),
  };
}
