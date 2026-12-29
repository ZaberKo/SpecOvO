import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  formatRoleOverrideTag,
  getWorkflowStageLabel,
  sortWorkflowsLatestFirst,
} from '../feishu/cards/workflow-presentation.js';
import {
  GIT_GRAPH_MAX_DATA_CHARS,
  computeGitGraphSnapshotContentHash,
  serializeGitGraphDataBlockContent,
  validateGitGraphSnapshot,
  type GitGraphBranchInfo,
  type GitGraphCommitNode,
  type GitGraphFileChange,
  type GitGraphFileChangeStatus,
  type GitGraphMergeReadiness,
  type GitGraphSnapshot,
  type GitGraphTagInfo,
  type GitGraphTaskChecklistItem,
  type GitGraphWorkflowItem,
} from '../feishu/docs/git-graph-schema.js';
import {
  resolveRequesterDisplayName,
  seedMemberNamesFromWorkflows,
} from '../feishu/docs/member-names.js';
import {
  assertPathWithinBoundary,
  isActiveChangeStage,
  type SpecovoStore,
  type WorkflowState,
} from '../storage/index.js';
import {
  getRefSha,
  getSymbolicHeadBranch,
  hasAnyCommits,
  isGitRepository,
  runGit,
} from './git.js';

const DEFAULT_MAX_COMMITS = 200;
const MAX_FILES_PER_COMMIT = 60;
const MAX_DIRTY_FILES_PER_WORKFLOW = 100;
const MAX_SPAN_COMMITS = 200;
const PLACEHOLDER_HASH = '0'.repeat(64);

export interface CollectProjectGitGraphOptions {
  readonly store: SpecovoStore;
  readonly projectId: string;
  readonly webOrigin?: string;
  readonly nowIso?: () => string;
  readonly maxCommits?: number;
  readonly maxDataChars?: number;
  /** Optional pre-resolved `open_id -> displayName` map (e.g. from cached `im.v1.chatMembers.get`). */
  readonly memberNames?: ReadonlyMap<string, string>;
}

interface HostPathSanitizer {
  sanitizeText(raw: string): string;
  sanitizeRelativePath(raw: string): string | undefined;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function createHostPathSanitizer(
  repoPath: string,
  specovoHome: string,
): HostPathSanitizer {
  const prefixes = Array.from(
    new Set(
      [
        path.resolve(repoPath),
        path.resolve(specovoHome),
        path.resolve(os.homedir()),
      ]
        .filter((p) => p.length > 1)
        .sort((a, b) => b.length - a.length),
    ),
  );
  const prefixPatterns = prefixes.map(
    (prefix) => new RegExp(`${escapeRegExp(prefix)}(?:[/\\\\][^\\s),;:'"\\]]*)?`, 'g'),
  );
  const repoPrefixPosix = `${path.resolve(repoPath).replace(/\\/g, '/').replace(/\/+$/, '')}/`;

  const sanitizeText = (raw: string): string => {
    if (!raw) {
      return raw;
    }
    // Preserve legitimate http(s)/ssh/git remote URLs.
    const preservedUrls: string[] = [];
    let out = raw.replace(/\b(?:https?|ssh|git):\/\/[^\s),;:'"]+/gi, (match) => {
      const idx = preservedUrls.push(match) - 1;
      return `__SPECOVO_GIT_URL_${idx}__`;
    });

    for (const pattern of prefixPatterns) {
      out = out.replace(pattern, '<path>');
    }
    out = out
      .replace(/~\/\.specovo(?:\/[^\s),;:'"\]]*)?/g, '<path>')
      .replace(/~\/[^\s),;:'"\]]+/g, '<path>')
      .replace(
        /(^|[\s(['":,=])(?:\/(?:home|Users|root|tmp|var|etc|srv|opt|private|mnt)\/[^\s),;:'"\]]+|[A-Za-z]:\\[^\s),;:'"\]]+)/g,
        '$1<path>',
      );

    return out.replace(
      /__SPECOVO_GIT_URL_(\d+)__/g,
      (_m, idx) => preservedUrls[Number(idx)] ?? '',
    );
  };

  const sanitizeRelativePath = (raw: string): string | undefined => {
    let normalized = raw.trim().replace(/\\/g, '/');
    if (!normalized) {
      return undefined;
    }
    // Unquote C-style quoted git paths if present.
    if (normalized.startsWith('"') && normalized.endsWith('"') && normalized.length >= 2) {
      normalized = normalized.slice(1, -1);
    }
    if (normalized.startsWith(repoPrefixPosix)) {
      normalized = normalized.slice(repoPrefixPosix.length);
    }
    while (normalized.startsWith('./')) {
      normalized = normalized.slice(2);
    }
    if (
      !normalized ||
      normalized.startsWith('/') ||
      normalized.startsWith('~') ||
      /^[A-Za-z]:\//.test(normalized) ||
      normalized.includes('\0')
    ) {
      return undefined;
    }
    const segments = normalized.split('/').filter(Boolean);
    if (segments.length === 0 || segments.some((s) => s === '..' || s === '.')) {
      return undefined;
    }
    const clean = segments.join('/');
    // Never leak specovoHome, repoPath, or host OS home path prefixes.
    for (const prefix of prefixes) {
      const posixPrefix = prefix.replace(/\\/g, '/').replace(/^\/+/, '');
      if (posixPrefix && (clean === posixPrefix || clean.startsWith(`${posixPrefix}/`))) {
        return undefined;
      }
    }
    return clean;
  };

  return { sanitizeText, sanitizeRelativePath };
}

/**
 * Parses GitHub-flavored Markdown task checkboxes (`- [x] ...`, `- [ ] ...`, `* [X] ...`)
 * from a workflow's `tasks.md` file into structured checklist items.
 */
export function parseTasksMarkdownChecklist(
  markdown: string,
  sanitizeText: (value: string) => string = (v) => v,
): GitGraphTaskChecklistItem[] {
  const items: GitGraphTaskChecklistItem[] = [];
  const usedIds = new Set<string>();
  const lines = markdown.split(/\r?\n/);

  for (const line of lines) {
    const match = /^\s*[-*+]\s+\[([ xX])\]\s+(.+?)\s*$/.exec(line);
    if (!match) {
      continue;
    }
    const done = match[1]!.toLowerCase() === 'x';
    const rawBody = match[2]!.trim();
    const idMatch = /^([0-9]+(?:\.[0-9]+)*)\b[\s:.-]*(.*)$/.exec(rawBody);
    const baseId = idMatch?.[1] ?? `t${items.length + 1}`;
    let id = baseId;
    let suffix = 2;
    while (usedIds.has(id)) {
      id = `${baseId}-${suffix++}`;
    }
    usedIds.add(id);

    const bodyText = sanitizeText(rawBody).slice(0, 240);
    items.push({
      id,
      text: bodyText,
      done,
    });
  }

  return items;
}

async function readActiveWorktreeTasksMarkdown(
  worktreePath: string,
  slug: string,
): Promise<string | undefined> {
  const resolvedWt = path.resolve(worktreePath);
  const candidates = [
    path.join(resolvedWt, 'spec', 'changes', slug, 'tasks.md'),
    path.join(resolvedWt, 'changes', slug, 'tasks.md'),
  ];
  for (const candidate of candidates) {
    try {
      const safePath = assertPathWithinBoundary(resolvedWt, candidate);
      const content = await fs.readFile(safePath, 'utf8');
      if (content.trim().length > 0) {
        return content;
      }
    } catch {
      // File missing or unreadable.
    }
  }
  return undefined;
}

function mapPorcelainStatus(xy: string): GitGraphFileChangeStatus {
  const x = xy[0] ?? ' ';
  const y = xy[1] ?? ' ';
  if (xy === '??') return 'A';
  if (x === 'U' || y === 'U' || xy === 'AA' || xy === 'DD') return 'U';
  if (x === 'R' || y === 'R') return 'R';
  if (x === 'C' || y === 'C') return 'C';
  if (x === 'D' || y === 'D') return 'D';
  if (x === 'A' || y === 'A') return 'A';
  return 'M';
}

async function collectWorktreeDirtyFiles(
  worktreePath: string,
  sanitizer: HostPathSanitizer,
): Promise<GitGraphFileChange[]> {
  const res = await runGit(worktreePath, ['-c', 'core.quotePath=false', 'status', '--porcelain=v1', '-z'], {
    allowFailure: true,
  });
  if (res.exitCode !== 0 || !res.stdout) {
    return [];
  }
  const tokens = res.stdout.split('\0');
  const seen = new Map<string, GitGraphFileChange>();

  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) {
      continue;
    }
    const xy = entry.slice(0, 2);
    const rawPath = entry.slice(3);
    // For renames/copies in `-z` porcelain output, the next NUL token is the original path.
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      i += 1;
    }
    const cleanPath = sanitizer.sanitizeRelativePath(rawPath);
    if (!cleanPath) {
      continue;
    }
    seen.set(cleanPath, {
      path: cleanPath,
      status: mapPorcelainStatus(xy),
    });
  }

  return Array.from(seen.values())
    .sort((a, b) => a.path.localeCompare(b.path))
    .slice(0, MAX_DIRTY_FILES_PER_WORKFLOW);
}

async function resolveDefaultBranch(repoPath: string): Promise<string> {
  const symHead = await getSymbolicHeadBranch(repoPath);
  if (symHead) {
    return symHead;
  }
  for (const candidate of ['main', 'master']) {
    const res = await runGit(
      repoPath,
      ['show-ref', '--verify', '--quiet', `refs/heads/${candidate}`],
      { allowFailure: true },
    );
    if (res.exitCode === 0) {
      return candidate;
    }
  }
  const originHead = await runGit(
    repoPath,
    ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'],
    { allowFailure: true },
  );
  if (originHead.exitCode === 0) {
    const stripped = originHead.stdout.trim().replace(/^origin\//, '');
    if (stripped) {
      return stripped;
    }
  }
  const firstLocal = await runGit(
    repoPath,
    ['for-each-ref', '--count=1', '--format=%(refname:short)', 'refs/heads'],
    { allowFailure: true },
  );
  if (firstLocal.exitCode === 0 && firstLocal.stdout.trim()) {
    return firstLocal.stdout.trim();
  }
  return 'main';
}

async function countAheadBehind(
  repoPath: string,
  baseRef: string,
  headRef: string,
): Promise<{ ahead: number; behind: number } | undefined> {
  const res = await runGit(
    repoPath,
    ['rev-list', '--left-right', '--count', `${baseRef}...${headRef}`],
    { allowFailure: true },
  );
  if (res.exitCode !== 0) {
    return undefined;
  }
  const parts = res.stdout.trim().split(/\s+/);
  const behind = Number.parseInt(parts[0] ?? '', 10);
  const ahead = Number.parseInt(parts[1] ?? '', 10);
  if (!Number.isFinite(ahead) || !Number.isFinite(behind)) {
    return undefined;
  }
  return {
    ahead: Math.max(0, ahead),
    behind: Math.max(0, behind),
  };
}

function isUnsupportedMergeTreeFlag(stderr: string, exitCode: number): boolean {
  if (exitCode === 129) {
    return true;
  }
  const lower = stderr.toLowerCase();
  return (
    lower.includes('unknown option') ||
    lower.includes('usage: git merge-tree') ||
    lower.includes('unrecognized')
  );
}

function parseMergeTreeConflictFiles(
  stdout: string,
  sanitizer: HostPathSanitizer,
): string[] {
  const lines = stdout.split(/\r?\n/);
  const files: string[] = [];
  // Line 0 is the resulting tree OID (40/64 hex chars).
  const startIdx = lines[0] && /^[0-9a-f]{40,64}$/i.test(lines[0].trim()) ? 1 : 0;
  for (let i = startIdx; i < lines.length; i += 1) {
    const raw = lines[i] ?? '';
    if (raw.trim() === '') {
      // Blank line separates conflicted file list from informational messages when `--no-messages` is absent.
      break;
    }
    if (raw.startsWith('CONFLICT (') || raw.startsWith('Auto-merging ')) {
      break;
    }
    const clean = sanitizer.sanitizeRelativePath(raw);
    if (clean) {
      files.push(clean);
    }
  }
  return Array.from(new Set(files)).sort();
}

async function probeReadOnlyMergeConflicts(
  repoPath: string,
  targetSha: string,
  headSha: string,
  sanitizer: HostPathSanitizer,
): Promise<{ status: 'clean' | 'conflict' | 'unknown'; conflictFiles: string[] }> {
  // Primary: Git >= 2.38 100% read-only in-memory merge-tree (`--write-tree --name-only --no-messages`).
  let res = await runGit(
    repoPath,
    ['-c', 'core.quotePath=false', 'merge-tree', '--write-tree', '--name-only', '--no-messages', targetSha, headSha],
    { allowFailure: true },
  );
  if (res.exitCode === 0) {
    return { status: 'clean', conflictFiles: [] };
  }
  if (res.exitCode === 1 && !isUnsupportedMergeTreeFlag(res.stderr, res.exitCode)) {
    const conflictFiles = parseMergeTreeConflictFiles(res.stdout, sanitizer);
    return { status: 'conflict', conflictFiles };
  }

  // Secondary retry without `--no-messages` in case an intermediate Git build supports `--write-tree --name-only`.
  if (isUnsupportedMergeTreeFlag(res.stderr, res.exitCode)) {
    res = await runGit(
      repoPath,
      ['-c', 'core.quotePath=false', 'merge-tree', '--write-tree', '--name-only', targetSha, headSha],
      { allowFailure: true },
    );
    if (res.exitCode === 0) {
      return { status: 'clean', conflictFiles: [] };
    }
    if (res.exitCode === 1 && !isUnsupportedMergeTreeFlag(res.stderr, res.exitCode)) {
      const conflictFiles = parseMergeTreeConflictFiles(res.stdout, sanitizer);
      return { status: 'conflict', conflictFiles };
    }
  }

  // Fallback for Git 2.30..2.37: intersect changed paths on `<mergeBase>..<targetSha>` and `<mergeBase>..<headSha>`.
  const mbRes = await runGit(repoPath, ['merge-base', targetSha, headSha], {
    allowFailure: true,
  });
  const mergeBase = mbRes.exitCode === 0 ? mbRes.stdout.trim() : '';
  if (!mergeBase) {
    return { status: 'unknown', conflictFiles: [] };
  }
  const [targetDiff, headDiff] = await Promise.all([
    runGit(repoPath, ['-c', 'core.quotePath=false', 'diff', '--name-only', `${mergeBase}..${targetSha}`], {
      allowFailure: true,
    }),
    runGit(repoPath, ['-c', 'core.quotePath=false', 'diff', '--name-only', `${mergeBase}..${headSha}`], {
      allowFailure: true,
    }),
  ]);
  if (targetDiff.exitCode !== 0 || headDiff.exitCode !== 0) {
    return { status: 'unknown', conflictFiles: [] };
  }
  const targetFiles = new Set(
    targetDiff.stdout
      .split(/\r?\n/)
      .map((line) => sanitizer.sanitizeRelativePath(line))
      .filter((p): p is string => Boolean(p)),
  );
  const conflictFiles = Array.from(
    new Set(
      headDiff.stdout
        .split(/\r?\n/)
        .map((line) => sanitizer.sanitizeRelativePath(line))
        .filter((p): p is string => p !== undefined && targetFiles.has(p)),
    ),
  ).sort();
  return {
    status: conflictFiles.length > 0 ? 'conflict' : 'clean',
    conflictFiles,
  };
}

function normalizeNumstatPath(raw: string): string {
  // Expand Git rename syntax like `dir/{old.ts => new.ts}`, `{sub => }/foo.ts`, or `old.ts => new.ts`.
  const braceMatch = /^(.*)\{[^}]*=>\s*([^}]*)\}(.*)$/.exec(raw);
  if (braceMatch) {
    return `${braceMatch[1]}${braceMatch[2]}${braceMatch[3]}`
      .replace(/\/+/g, '/')
      .replace(/^\/+/, '');
  }
  const arrowIdx = raw.indexOf(' => ');
  if (arrowIdx >= 0) {
    return raw.slice(arrowIdx + 4).trim().replace(/^\/+/, '');
  }
  return raw;
}

function mapDiffStatusChar(code: string): GitGraphFileChangeStatus {
  const ch = code[0]?.toUpperCase() ?? 'M';
  if (ch === 'A' || ch === 'M' || ch === 'D' || ch === 'R' || ch === 'C' || ch === 'U') {
    return ch;
  }
  return 'M';
}

async function collectTopologicalCommits(
  repoPath: string,
  extraTips: readonly string[],
  maxCommits: number,
  refsBySha: ReadonlyMap<string, readonly string[]>,
  sanitizer: HostPathSanitizer,
): Promise<{ commits: GitGraphCommitNode[]; truncatedHistory: boolean }> {
  const tips = ['--all', ...extraTips];
  const limit = maxCommits + 1;

  const baseCombinedLogArgs = [
    '-c',
    'core.quotePath=false',
    'log',
    '--topo-order',
    '--date-order',
    '-n',
    String(limit),
    '--format=%x1e%H%x1f%h%x1f%P%x1f%s%x1f%an%x1f%aI%x1e',
    '--raw',
    '--numstat',
    '-M',
    '-C',
  ];

  let logRes = await runGit(
    repoPath,
    [...baseCombinedLogArgs, '--diff-merges=first-parent', ...tips],
    { allowFailure: true },
  );
  if (logRes.exitCode !== 0) {
    logRes = await runGit(repoPath, [...baseCombinedLogArgs, ...tips], {
      allowFailure: true,
    });
  }
  if (logRes.exitCode !== 0 || !logRes.stdout.trim()) {
    return { commits: [], truncatedHistory: false };
  }

  const commits: GitGraphCommitNode[] = [];
  const seenShas = new Set<string>();
  const chunks = logRes.stdout.split('\x1e');

  for (let i = 1; i < chunks.length; i += 2) {
    const header = chunks[i] ?? '';
    const body = chunks[i + 1] ?? '';
    const fields = header.split('\x1f');
    const sha = (fields[0] ?? '').trim();
    if (!sha || seenShas.has(sha)) {
      continue;
    }
    seenShas.add(sha);

    const shortSha = (fields[1] ?? sha.slice(0, 7)).trim() || sha.slice(0, 7);
    const parents = (fields[2] ?? '')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const subject = sanitizer.sanitizeText((fields[3] ?? '').trim());
    const authorName = sanitizer.sanitizeText((fields[4] ?? '').trim());
    const timestamp = (fields[5] ?? '').trim() || new Date(0).toISOString();

    const statusByPath = new Map<string, GitGraphFileChangeStatus>();
    const statsForCommit = new Map<string, { additions?: number; deletions?: number }>();

    for (const line of body.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith(':')) {
        const tabParts = trimmed.split('\t');
        if (tabParts.length < 2) continue;
        const metaTokens = (tabParts[0] ?? '').trim().split(/\s+/);
        const statusToken = metaTokens.at(-1) ?? 'M';
        const status = mapDiffStatusChar(statusToken);
        const rawPath =
          (status === 'R' || status === 'C') && tabParts.length >= 3
            ? tabParts[2]!
            : tabParts[1]!;
        const cleanPath = sanitizer.sanitizeRelativePath(rawPath);
        if (cleanPath) {
          statusByPath.set(cleanPath, status);
        }
      } else {
        const tabParts = trimmed.split('\t');
        if (tabParts.length < 3) continue;
        const rawPath = normalizeNumstatPath(tabParts.slice(2).join('\t'));
        const cleanPath = sanitizer.sanitizeRelativePath(rawPath);
        if (!cleanPath) continue;
        const additions =
          tabParts[0] === '-' ? undefined : Number.parseInt(tabParts[0] ?? '', 10);
        const deletions =
          tabParts[1] === '-' ? undefined : Number.parseInt(tabParts[1] ?? '', 10);
        statsForCommit.set(cleanPath, {
          ...(additions !== undefined && Number.isFinite(additions) && additions >= 0
            ? { additions }
            : {}),
          ...(deletions !== undefined && Number.isFinite(deletions) && deletions >= 0
            ? { deletions }
            : {}),
        });
      }
    }

    const filesMap = new Map<string, GitGraphFileChange>();
    for (const [cleanPath, status] of statusByPath.entries()) {
      const stats = statsForCommit.get(cleanPath);
      filesMap.set(cleanPath, {
        path: cleanPath,
        status,
        ...(stats?.additions !== undefined ? { additions: stats.additions } : {}),
        ...(stats?.deletions !== undefined ? { deletions: stats.deletions } : {}),
      });
    }
    for (const [cleanPath, stats] of statsForCommit.entries()) {
      if (!filesMap.has(cleanPath)) {
        filesMap.set(cleanPath, {
          path: cleanPath,
          status: 'M',
          ...(stats.additions !== undefined ? { additions: stats.additions } : {}),
          ...(stats.deletions !== undefined ? { deletions: stats.deletions } : {}),
        });
      }
    }

    const files = Array.from(filesMap.values()).slice(0, MAX_FILES_PER_COMMIT);
    const refs = [...(refsBySha.get(sha) ?? [])];

    commits.push({
      sha,
      shortSha,
      parents,
      subject,
      authorName,
      timestamp,
      refs,
      ...(files.length > 0 ? { files } : {}),
    });
  }

  const truncatedHistory = commits.length > maxCommits;
  return {
    commits: truncatedHistory ? commits.slice(0, maxCommits) : commits,
    truncatedHistory,
  };
}

function measureSnapshotDataChars(snapshot: GitGraphSnapshot): number {
  return serializeGitGraphDataBlockContent({
    ...snapshot,
    contentHash: PLACEHOLDER_HASH,
  }).length;
}

/**
 * Deterministically bounds `serializeGitGraphDataBlockContent(snapshot)` to
 * `<= maxDataChars` (`85,000` default) by progressively trimming per-commit file
 * lists on older commits, then older non-anchor commits, setting
 * `truncatedHistory: true` whenever any data is trimmed.
 */
function boundSnapshotPayload(
  initial: GitGraphSnapshot,
  maxDataChars: number,
): GitGraphSnapshot {
  const snapshot: GitGraphSnapshot = {
    ...initial,
    branches: initial.branches.map((b) => ({ ...b })),
    tags: initial.tags.map((t) => ({ ...t })),
    commits: initial.commits.map((c) => ({
      ...c,
      parents: [...c.parents],
      refs: [...c.refs],
      ...(c.files ? { files: c.files.map((f) => ({ ...f })) } : {}),
    })),
    workflows: initial.workflows.map((w) => ({
      ...w,
      spanCommitShas: [...w.spanCommitShas],
      ...(w.dirtyFiles ? { dirtyFiles: w.dirtyFiles.map((f) => ({ ...f })) } : {}),
      ...(w.tasksChecklist
        ? { tasksChecklist: w.tasksChecklist.map((t) => ({ ...t })) }
        : {}),
      ...(w.mergeReadiness
        ? {
            mergeReadiness: {
              ...w.mergeReadiness,
              conflictFiles: [...w.mergeReadiness.conflictFiles],
              overlappingSlugs: [...w.mergeReadiness.overlappingSlugs],
              overlappingFiles: [...w.mergeReadiness.overlappingFiles],
            },
          }
        : {}),
    })),
  };

  if (measureSnapshotDataChars(snapshot) <= maxDataChars) {
    return snapshot;
  }

  const anchorShas = new Set<string>();
  for (const branch of snapshot.branches) {
    if (branch.headSha) anchorShas.add(branch.headSha);
  }
  for (const wf of snapshot.workflows) {
    if (wf.headSha) anchorShas.add(wf.headSha);
    if (wf.baseSha) anchorShas.add(wf.baseSha);
    if (wf.commitSha) anchorShas.add(wf.commitSha);
    if (wf.revertCommitSha) anchorShas.add(wf.revertCommitSha);
    if (wf.isActive) {
      for (const s of wf.spanCommitShas) anchorShas.add(s);
    }
  }

  // Stage 1: Trim per-commit `files` from oldest commits backwards.
  for (let i = snapshot.commits.length - 1; i >= 0; i -= 1) {
    const commit = snapshot.commits[i]!;
    if (commit.files && commit.files.length > 0) {
      delete commit.files;
      snapshot.truncatedHistory = true;
      if (measureSnapshotDataChars(snapshot) <= maxDataChars) {
        return snapshot;
      }
    }
  }

  // Stage 2: Trim verbose `dirtyFiles` and non-active `tasksChecklist` lists.
  for (const wf of snapshot.workflows) {
    if (wf.dirtyFiles && wf.dirtyFiles.length > 20) {
      wf.dirtyFiles = wf.dirtyFiles.slice(0, 20);
      snapshot.truncatedHistory = true;
    }
    if (!wf.isActive && wf.tasksChecklist && wf.tasksChecklist.length > 0) {
      delete wf.tasksChecklist;
      snapshot.truncatedHistory = true;
    }
  }
  if (measureSnapshotDataChars(snapshot) <= maxDataChars) {
    return snapshot;
  }

  // Stage 3: Drop oldest non-anchor commits from `commits`.
  for (let i = snapshot.commits.length - 1; i >= 0; i -= 1) {
    const commit = snapshot.commits[i]!;
    if (!anchorShas.has(commit.sha)) {
      snapshot.commits.splice(i, 1);
      snapshot.truncatedHistory = true;
      if (measureSnapshotDataChars(snapshot) <= maxDataChars) {
        return snapshot;
      }
    }
  }

  // Stage 4: Trim oldest remaining commits (keeping newest/active tips) and long workflow spans.
  for (const wf of snapshot.workflows) {
    if (!wf.isActive && wf.spanCommitShas.length > 1) {
      wf.spanCommitShas = wf.spanCommitShas.slice(0, 1);
      snapshot.truncatedHistory = true;
    }
  }
  while (
    snapshot.commits.length > 1 &&
    measureSnapshotDataChars(snapshot) > maxDataChars
  ) {
    snapshot.commits.pop();
    snapshot.truncatedHistory = true;
  }

  // Stage 5: Extreme fallback — drop `dirtyFiles`, `tasksChecklist`, and oldest archived workflows.
  for (const wf of snapshot.workflows) {
    if (measureSnapshotDataChars(snapshot) <= maxDataChars) break;
    if (wf.dirtyFiles) {
      delete wf.dirtyFiles;
      snapshot.truncatedHistory = true;
    }
    if (wf.tasksChecklist) {
      delete wf.tasksChecklist;
      snapshot.truncatedHistory = true;
    }
  }
  while (
    snapshot.workflows.length > 0 &&
    measureSnapshotDataChars(snapshot) > maxDataChars
  ) {
    const lastInactiveIdx = snapshot.workflows.findLastIndex((w) => !w.isActive);
    if (lastInactiveIdx >= 0) {
      snapshot.workflows.splice(lastInactiveIdx, 1);
      snapshot.truncatedHistory = true;
    } else {
      break;
    }
  }
  while (
    snapshot.commits.length > 0 &&
    measureSnapshotDataChars(snapshot) > maxDataChars
  ) {
    snapshot.commits.pop();
    snapshot.truncatedHistory = true;
  }

  return snapshot;
}

async function resolveTargetCommitSha(
  repoPath: string,
  targetBranch: string,
): Promise<string | null> {
  for (const candidate of [
    `refs/heads/${targetBranch}`,
    `refs/remotes/origin/${targetBranch}`,
    targetBranch,
  ]) {
    const sha = await getRefSha(repoPath, candidate);
    if (sha) {
      return sha;
    }
  }
  return null;
}

/**
 * Collects a `TypeBox`-validated, host-path-free, payload-bounded `GitGraphSnapshot` (`version: 1`)
 * from a bound project's Git repository (`project.repoPath`), active workflow worktrees
 * (`projects/<project>/worktrees/<slug>`), and persisted `WorkflowState` records.
 *
 * 100% read-only: never mutates the repository, index, refs, or any worktree.
 */
export async function collectProjectGitGraphSnapshot(
  options: CollectProjectGitGraphOptions,
): Promise<GitGraphSnapshot> {
  const { store, projectId } = options;
  const project = store.readProjectConfig(projectId);
  const repoPath = path.resolve(project.repoPath);
  const sanitizer = createHostPathSanitizer(repoPath, store.homeDir);
  const syncedAt = (options.nowIso ?? (() => new Date().toISOString()))();
  const maxCommits = Math.max(1, options.maxCommits ?? DEFAULT_MAX_COMMITS);
  const maxDataChars = Math.max(4_096, options.maxDataChars ?? GIT_GRAPH_MAX_DATA_CHARS);

  const tasks: WorkflowState[] = sortWorkflowsLatestFirst(
    store.listValidWorkflows(projectId),
  );
  const resolvedMemberNames = seedMemberNamesFromWorkflows(tasks, options.memberNames);
  const taskByBranch = new Map<string, WorkflowState>();
  for (const task of tasks) {
    const br = task.branch?.trim() || task.codeBranch?.trim();
    if (br && !taskByBranch.has(br)) {
      taskByBranch.set(br, task);
    }
  }

  const isRepo = await isGitRepository(repoPath);
  const repoHasCommits = isRepo ? await hasAnyCommits(repoPath) : false;
  const defaultBranch = isRepo ? await resolveDefaultBranch(repoPath) : 'main';

  if (!isRepo || !repoHasCommits) {
    const workflows: GitGraphWorkflowItem[] = [];
    for (const task of tasks) {
      const isActive = isActiveChangeStage(task.stage);
      const branchName = task.branch?.trim() || task.codeBranch?.trim();
      const targetBranch =
        task.codeTargetBranch?.trim() || task.codeBaseRef?.trim() || defaultBranch;
      const coderLabel = formatRoleOverrideTag('Coder', task.coder, {
        includePermissionAndArgs: false,
      });
      const reviewerLabel = formatRoleOverrideTag('Reviewer', task.reviewer, {
        includePermissionAndArgs: false,
      });
      workflows.push({
        slug: task.slug,
        title: sanitizer.sanitizeText(task.title?.trim() || task.slug),
        stage: task.stage,
        stageLabel: getWorkflowStageLabel(task.stage),
        isActive,
        ...(task.riskTier ? { riskTier: task.riskTier } : {}),
        requester: sanitizer.sanitizeText(
          resolveRequesterDisplayName(task, resolvedMemberNames),
        ),
        updatedAt: task.updatedAt,
        ...(branchName ? { branch: branchName } : {}),
        ...(task.codeBaseRef?.trim() ? { baseRef: task.codeBaseRef.trim() } : {}),
        ...(task.codeBaseSha?.trim() ? { baseSha: task.codeBaseSha.trim() } : {}),
        targetBranch,
        ...(task.codeCommitSha?.trim() ? { commitSha: task.codeCommitSha.trim() } : {}),
        ...(task.revertCodeCommitSha?.trim()
          ? { revertCommitSha: task.revertCodeCommitSha.trim() }
          : {}),
        spanCommitShas: [],
        ...(coderLabel ? { coderLabel } : {}),
        ...(reviewerLabel ? { reviewerLabel } : {}),
        revisionRound: task.revisionRound,
      });
    }

    const emptyBase: GitGraphSnapshot = {
      version: 1,
      project: project.name,
      defaultBranch,
      emptyRepo: true,
      truncatedHistory: false,
      syncedAt,
      contentHash: PLACEHOLDER_HASH,
      branches: [],
      tags: [],
      commits: [],
      workflows,
    };
    const bounded = boundSnapshotPayload(emptyBase, maxDataChars);
    bounded.contentHash = computeGitGraphSnapshotContentHash(bounded);
    return validateGitGraphSnapshot(bounded);
  }

  // 1. Enumerate local branches, `origin/*` remote tracking branches, and tags.
  const refsRes = await runGit(
    repoPath,
    [
      'for-each-ref',
      '--format=%(refname)%09%(objectname)%09%(*objectname)%09%(upstream:short)%09%(HEAD)',
      'refs/heads',
      'refs/remotes/origin',
      'refs/tags',
    ],
    { allowFailure: true },
  );

  interface RawLocalBranch {
    name: string;
    headSha: string;
    upstreamShort: string;
    isCurrentHead: boolean;
  }
  const rawLocalBranches: RawLocalBranch[] = [];
  const remoteBranchMap = new Map<string, string>(); // `origin/<name>` -> sha
  const tags: GitGraphTagInfo[] = [];

  if (refsRes.exitCode === 0 && refsRes.stdout) {
    for (const line of refsRes.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [refname = '', objectSha = '', derefSha = '', upstreamShort = '', headMark = ''] =
        line.split('\t');
      const commitSha = (derefSha || objectSha).trim();
      if (!refname || !commitSha) continue;

      if (refname.startsWith('refs/heads/')) {
        const name = refname.slice('refs/heads/'.length);
        rawLocalBranches.push({
          name,
          headSha: commitSha,
          upstreamShort: upstreamShort.trim(),
          isCurrentHead: headMark.trim() === '*',
        });
      } else if (refname.startsWith('refs/remotes/origin/')) {
        const shortRemote = refname.slice('refs/remotes/'.length); // e.g. `origin/main`
        if (shortRemote === 'origin/HEAD') {
          continue;
        }
        remoteBranchMap.set(shortRemote, commitSha);
      } else if (refname.startsWith('refs/tags/')) {
        const tagName = refname.slice('refs/tags/'.length);
        tags.push({ name: tagName, sha: commitSha });
      }
    }
  }

  const defaultBranchSha =
    rawLocalBranches.find((b) => b.name === defaultBranch)?.headSha ??
    (await resolveTargetCommitSha(repoPath, defaultBranch)) ??
    undefined;

  const computeDivergenceFromDefault = async (
    headSha: string,
    isDefault: boolean,
  ): Promise<{ aheadOfDefault?: number; behindDefault?: number }> => {
    if (isDefault || !defaultBranchSha || !headSha) {
      return {};
    }
    if (headSha === defaultBranchSha) {
      return { aheadOfDefault: 0, behindDefault: 0 };
    }
    const counts = await countAheadBehind(repoPath, defaultBranchSha, headSha);
    if (!counts) {
      return {};
    }
    return {
      aheadOfDefault: counts.ahead,
      behindDefault: counts.behind,
    };
  };

  const branches: GitGraphBranchInfo[] = [];
  for (const local of rawLocalBranches) {
    const matchedTask = taskByBranch.get(local.name);
    const isWorkflowBranch = local.name.startsWith('specovo/') || matchedTask !== undefined;
    const workflowSlug =
      matchedTask?.slug ??
      (local.name.startsWith('specovo/') ? local.name.slice('specovo/'.length) : undefined);

    const inferredUpstream =
      local.upstreamShort ||
      (remoteBranchMap.has(`origin/${local.name}`) ? `origin/${local.name}` : undefined);

    let aheadOfUpstream: number | undefined;
    let behindUpstream: number | undefined;
    if (inferredUpstream) {
      const upstreamRef = inferredUpstream.startsWith('origin/')
        ? `refs/remotes/${inferredUpstream}`
        : inferredUpstream;
      const counts = await countAheadBehind(repoPath, upstreamRef, `refs/heads/${local.name}`);
      if (counts) {
        aheadOfUpstream = counts.ahead;
        behindUpstream = counts.behind;
      }
    }

    const isDefault = local.name === defaultBranch;
    const defaultDivergence = await computeDivergenceFromDefault(local.headSha, isDefault);

    branches.push({
      name: local.name,
      kind: isWorkflowBranch ? 'workflow' : 'local',
      headSha: local.headSha,
      isDefault,
      isCurrentHead: local.isCurrentHead,
      ...(inferredUpstream ? { upstream: inferredUpstream } : {}),
      ...(aheadOfUpstream !== undefined ? { aheadOfUpstream } : {}),
      ...(behindUpstream !== undefined ? { behindUpstream } : {}),
      ...(defaultDivergence.aheadOfDefault !== undefined
        ? { aheadOfDefault: defaultDivergence.aheadOfDefault }
        : {}),
      ...(defaultDivergence.behindDefault !== undefined
        ? { behindDefault: defaultDivergence.behindDefault }
        : {}),
      ...(workflowSlug ? { workflowSlug } : {}),
    });
  }

  for (const [remoteName, headSha] of remoteBranchMap.entries()) {
    const defaultDivergence = await computeDivergenceFromDefault(headSha, false);
    branches.push({
      name: remoteName,
      kind: 'remote',
      headSha,
      isDefault: false,
      isCurrentHead: false,
      ...(defaultDivergence.aheadOfDefault !== undefined
        ? { aheadOfDefault: defaultDivergence.aheadOfDefault }
        : {}),
      ...(defaultDivergence.behindDefault !== undefined
        ? { behindDefault: defaultDivergence.behindDefault }
        : {}),
    });
  }

  const kindOrder: Record<GitGraphBranchInfo['kind'], number> = {
    local: 1,
    remote: 2,
    workflow: 3,
  };
  branches.sort((a, b) => {
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    if (kindOrder[a.kind] !== kindOrder[b.kind]) return kindOrder[a.kind] - kindOrder[b.kind];
    return a.name.localeCompare(b.name);
  });
  tags.sort((a, b) => a.name.localeCompare(b.name));

  // Build ref badges indexed by commit SHA.
  const refsBySha = new Map<string, string[]>();
  const addRefBadge = (sha: string, label: string) => {
    const existing = refsBySha.get(sha);
    if (existing) {
      if (!existing.includes(label)) existing.push(label);
    } else {
      refsBySha.set(sha, [label]);
    }
  };
  for (const br of branches) {
    if (br.headSha) addRefBadge(br.headSha, br.name);
  }
  for (const tag of tags) {
    addRefBadge(tag.sha, `tag: ${tag.name}`);
  }

  // 2. Inspect workflows, active worktrees, tasks.md, merge-readiness, and sibling overlaps.
  const extraLogTips = new Set<string>();
  const activeTouchedFilesBySlug = new Map<string, Set<string>>();

  interface IntermediateWorkflow {
    item: GitGraphWorkflowItem;
    isActive: boolean;
  }
  const intermediates: IntermediateWorkflow[] = [];

  for (const task of tasks) {
    const isActive = isActiveChangeStage(task.stage);
    const branchName = task.branch?.trim() || task.codeBranch?.trim();
    const targetBranch =
      task.codeTargetBranch?.trim() || task.codeBaseRef?.trim() || defaultBranch;

    let headSha: string | undefined;
    let dirtyFiles: GitGraphFileChange[] | undefined;
    let tasksChecklist: GitGraphTaskChecklistItem[] | undefined;
    let spanCommitShas: string[] = [];
    let mergeReadiness: GitGraphMergeReadiness | undefined;

    if (isActive) {
      let worktreePath: string | undefined;
      try {
        const candidateWt = store.paths.worktreeDir(projectId, task.slug);
        if (await isGitRepository(candidateWt)) {
          worktreePath = candidateWt;
        }
      } catch {
        // Invalid slug or missing worktree dir.
      }

      if (worktreePath) {
        const wtHead = await getRefSha(worktreePath, 'HEAD');
        if (wtHead) {
          headSha = wtHead;
          extraLogTips.add(wtHead);
        }
        dirtyFiles = await collectWorktreeDirtyFiles(worktreePath, sanitizer);
        const tasksMd = await readActiveWorktreeTasksMarkdown(worktreePath, task.slug);
        if (tasksMd !== undefined) {
          tasksChecklist = parseTasksMarkdownChecklist(tasksMd, sanitizer.sanitizeText);
        }
      } else if (branchName) {
        const brHead = await getRefSha(repoPath, `refs/heads/${branchName}`);
        if (brHead) {
          headSha = brHead;
          extraLogTips.add(brHead);
        }
      }

      const targetSha = await resolveTargetCommitSha(repoPath, targetBranch);
      const touched = new Set<string>();
      for (const df of dirtyFiles ?? []) {
        touched.add(df.path);
      }

      if (headSha && targetSha) {
        const counts = await countAheadBehind(repoPath, targetSha, headSha);
        const aheadCount = counts?.ahead ?? 0;
        const behindCount = counts?.behind ?? 0;

        let status: GitGraphMergeReadiness['status'] = 'unknown';
        let conflictFiles: string[] = [];

        if (counts) {
          if (aheadCount === 0) {
            status = 'up_to_date';
          } else if (behindCount === 0) {
            status = 'fast_forward';
          } else {
            const probed = await probeReadOnlyMergeConflicts(
              repoPath,
              targetSha,
              headSha,
              sanitizer,
            );
            status = probed.status;
            conflictFiles = probed.conflictFiles;
          }
        }

        mergeReadiness = {
          targetBranch,
          aheadCount,
          behindCount,
          status,
          conflictFiles,
          overlappingSlugs: [],
          overlappingFiles: [],
        };

        // Compute active workflow span & committed touched files from merge-base (or baseSha).
        const mbRes = await runGit(repoPath, ['merge-base', targetSha, headSha], {
          allowFailure: true,
        });
        const mergeBase = mbRes.exitCode === 0 ? mbRes.stdout.trim() : '';
        const spanBase = mergeBase || task.codeBaseSha?.trim() || '';
        if (spanBase && spanBase !== headSha) {
          const spanRes = await runGit(
            repoPath,
            ['rev-list', '--topo-order', '-n', String(MAX_SPAN_COMMITS), `${spanBase}..${headSha}`],
            { allowFailure: true },
          );
          if (spanRes.exitCode === 0) {
            spanCommitShas = spanRes.stdout
              .split(/\r?\n/)
              .map((s) => s.trim())
              .filter(Boolean);
          }
          const diffRes = await runGit(
            repoPath,
            ['-c', 'core.quotePath=false', 'diff', '--name-only', `${spanBase}..${headSha}`],
            { allowFailure: true },
          );
          if (diffRes.exitCode === 0) {
            for (const line of diffRes.stdout.split(/\r?\n/)) {
              const clean = sanitizer.sanitizeRelativePath(line);
              if (clean) touched.add(clean);
            }
          }
        }
      } else {
        mergeReadiness = {
          targetBranch,
          aheadCount: 0,
          behindCount: 0,
          status: 'unknown',
          conflictFiles: [],
          overlappingSlugs: [],
          overlappingFiles: [],
        };
      }

      if (touched.size > 0) {
        activeTouchedFilesBySlug.set(task.slug, touched);
      }
    } else {
      // Terminal workflows (`merged`, `finished`, `reverted`, `abandoned`): compute `[codeBaseSha..tipSha]` span.
      const preservedBranchTip =
        task.stage === 'finished' && branchName
          ? await getRefSha(repoPath, `refs/heads/${branchName}`)
          : null;
      const verifiedCommitSha =
        preservedBranchTip ||
        (task.codeCommitSha?.trim()
          ? await getRefSha(repoPath, task.codeCommitSha.trim())
          : null);
      const verifiedBaseSha = task.codeBaseSha?.trim()
        ? await getRefSha(repoPath, task.codeBaseSha.trim())
        : null;
      const verifiedRevertSha = task.revertCodeCommitSha?.trim()
        ? await getRefSha(repoPath, task.revertCodeCommitSha.trim())
        : null;

      if (verifiedCommitSha) {
        extraLogTips.add(verifiedCommitSha);
        if (task.stage === 'finished') {
          headSha = verifiedCommitSha;
        }
      }
      if (verifiedBaseSha) extraLogTips.add(verifiedBaseSha);
      if (verifiedRevertSha) extraLogTips.add(verifiedRevertSha);

      if (verifiedCommitSha) {
        const secondParentRes = await runGit(
          repoPath,
          ['rev-parse', '--verify', '--quiet', `${verifiedCommitSha}^2`],
          { allowFailure: true },
        );
        if (secondParentRes.exitCode === 0) {
          // Multi-parent `--no-ff` merge commit: `M^1..M` captures strictly `M` and its
          // second-parent feature branch commits, never sweeping parallel workflows landed on `M^1`.
          const mergeSpanRes = await runGit(
            repoPath,
            [
              'rev-list',
              '--topo-order',
              '-n',
              String(MAX_SPAN_COMMITS),
              `${verifiedCommitSha}^1..${verifiedCommitSha}`,
            ],
            { allowFailure: true },
          );
          if (mergeSpanRes.exitCode === 0) {
            spanCommitShas = mergeSpanRes.stdout
              .split(/\r?\n/)
              .map((s) => s.trim())
              .filter(Boolean);
          }
        } else if (verifiedBaseSha && verifiedBaseSha !== verifiedCommitSha) {
          const isAnc = await runGit(
            repoPath,
            ['merge-base', '--is-ancestor', verifiedBaseSha, verifiedCommitSha],
            { allowFailure: true },
          );
          if (isAnc.exitCode === 0) {
            const spanRes = await runGit(
              repoPath,
              [
                'rev-list',
                '--topo-order',
                '-n',
                String(MAX_SPAN_COMMITS),
                `${verifiedBaseSha}..${verifiedCommitSha}`,
              ],
              { allowFailure: true },
            );
            if (spanRes.exitCode === 0) {
              spanCommitShas = spanRes.stdout
                .split(/\r?\n/)
                .map((s) => s.trim())
                .filter(Boolean);
            }
          }
        }
        if (spanCommitShas.length === 0) {
          spanCommitShas = [verifiedCommitSha];
        }
      }
    }

    const coderLabel = formatRoleOverrideTag('Coder', task.coder, {
      includePermissionAndArgs: false,
    });
    const reviewerLabel = formatRoleOverrideTag('Reviewer', task.reviewer, {
      includePermissionAndArgs: false,
    });
    const tasksTotal = tasksChecklist ? tasksChecklist.length : undefined;
    const tasksDone = tasksChecklist
      ? tasksChecklist.filter((t) => t.done).length
      : undefined;

    const item: GitGraphWorkflowItem = {
      slug: task.slug,
      title: sanitizer.sanitizeText(task.title?.trim() || task.slug),
      stage: task.stage,
      stageLabel: getWorkflowStageLabel(task.stage),
      isActive,
      ...(task.riskTier ? { riskTier: task.riskTier } : {}),
      requester: sanitizer.sanitizeText(
        resolveRequesterDisplayName(task, resolvedMemberNames),
      ),
      updatedAt: task.updatedAt,
      ...(branchName ? { branch: branchName } : {}),
      ...(task.codeBaseRef?.trim() ? { baseRef: task.codeBaseRef.trim() } : {}),
      ...(task.codeBaseSha?.trim() ? { baseSha: task.codeBaseSha.trim() } : {}),
      targetBranch,
      ...(headSha ? { headSha } : {}),
      ...(task.codeCommitSha?.trim() ? { commitSha: task.codeCommitSha.trim() } : {}),
      ...(task.revertCodeCommitSha?.trim()
        ? { revertCommitSha: task.revertCodeCommitSha.trim() }
        : {}),
      spanCommitShas,
      ...(dirtyFiles !== undefined
        ? { dirtyFileCount: dirtyFiles.length, dirtyFiles }
        : {}),
      ...(tasksDone !== undefined ? { tasksDone } : {}),
      ...(tasksTotal !== undefined ? { tasksTotal } : {}),
      ...(tasksChecklist !== undefined ? { tasksChecklist } : {}),
      ...(coderLabel ? { coderLabel } : {}),
      ...(reviewerLabel ? { reviewerLabel } : {}),
      revisionRound: task.revisionRound,
      ...(mergeReadiness ? { mergeReadiness } : {}),
    };

    intermediates.push({ item, isActive });
  }

  // 3. Compute sibling active worktree file overlaps.
  for (const entry of intermediates) {
    if (!entry.isActive || !entry.item.mergeReadiness) {
      continue;
    }
    const ownFiles = activeTouchedFilesBySlug.get(entry.item.slug);
    if (!ownFiles || ownFiles.size === 0) {
      continue;
    }
    const overlappingSlugs: string[] = [];
    const overlappingFiles = new Set<string>();

    for (const [otherSlug, otherFiles] of activeTouchedFilesBySlug.entries()) {
      if (otherSlug === entry.item.slug) continue;
      let shared = false;
      for (const file of ownFiles) {
        if (otherFiles.has(file)) {
          shared = true;
          overlappingFiles.add(file);
        }
      }
      if (shared) {
        overlappingSlugs.push(otherSlug);
      }
    }

    entry.item.mergeReadiness.overlappingSlugs = overlappingSlugs.sort();
    entry.item.mergeReadiness.overlappingFiles = Array.from(overlappingFiles).sort();
  }

  // 4. Collect topological DAG commits across all refs + active worktree HEADs.
  const { commits, truncatedHistory } = await collectTopologicalCommits(
    repoPath,
    Array.from(extraLogTips),
    maxCommits,
    refsBySha,
    sanitizer,
  );

  // 5. Tag commits with matching `workflowSlug` (active workflows take precedence, then latest merged/reverted).
  const workflows = intermediates.map((e) => e.item);
  const shaToWorkflowSlug = new Map<string, string>();
  const orderedForTagging = [
    ...workflows.filter((w) => w.isActive),
    ...workflows.filter((w) => !w.isActive),
  ];
  for (const wf of orderedForTagging) {
    for (const sha of wf.spanCommitShas) {
      if (!shaToWorkflowSlug.has(sha)) {
        shaToWorkflowSlug.set(sha, wf.slug);
      }
    }
    if (wf.revertCommitSha && !shaToWorkflowSlug.has(wf.revertCommitSha)) {
      shaToWorkflowSlug.set(wf.revertCommitSha, wf.slug);
    }
  }
  for (const commit of commits) {
    const slug = shaToWorkflowSlug.get(commit.sha);
    if (slug) {
      commit.workflowSlug = slug;
    }
  }

  // 6. Assemble, bound payload deterministically to <= maxDataChars, hash, and TypeBox-validate.
  const rawSnapshot: GitGraphSnapshot = {
    version: 1,
    project: project.name,
    defaultBranch,
    emptyRepo: false,
    truncatedHistory,
    syncedAt,
    contentHash: PLACEHOLDER_HASH,
    branches,
    tags,
    commits,
    workflows,
  };

  const bounded = boundSnapshotPayload(rawSnapshot, maxDataChars);
  bounded.contentHash = computeGitGraphSnapshotContentHash(bounded);
  return validateGitGraphSnapshot(bounded);
}
