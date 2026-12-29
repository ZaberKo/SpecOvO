import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  buildBranchMatrix,
  computeGraphLayout,
  computeMacroKpiSummary,
  groupWorkflowsForBoard,
} from '../../../src/feishu/addons/git-graph/layout.js';
import { DEMO_GIT_GRAPH_SNAPSHOT } from '../../../src/feishu/addons/git-graph/mock-fixtures.js';
import {
  extractSnapshotFromBlockText,
  GIT_GRAPH_DATA_MARKER,
  isSafeExternalUrl,
  parseGitGraphSnapshot,
  type GitGraphSnapshot,
} from '../../../src/feishu/addons/git-graph/types.js';
import {
  BUILTIN_HTML5_ADDON_COMPONENT_TYPE_ID,
  buildSelfContainedGitGraphAddonRecord,
  buildSelfContainedGitGraphHtml,
  escapeJsonForHtmlScript,
  MAX_HTML5_BLOCK_BYTES,
} from '../../../src/feishu/docs/git-graph-html.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const addonSrcDir = path.join(repoRoot, 'src', 'feishu', 'addons', 'git-graph');
const addonDistDir = path.join(repoRoot, 'dist', 'addons', 'feishu-git-graph');

function resolveChromiumBinary(): string | undefined {
  for (const envVar of ['CHROMIUM_BIN', 'PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH']) {
    const candidate = process.env[envVar]?.trim();
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }

  const playwrightCacheRoot =
    process.env.PLAYWRIGHT_BROWSERS_PATH?.trim() ||
    path.join(os.homedir(), '.cache', 'ms-playwright');
  if (fs.existsSync(playwrightCacheRoot)) {
    try {
      const chromiumDirs = fs
        .readdirSync(playwrightCacheRoot)
        .filter((name) => /^chromium-\d+$/.test(name))
        .sort((a, b) => {
          const revA = Number.parseInt(a.slice('chromium-'.length), 10);
          const revB = Number.parseInt(b.slice('chromium-'.length), 10);
          return revB - revA;
        });
      for (const dir of chromiumDirs) {
        for (const rel of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
          const candidate = path.join(playwrightCacheRoot, dir, rel);
          if (fs.existsSync(candidate)) {
            return candidate;
          }
        }
      }
    } catch {
      // Fall through to PATH lookup
    }
  }

  const pathDirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const bin of ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable']) {
    for (const dir of pathDirs) {
      const candidate = path.join(dir, bin);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

const CHROMIUM_BIN = resolveChromiumBinary();
const FORBIDDEN_SINK_RE = /\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/;
const FORBIDDEN_SVELTE_HTML_RE = /\{@html\b/;

function walkFilesRecursive(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFilesRecursive(abs));
    } else if (entry.isFile()) {
      results.push(abs);
    }
  }
  return results;
}

describe('Git Graph Add-on wire contract & URL security', () => {
  it('parses valid SPECOVO_GIT_GRAPH_DATA_V1 payloads and rejects malformed input', () => {
    const rawBlock = `${GIT_GRAPH_DATA_MARKER}\n${JSON.stringify(DEMO_GIT_GRAPH_SNAPSHOT)}`;
    const parsed = extractSnapshotFromBlockText(rawBlock);
    expect(parsed).not.toBeNull();
    expect(parsed?.project).toBe('specovo-core');
    expect(parsed?.branches.length).toBe(DEMO_GIT_GRAPH_SNAPSHOT.branches.length);
    expect(parsed?.workflows.length).toBe(DEMO_GIT_GRAPH_SNAPSHOT.workflows.length);

    expect(extractSnapshotFromBlockText('PLAIN_TEXT\n{}')).toBeNull();
    expect(extractSnapshotFromBlockText(`${GIT_GRAPH_DATA_MARKER}\n{invalid json`)).toBeNull();
    expect(parseGitGraphSnapshot({ version: 2, project: 'x' })).toBeNull();
    expect(parseGitGraphSnapshot(null)).toBeNull();
  });

  it('strictly allowlists https/http URLs and rejects javascript:/data:/file: schemes', () => {
    expect(isSafeExternalUrl('https://feishu.cn/docx/doxcn123')).toBe(true);
    expect(isSafeExternalUrl('http://127.0.0.1:8080/preview')).toBe(true);
    expect(isSafeExternalUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeExternalUrl('JAVASCRIPT:window.__XSS=1')).toBe(false);
    expect(isSafeExternalUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
    expect(isSafeExternalUrl('vbscript:msgbox(1)')).toBe(false);
    expect(isSafeExternalUrl('file:///etc/passwd')).toBe(false);
    expect(isSafeExternalUrl('/relative/path')).toBe(false);
    expect(isSafeExternalUrl('https://feishu.cn/\u0000bad')).toBe(false);
    expect(isSafeExternalUrl(undefined)).toBe(false);
  });
});

describe('Self-contained single-file <html5-block> HTML builder', () => {
  it('escapes HTML/script breakout characters in embedded JSON', () => {
    const raw = JSON.stringify({
      subject: '</script><img src=x onerror=alert(1)>&\u2028\u2029',
    });
    const escaped = escapeJsonForHtmlScript(raw);
    expect(escaped).not.toContain('</script>');
    expect(escaped).not.toContain('<');
    expect(escaped).not.toContain('>');
    expect(escaped).not.toContain('&');
    expect(escaped).not.toContain('\u2028');
    expect(escaped).not.toContain('\u2029');
    expect(escaped).toContain('\\u003c/script\\u003e');
    expect(JSON.parse(escaped)).toEqual({
      subject: '</script><img src=x onerror=alert(1)>&\u2028\u2029',
    });
  });

  it('emits valid <= 480 KB single-file HTML5 document with exact SHA-256 script-src CSP, host-compatible style-src, and #specovo-git-graph-css fallback', () => {
    expect(BUILTIN_HTML5_ADDON_COMPONENT_TYPE_ID).toBe('blk_6358a421bca0001c190a9805');
    expect(MAX_HTML5_BLOCK_BYTES).toBe(480_000);

    const html = buildSelfContainedGitGraphHtml(DEMO_GIT_GRAPH_SNAPSHOT);
    const bytes = Buffer.byteLength(html, 'utf8');
    expect(bytes).toBeLessThanOrEqual(MAX_HTML5_BLOCK_BYTES);

    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('<html lang="en" data-embed-mode="html5-block">');
    expect(html).toContain('<meta name="description" content="SpecOvO Project Board and Macro Workflow Git Graph">');
    expect(html).toContain('<meta name="use-iframe" content="true">');
    expect(html).toContain('<meta name="html-box-height-mode" content="viewport">');

    const cspMatch = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/);
    expect(cspMatch).not.toBeNull();
    const csp = cspMatch![1]!;
    expect(csp).toMatch(
      /^default-src 'none'; script-src 'sha256-[A-Za-z0-9+/=]+'; style-src 'unsafe-inline'; img-src data:; font-src 'none'; connect-src 'none'; base-uri 'none'; form-action 'none'$/,
    );
    const scriptSrcDirective = csp
      .split(';')
      .map((s) => s.trim())
      .find((s) => s.startsWith('script-src '));
    expect(scriptSrcDirective).toMatch(/^script-src 'sha256-[A-Za-z0-9+/=]+'$/);
    expect(scriptSrcDirective).not.toContain("'unsafe-inline'");
    expect(csp).not.toContain("'unsafe-eval'");

    expect(html).toContain('<style id="specovo-git-graph-styles">');
    expect(html).toContain('<script id="specovo-git-graph-data" type="application/json">');
    expect(html).toContain('<script id="specovo-git-graph-css" type="application/json">');

    const recordJson = buildSelfContainedGitGraphAddonRecord(DEMO_GIT_GRAPH_SNAPSHOT);
    const parsedRecord = JSON.parse(recordJson) as { html?: string };
    expect(parsedRecord.html).toBe(html);
  });
});

describe('Macro DAG layout, Board grouping & Branch Matrix', () => {
  it('reserves Lane 0 for trunk, collapses active intermediate AI commits into 1 macro branch node, and enforces semantic lane colors', () => {
    const layout = computeGraphLayout(DEMO_GIT_GRAPH_SNAPSHOT, {
      filterMode: 'all',
      searchQuery: '',
      expandedCapsules: new Set(),
    });

    expect(layout.laneCount).toBeGreaterThanOrEqual(2);
    const trunkRows = layout.rows.filter((r) => r.isTrunk);
    expect(trunkRows.length).toBeGreaterThanOrEqual(3);
    for (const row of trunkRows) {
      expect(row.lane).toBe(0);
    }

    const activeWorktreeRows = layout.rows.filter((r) => r.kind === 'worktree');
    expect(activeWorktreeRows.map((r) => r.workflow?.slug).sort()).toEqual([
      'feat-search',
      'fix-nav-header',
      'perf-cache',
    ]);
    for (const wt of activeWorktreeRows) {
      expect(wt.lane).toBeGreaterThanOrEqual(1);
    }
    expect(new Set(activeWorktreeRows.map((r) => r.lane)).size).toBe(3);

    // Intermediate AI micro-commits of active workflows are collapsed inside their macro branch node by default
    expect(
      layout.rows.some((r) => r.id === 'commit:a0b1c2d3e4f5061728394a5b6c7d8e9f0a1b2c07'),
    ).toBe(false);
    expect(
      layout.rows.some((r) => r.id === 'commit:b1c2d3e4f5061728394a5b6c7d8e9f0a1b2c3d08'),
    ).toBe(false);

    // Semantic lane coloring: rose (5) is strictly reserved for conflict/blocked worktrees
    const featRow = activeWorktreeRows.find((r) => r.workflow?.slug === 'feat-search');
    const fixRow = activeWorktreeRows.find((r) => r.workflow?.slug === 'fix-nav-header');
    const perfRow = activeWorktreeRows.find((r) => r.workflow?.slug === 'perf-cache');
    expect(fixRow?.colorIndex).toBe(5);
    expect(featRow?.colorIndex).not.toBe(5);
    expect(perfRow?.colorIndex).not.toBe(5);
    const devRow = layout.rows.find((r) => r.branches.some((b) => b.name === 'dev'));
    expect(devRow?.colorIndex).toBe(6);

    const featLineage = layout.lineageByRowId.get('worktree:feat-search');
    expect(featLineage?.has('worktree:feat-search')).toBe(true);
    expect(featLineage?.size).toBeGreaterThanOrEqual(2);
  });

  it('collapses merged/reverted workflow spans into macro capsules and expands ALL constituent commits in-place (including 1-commit capsules)', () => {
    const collapsed = computeGraphLayout(DEMO_GIT_GRAPH_SNAPSHOT, {
      filterMode: 'all',
      searchQuery: '',
      expandedCapsules: new Set(),
    });
    const initAuthCollapsed = collapsed.rows.find((r) => r.id === 'capsule:init-auth');
    expect(initAuthCollapsed).toBeDefined();
    expect(initAuthCollapsed?.isExpanded).toBe(false);
    expect(initAuthCollapsed?.constituentCommits?.length).toBe(4);
    expect(collapsed.rows.some((r) => r.capsuleParentSlug === 'init-auth')).toBe(false);

    const expanded = computeGraphLayout(DEMO_GIT_GRAPH_SNAPSHOT, {
      filterMode: 'all',
      searchQuery: '',
      expandedCapsules: new Set(['init-auth']),
    });
    const initAuthExpanded = expanded.rows.find((r) => r.id === 'capsule:init-auth');
    expect(initAuthExpanded?.isExpanded).toBe(true);
    const members = expanded.rows.filter((r) => r.capsuleParentSlug === 'init-auth');
    expect(members.length).toBe(4);
    expect(members[0]?.commit?.shortSha).toBe('c8e0f1a');
    expect(members[3]?.capsuleMemberLast).toBe(true);
    expect(expanded.rows.length).toBe(collapsed.rows.length + 4);

    // Even a 1-commit merged workflow capsule can be expanded to inspect its commit subject
    const singleCommitSnapshot: GitGraphSnapshot = {
      ...DEMO_GIT_GRAPH_SNAPSHOT,
      workflows: [
        {
          slug: 'one-commit-wf',
          title: 'Single Commit Merged Workflow',
          stage: 'merged',
          stageLabel: 'Merged',
          isActive: false,
          requester: 'Zaber Wu',
          updatedAt: new Date().toISOString(),
          targetBranch: 'main',
          commitSha: 'c9f1a2b3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f801',
          spanCommitShas: ['c9f1a2b3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f801'],
        },
      ],
    };
    const singleExpanded = computeGraphLayout(singleCommitSnapshot, {
      filterMode: 'all',
      searchQuery: '',
      expandedCapsules: new Set(['one-commit-wf']),
    });
    const singleCapsule = singleExpanded.rows.find((r) => r.id === 'capsule:one-commit-wf');
    expect(singleCapsule?.isExpanded).toBe(true);
    expect(singleCapsule?.branches.some((b) => b.name === 'main')).toBe(true);
    const singleMembers = singleExpanded.rows.filter((r) => r.capsuleParentSlug === 'one-commit-wf');
    expect(singleMembers.length).toBe(1);
    expect(singleMembers[0]?.commit?.shortSha).toBe('c9f1a2b');
    expect(singleMembers[0]?.branches).toEqual([]);
  });

  it('groups Board workflows into Needs Decision, Active, and History (including abandoned) and computes deduplicated KPIs', () => {
    const groups = groupWorkflowsForBoard(DEMO_GIT_GRAPH_SNAPSHOT, '');
    expect(groups.needsDecision.map((w) => w.slug)).toEqual(['fix-nav-header']);
    expect(groups.active.map((w) => w.slug).sort()).toEqual(['feat-search', 'perf-cache']);
    expect(groups.history.map((w) => w.slug).sort()).toEqual([
      'init-auth',
      'legacy-sidebar',
      'old-sidebar-draft',
    ]);

    const kpi = computeMacroKpiSummary(DEMO_GIT_GRAPH_SNAPSHOT);
    expect(kpi.needsAction).toBe(1);
    expect(kpi.hasUrgentNeedsAction).toBe(true);
    expect(kpi.active).toBe(2);
    expect(kpi.merged).toBe(1);
    // origin/main & origin/dev fold into main & dev -> 5 unique branches
    expect(kpi.branches).toBe(5);
  });

  it('renders virtual dashed tip row for active worktree with zero commits ahead of baseSha', () => {
    const snapshot: GitGraphSnapshot = {
      ...DEMO_GIT_GRAPH_SNAPSHOT,
      workflows: [
        ...DEMO_GIT_GRAPH_SNAPSHOT.workflows,
        {
          slug: 'fresh-worktree',
          title: 'Fresh Dirty Worktree',
          stage: 'intake',
          stageLabel: 'Grill',
          isActive: true,
          requester: 'Dev',
          updatedAt: new Date().toISOString(),
          branch: 'specovo/fresh-worktree',
          baseRef: 'main',
          baseSha: 'c9f1a2b3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f801',
          targetBranch: 'main',
          headSha: 'c9f1a2b3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f801',
          spanCommitShas: [],
          dirtyFileCount: 1,
        },
      ],
    };

    const layout = computeGraphLayout(snapshot, {
      filterMode: 'all',
      searchQuery: '',
      expandedCapsules: new Set(),
    });
    const virtualRow = layout.rows.find((r) => r.id === 'worktree:fresh-worktree');
    expect(virtualRow).toBeDefined();
    expect(virtualRow?.isVirtualTip).toBe(true);
    expect(virtualRow?.lane).toBeGreaterThanOrEqual(1);
    const dashedEdge = layout.edges.find((e) => e.fromRowId === 'worktree:fresh-worktree');
    expect(dashedEdge?.kind).toBe('dashed');
  });

  it('filters graph rows and builds deduplicated branch comparison matrix', () => {
    const searchByConflict = computeGraphLayout(DEMO_GIT_GRAPH_SNAPSHOT, {
      filterMode: 'all',
      searchQuery: 'src/styles/tokens.css',
      expandedCapsules: new Set(),
    });
    expect(searchByConflict.rows.some((r) => r.workflow?.slug === 'fix-nav-header')).toBe(true);

    const matrix = buildBranchMatrix(DEMO_GIT_GRAPH_SNAPSHOT, '');
    expect(matrix.length).toBe(5);
    expect(matrix[0]?.kind).toBe('workflow');
    const fixRow = matrix.find((r) => r.workflow?.slug === 'fix-nav-header');
    expect(fixRow?.mergeStatus).toBe('conflict');
    expect(fixRow?.conflictFiles).toContain('src/ui/header.ts');
    expect(fixRow?.overlappingSlugs).toContain('perf-cache');

    const mainMatrix = matrix.find((r) => r.name === 'main');
    expect(mainMatrix?.remoteSync).toEqual({
      remoteName: 'origin/main',
      ahead: 0,
      behind: 0,
      synced: true,
    });

    const devMatrix = matrix.find((r) => r.name === 'dev');
    expect(devMatrix?.targetBranch).toBe('main');
    expect(devMatrix?.aheadCount).toBe(2);
    expect(devMatrix?.behindCount).toBe(1);
    expect(devMatrix?.mergeStatus).toBe('diverged');
    expect(devMatrix?.remoteSync).toEqual({
      remoteName: 'origin/dev',
      ahead: 1,
      behind: 0,
      synced: false,
    });

    // Tracking mirrors origin/main & origin/dev are folded into local branches
    expect(matrix.some((r) => r.name === 'origin/main')).toBe(false);
    expect(matrix.some((r) => r.name === 'origin/dev')).toBe(false);

    // Remote-only branch with NO local counterpart is preserved as its own row
    const withRemoteOnly: GitGraphSnapshot = {
      ...DEMO_GIT_GRAPH_SNAPSHOT,
      branches: [
        ...DEMO_GIT_GRAPH_SNAPSHOT.branches,
        {
          name: 'origin/release-2.0',
          kind: 'remote',
          headSha: 'f1e2d3c4b5a69788796a5b4c3d2e1f0a9b8c7d10',
          isDefault: false,
          isCurrentHead: false,
          aheadOfDefault: 0,
          behindDefault: 2,
        },
      ],
    };
    const matrixWithRemoteOnly = buildBranchMatrix(withRemoteOnly, '');
    expect(matrixWithRemoteOnly.some((r) => r.name === 'origin/release-2.0')).toBe(true);
    expect(computeMacroKpiSummary(withRemoteOnly).branches).toBe(6);
  });
});

describe('Git Graph Add-on static security & bundle invariants', () => {
  it('contains zero {@html} or innerHTML/outerHTML/insertAdjacentHTML/document.write across all source files and emits clean self-contained Vite artifacts', () => {
    const srcFiles = walkFilesRecursive(addonSrcDir).filter((f) =>
      /\.(ts|svelte|html|js)$/.test(f),
    );
    srcFiles.push(path.join(repoRoot, 'src', 'feishu', 'docs', 'git-graph-html.ts'));
    expect(srcFiles.length).toBeGreaterThan(5);
    for (const absFile of srcFiles) {
      const rel = path.relative(repoRoot, absFile);
      const text = fs.readFileSync(absFile, 'utf8');
      expect(FORBIDDEN_SINK_RE.test(text), `Forbidden DOM sink in ${rel}`).toBe(false);
      expect(FORBIDDEN_SVELTE_HTML_RE.test(text), `Forbidden {@html} directive in ${rel}`).toBe(
        false,
      );
    }

    expect(fs.existsSync(path.join(addonDistDir, 'app.js'))).toBe(true);
    expect(fs.existsSync(path.join(addonDistDir, 'styles.css'))).toBe(true);
    expect(fs.existsSync(path.join(addonDistDir, 'index.html'))).toBe(true);
    expect(fs.existsSync(path.join(addonDistDir, 'app.json'))).toBe(true);
    expect(fs.existsSync(path.join(addonDistDir, 'block.json'))).toBe(true);

    const bundleJs = fs.readFileSync(path.join(addonDistDir, 'app.js'), 'utf8');
    const bundleCss = fs.readFileSync(path.join(addonDistDir, 'styles.css'), 'utf8');
    expect(/<\/script/i.test(bundleJs)).toBe(false);
    expect(/<\/style/i.test(bundleCss)).toBe(false);
    expect(/\bimport\s+["']\.\//.test(bundleJs)).toBe(false);

    const distHtml = fs.readFileSync(path.join(addonDistDir, 'index.html'), 'utf8');
    expect(distHtml).toContain(
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'none'; object-src 'none'; base-uri 'none'",
    );
    expect(distHtml).toContain('<meta name="color-scheme" content="light dark"');

    // Verify `finished` (`--no-merge`, preserved branch) stage grouping, KPI exclusion from `Merged`, and non-capsule topology
    const withFinishedSnapshot = parseGitGraphSnapshot({
      ...DEMO_GIT_GRAPH_SNAPSHOT,
      workflows: [
        ...DEMO_GIT_GRAPH_SNAPSHOT.workflows,
        {
          slug: 'parked-branch-feat',
          title: 'Parked Branch Feature',
          stage: 'finished',
          stageLabel: 'Finished',
          isActive: false,
          requester: 'Zaber',
          updatedAt: '2026-12-29T09:00:00.000Z',
          branch: 'specovo/parked-branch-feat',
          baseRef: 'main',
          targetBranch: 'main',
          spanCommitShas: [],
          revisionRound: 1,
        },
      ],
    });
    expect(withFinishedSnapshot).not.toBeNull();
    const groupsWithFinished = groupWorkflowsForBoard(withFinishedSnapshot!, '');
    expect(groupsWithFinished.history.some((w) => w.slug === 'parked-branch-feat')).toBe(true);
    expect(groupsWithFinished.active.some((w) => w.slug === 'parked-branch-feat')).toBe(false);
    const kpiBase = computeMacroKpiSummary(DEMO_GIT_GRAPH_SNAPSHOT);
    const kpiWithFinished = computeMacroKpiSummary(withFinishedSnapshot!);
    expect(kpiWithFinished.merged).toBe(kpiBase.merged);
    expect(kpiWithFinished.active).toBe(kpiBase.active);
  });
});

interface CdpClient {
  send: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  close: () => Promise<void>;
  consoleErrors: string[];
  pageErrors: string[];
  cspViolations: string[];
}

async function startFixtureServer(
  routes: Record<string, { contentType: string; body: string }>,
  staticDir?: string,
): Promise<{ server: http.Server; baseUrl: string }> {
  const mimeTypes: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
  };
  const resolvedDir = staticDir ? path.resolve(staticDir) : undefined;
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const route = routes[reqUrl.pathname];
    if (route) {
      res.writeHead(200, {
        'Content-Type': route.contentType,
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(route.body);
      return;
    }

    if (resolvedDir) {
      const rel = reqUrl.pathname === '/' ? 'index.html' : reqUrl.pathname.replace(/^\/+/, '');
      const safeName = path.basename(rel);
      const filePath = path.join(resolvedDir, safeName);
      if (filePath.startsWith(resolvedDir + path.sep) && fs.existsSync(filePath)) {
        const ext = path.extname(filePath);
        res.writeHead(200, {
          'Content-Type': mimeTypes[ext] ?? 'application/octet-stream',
          'X-Content-Type-Options': 'nosniff',
        });
        fs.createReadStream(filePath).pipe(res);
        return;
      }
    }

    res.writeHead(404);
    res.end('Not Found');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind 127.0.0.1 ephemeral server');
  }
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function launchHeadlessChromium(): Promise<{ proc: ChildProcess; cdp: CdpClient }> {
  const proc = spawn(
    CHROMIUM_BIN!,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--remote-debugging-port=0',
      '--window-size=1440,900',
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  const wsUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Chromium DevTools startup timeout')), 15_000);
    let stderrBuf = '';
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
      const match = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match?.[1]) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chromium exited prematurely with code ${code}: ${stderrBuf}`));
    });
  });

  const portMatch = wsUrl.match(/127\.0\.0\.1:(\d+)/);
  const targetsRes = await fetch(`http://127.0.0.1:${portMatch![1]}/json/list`);
  const targets = (await targetsRes.json()) as Array<{ type: string; webSocketDebuggerUrl: string }>;
  const pageTarget = targets.find((t) => t.type === 'page') ?? targets[0]!;

  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', (err) => reject(err), { once: true });
  });

  let nextId = 1;
  const pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const cspViolations: string[] = [];

  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(String(event.data)) as {
      id?: number;
      result?: Record<string, unknown>;
      error?: { message?: string };
      method?: string;
      params?: Record<string, unknown>;
    };
    if (typeof msg.id === 'number') {
      const waiter = pending.get(msg.id);
      if (waiter) {
        pending.delete(msg.id);
        if (msg.error) waiter.reject(new Error(msg.error.message ?? 'CDP error'));
        else waiter.resolve(msg.result ?? {});
      }
      return;
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
      const serialized = JSON.stringify(msg.params);
      consoleErrors.push(serialized);
      if (/Content Security Policy/i.test(serialized)) {
        cspViolations.push(serialized);
      }
    } else if (msg.method === 'Runtime.exceptionThrown') {
      pageErrors.push(JSON.stringify(msg.params));
    } else if (msg.method === 'Log.entryAdded') {
      const entry = msg.params?.entry as { level?: string; text?: string; source?: string } | undefined;
      if (entry?.level === 'error') {
        const text = entry.text ?? JSON.stringify(entry);
        consoleErrors.push(text);
        if (entry.source === 'security' || /Content Security Policy/i.test(text)) {
          cspViolations.push(text);
        }
      }
    }
  });

  const send = (method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params: params ?? {} }));
    });

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Log.enable');

  return {
    proc,
    cdp: {
      send,
      consoleErrors,
      pageErrors,
      cspViolations,
      close: async () => {
        ws.close();
        proc.kill('SIGTERM');
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 2000);
          proc.once('exit', () => {
            clearTimeout(t);
            resolve();
          });
        });
      },
    },
  };
}

describe.skipIf(!CHROMIUM_BIN || !fs.existsSync(CHROMIUM_BIN))(
  'All-in-One HTML5 Project Board live Chromium iframe, CSP, XSS & responsive verification',
  () => {
    it('renders single-file <html5-block> inside real iframe at 820x760 (Light) and 1440x900 (Dark) with 0 CSP/XSS/overflow errors', async () => {
      const maliciousTitle = '</script><img src=x onerror=alert(1)>';
      const richSnapshot: GitGraphSnapshot = {
        ...DEMO_GIT_GRAPH_SNAPSHOT,
        commits: DEMO_GIT_GRAPH_SNAPSHOT.commits.map((c, idx) =>
          idx === 0 ? { ...c, subject: `${c.subject} ${maliciousTitle}` } : c,
        ),
      };

      const noDecisionSnapshot: GitGraphSnapshot = {
        ...DEMO_GIT_GRAPH_SNAPSHOT,
        contentHash: 'no-decision-hash-001',
        workflows: DEMO_GIT_GRAPH_SNAPSHOT.workflows.filter(
          (w) => w.stage !== 'outcome_review' && w.stage !== 'plan_review' && w.stage !== 'blocked',
        ),
      };

      const hostileSnapshot: GitGraphSnapshot = {
        version: 1,
        project: `board-${maliciousTitle}`,
        defaultBranch: 'main',
        emptyRepo: false,
        truncatedHistory: false,
        syncedAt: new Date().toISOString(),
        contentHash: 'hostile-html5-001',
        branches: [
          {
            name: 'main',
            kind: 'local',
            headSha: '1111111111111111111111111111111111111111',
            isDefault: true,
            isCurrentHead: true,
          },
        ],
        tags: [],
        commits: [
          {
            sha: '1111111111111111111111111111111111111111',
            shortSha: '1111111',
            parents: [],
            subject: maliciousTitle,
            authorName: maliciousTitle,
            timestamp: new Date().toISOString(),
            refs: ['main'],
          },
        ],
        workflows: [
          {
            slug: 'xss-wf',
            title: maliciousTitle,
            stage: 'plan_review',
            stageLabel: 'Plan Review',
            isActive: true,
            requester: maliciousTitle,
            updatedAt: new Date().toISOString(),
            branch: 'specovo/xss-wf',
            baseRef: 'main',
            baseSha: '1111111111111111111111111111111111111111',
            targetBranch: 'main',
            headSha: '1111111111111111111111111111111111111111',
            spanCommitShas: [],
            mergeReadiness: {
              targetBranch: 'main',
              aheadCount: 0,
              behindCount: 0,
              status: 'conflict',
              conflictFiles: [maliciousTitle],
              overlappingSlugs: [],
              overlappingFiles: [],
            },
          },
        ],
      };

      const evoclassSnapshot: GitGraphSnapshot = {
        version: 1,
        project: 'evoclass_viewer',
        defaultBranch: 'main',
        emptyRepo: false,
        truncatedHistory: false,
        syncedAt: new Date().toISOString(),
        contentHash: 'evoclass-ux-overhaul-001',
        branches: [
          {
            name: 'main',
            kind: 'local',
            headSha: 'b311bc3000000000000000000000000000000001',
            isDefault: true,
            isCurrentHead: false,
            upstream: 'origin/main',
            aheadOfUpstream: 0,
            behindUpstream: 0,
          },
          {
            name: 'origin/main',
            kind: 'remote',
            headSha: 'b311bc3000000000000000000000000000000001',
            isDefault: false,
            isCurrentHead: false,
            aheadOfDefault: 0,
            behindDefault: 0,
          },
          {
            name: 'dev',
            kind: 'local',
            headSha: 'e630c0a000000000000000000000000000000003',
            isDefault: false,
            isCurrentHead: true,
            aheadOfDefault: 2,
            behindDefault: 0,
          },
          {
            name: 'specovo/slide-fulltext-search',
            kind: 'workflow',
            headSha: 'e630c0a000000000000000000000000000000003',
            isDefault: false,
            isCurrentHead: false,
            aheadOfDefault: 2,
            behindDefault: 0,
            workflowSlug: 'slide-fulltext-search',
          },
        ],
        tags: [],
        commits: [
          {
            sha: 'e630c0a000000000000000000000000000000003',
            shortSha: 'e630c0a',
            parents: ['29fc6fc000000000000000000000000000000002'],
            subject: 'sync(spec-baseline-init): establish evoclass_viewer Spec-as-Source baseline',
            authorName: 'Zaber',
            timestamp: new Date(Date.now() - 86_400_000).toISOString(),
            refs: ['HEAD -> dev', 'specovo/slide-fulltext-search'],
            workflowSlug: 'spec-baseline-init',
            files: [
              { path: 'spec/OVERVIEW.md', status: 'A', additions: 88, deletions: 0 },
              { path: 'spec/CONSTITUTION.md', status: 'A', additions: 64, deletions: 0 },
            ],
          },
          {
            sha: '29fc6fc000000000000000000000000000000002',
            shortSha: '29fc6fc',
            parents: ['b311bc3000000000000000000000000000000001'],
            subject: 'plan(spec-baseline-init): draft baseline spec package',
            authorName: 'Zaber',
            timestamp: new Date(Date.now() - 86_400_000 - 300_000).toISOString(),
            refs: [],
            workflowSlug: 'spec-baseline-init',
            files: [
              { path: 'spec/changes/spec-baseline-init/proposal.md', status: 'A', additions: 42, deletions: 0 },
            ],
          },
          {
            sha: 'b311bc3000000000000000000000000000000001',
            shortSha: 'b311bc3',
            parents: ['791ceef000000000000000000000000000000000'],
            subject: 'Document the GitHub Pages URL for the hosted viewer.',
            authorName: 'Zaber',
            timestamp: new Date(Date.now() - 30 * 86_400_000).toISOString(),
            refs: ['main', 'origin/main'],
          },
          {
            sha: '791ceef000000000000000000000000000000000',
            shortSha: '791ceef',
            parents: ['000335d000000000000000000000000000000000'],
            subject: 'Initial setup of the project structure and configuration files.',
            authorName: 'Zaber',
            timestamp: new Date(Date.now() - 31 * 86_400_000).toISOString(),
            refs: [],
          },
          {
            sha: '000335d000000000000000000000000000000000',
            shortSha: '000335d',
            parents: [],
            subject: 'init',
            authorName: 'Zaber',
            timestamp: new Date(Date.now() - 32 * 86_400_000).toISOString(),
            refs: [],
          },
        ],
        workflows: [
          {
            slug: 'slide-fulltext-search',
            title: 'slide-fulltext-search',
            stage: 'intake',
            stageLabel: 'Grill',
            isActive: true,
            requester: 'Zaber',
            updatedAt: new Date(Date.now() - 86_400_000).toISOString(),
            branch: 'specovo/slide-fulltext-search',
            baseRef: 'dev',
            baseSha: 'e630c0a000000000000000000000000000000003',
            targetBranch: 'dev',
            headSha: 'e630c0a000000000000000000000000000000003',
            spanCommitShas: [],
            mergeReadiness: {
              targetBranch: 'dev',
              aheadCount: 0,
              behindCount: 0,
              status: 'up_to_date',
              conflictFiles: [],
              overlappingSlugs: [],
              overlappingFiles: [],
            },
          },
          {
            slug: 'spec-baseline-init',
            title: '建立 evoclass_viewer 的 Spec-as-Source 基线',
            stage: 'merged',
            stageLabel: 'Merged',
            isActive: false,
            requester: 'Zaber',
            updatedAt: new Date(Date.now() - 86_400_000).toISOString(),
            branch: 'specovo/spec-baseline-init',
            baseRef: 'dev',
            baseSha: 'b311bc3000000000000000000000000000000001',
            targetBranch: 'dev',
            commitSha: 'e630c0a000000000000000000000000000000003',
            spanCommitShas: [
              'e630c0a000000000000000000000000000000003',
              '29fc6fc000000000000000000000000000000002',
            ],
          },
        ],
      };

      const richHtml = buildSelfContainedGitGraphHtml(richSnapshot);
      const evoclassHtml = buildSelfContainedGitGraphHtml(evoclassSnapshot);
      const hostileHtml = buildSelfContainedGitGraphHtml(hostileSnapshot);
      const strippedHeadStylesHtml = richHtml
        .replace(/<style id="specovo-git-graph-styles">[\s\S]*?<\/style>/, '')
        .replace(
          '</head>',
          '<style data-feishu-host-scrollbar="1">::-webkit-scrollbar{width:6px;height:6px;border-radius:3px;}</style></head>',
        );
      expect(strippedHeadStylesHtml).not.toContain('id="specovo-git-graph-styles"');
      expect(strippedHeadStylesHtml).toContain('id="specovo-git-graph-css"');
      expect(Buffer.byteLength(richHtml, 'utf8')).toBeLessThanOrEqual(MAX_HTML5_BLOCK_BYTES);
      expect(Buffer.byteLength(evoclassHtml, 'utf8')).toBeLessThanOrEqual(MAX_HTML5_BLOCK_BYTES);
      expect(Buffer.byteLength(hostileHtml, 'utf8')).toBeLessThanOrEqual(MAX_HTML5_BLOCK_BYTES);

      const makeIframeHostPage = (
        srcPath: string,
        width: number,
        height: number,
        allowFullscreen = false,
      ): string =>
        `<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,"><style>html,body{margin:0;padding:0;overflow:hidden;}iframe{display:block;border:0;width:${width}px;height:${height}px;}</style></head><body><iframe id="board-frame" src="${srcPath}" allow="${allowFullscreen ? 'fullscreen' : "fullscreen 'none'"}"></iframe></body></html>`;

      const { server, baseUrl } = await startFixtureServer(
        {
          '/board-rich.html': { contentType: 'text/html; charset=utf-8', body: richHtml },
          '/board-evoclass.html': { contentType: 'text/html; charset=utf-8', body: evoclassHtml },
          '/board-stripped-head.html': {
            contentType: 'text/html; charset=utf-8',
            body: strippedHeadStylesHtml,
          },
          '/board-hostile.html': { contentType: 'text/html; charset=utf-8', body: hostileHtml },
          '/host-820.html': {
            contentType: 'text/html; charset=utf-8',
            body: makeIframeHostPage('/board-rich.html?lang=en', 820, 760, false),
          },
          '/host-1440.html': {
            contentType: 'text/html; charset=utf-8',
            body: makeIframeHostPage('/board-rich.html?lang=en', 1440, 900, true),
          },
          '/host-evoclass-760.html': {
            contentType: 'text/html; charset=utf-8',
            body: makeIframeHostPage('/board-evoclass.html?lang=en', 760, 760, false),
          },
          '/host-evoclass-820.html': {
            contentType: 'text/html; charset=utf-8',
            body: makeIframeHostPage('/board-evoclass.html?lang=en', 820, 760, false),
          },
          '/host-evoclass-zh-820.html': {
            contentType: 'text/html; charset=utf-8',
            body: makeIframeHostPage('/board-evoclass.html', 820, 760, false),
          },
          '/host-stripped-820.html': {
            contentType: 'text/html; charset=utf-8',
            body: makeIframeHostPage('/board-stripped-head.html?lang=en', 820, 760, true),
          },
          '/host-hostile.html': {
            contentType: 'text/html; charset=utf-8',
            body: makeIframeHostPage('/board-hostile.html?lang=en', 820, 760, false),
          },
        },
        addonDistDir,
      );

      const { cdp } = await launchHeadlessChromium();

      const evalJson = async <T>(expression: string): Promise<T> => {
        const res = await cdp.send('Runtime.evaluate', {
          expression,
          awaitPromise: true,
          returnByValue: true,
        });
        const exception = res.exceptionDetails as { text?: string } | undefined;
        if (exception) {
          throw new Error(`Page evaluation failed: ${exception.text ?? JSON.stringify(exception)}`);
        }
        const val = res.result as { value?: T } | undefined;
        return val?.value as T;
      };

      const waitForIframeReady = async (): Promise<number> =>
        evalJson<number>(`new Promise((resolve, reject) => {
          const start = Date.now();
          const tick = () => {
            const frame = document.getElementById('board-frame');
            const win = frame?.contentWindow;
            const doc = frame?.contentDocument;
            if (win?.__SPECOVO_GIT_GRAPH_HOST__ && doc?.querySelectorAll('.dag-row').length > 0) {
              resolve(Date.now() - start);
            } else if (Date.now() - start > 3000) {
              reject(new Error('Timed out waiting for <html5-block> iframe boot'));
            } else {
              setTimeout(tick, 25);
            }
          };
          tick();
        })`);

      try {
        // 1. 820x760 Light Theme inside real <iframe>
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width: 820,
          height: 760,
          deviceScaleFactor: 1,
          mobile: false,
        });
        await cdp.send('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-color-scheme', value: 'light' }],
        });
        await cdp.send('Page.navigate', { url: `${baseUrl}/host-820.html` });
        const bootMs = await waitForIframeReady();
        expect(bootMs).toBeLessThan(2000);

        const topo820 = await evalJson<{
          mode: string;
          scrollWidth: number;
          clientWidth: number;
          clippedControls: number;
          hasMiniProgress: boolean;
          hasDirtyPillInTopology: boolean;
          hasFullscreenBtnInSandboxedIframe: boolean;
          fullscreenEnabledInSandboxedIframe: boolean;
          inlineDocLinkCount: number;
          capsuleBefore: number;
          capsuleAfter: number;
          capsuleExpandedAttr: string | null;
        }>(`(async () => {
          const frame = document.getElementById('board-frame');
          const win = frame.contentWindow;
          const doc = frame.contentDocument;
          win.__CSP_VIOLATIONS = [];
          doc.addEventListener('securitypolicyviolation', (e) => {
            win.__CSP_VIOLATIONS.push(e.violatedDirective + ':' + e.blockedURI);
          });

          const controls = Array.from(doc.querySelectorAll('.topbar button, .topbar input'));
          const clippedControls = controls.filter((el) => {
            const r = el.getBoundingClientRect();
            return r.right > doc.documentElement.clientWidth + 1;
          }).length;

          const inlineDocLinkCount = doc.querySelectorAll('a.inline-doc-btn').length;

          const hasDirtyPillInTopology = Array.from(doc.querySelectorAll('.dag-row .pill')).some(
            (p) => /\\bdirty\\b/i.test(p.textContent || ''),
          );
          const hasFullscreenBtnInSandboxedIframe = Boolean(
            doc.querySelector('button[data-action="toggle-fullscreen"]'),
          );

          const capsuleBefore = doc.querySelectorAll('.dag-row').length;
          const toggle = doc.querySelector('button[data-capsule-slug="init-auth"]');
          toggle.click();
          await new Promise((r) => setTimeout(r, 16));
          const capsuleAfter = doc.querySelectorAll('.dag-row').length;
          const refreshedToggle = doc.querySelector('button[data-capsule-slug="init-auth"]');

          return {
            mode: win.__SPECOVO_GIT_GRAPH_HOST__.getState().mode,
            scrollWidth: doc.documentElement.scrollWidth,
            clientWidth: doc.documentElement.clientWidth,
            clippedControls,
            hasMiniProgress: doc.querySelectorAll('.mini-progress').length > 0,
            hasDirtyPillInTopology,
            hasFullscreenBtnInSandboxedIframe,
            fullscreenEnabledInSandboxedIframe: Boolean(doc.fullscreenEnabled),
            inlineDocLinkCount,
            capsuleBefore,
            capsuleAfter,
            capsuleExpandedAttr: refreshedToggle?.getAttribute('aria-expanded') ?? null,
          };
        })()`);

        expect(topo820.mode).toBe('html5-block');
        expect(topo820.scrollWidth).toBeLessThanOrEqual(topo820.clientWidth);
        expect(topo820.clippedControls).toBe(0);
        expect(topo820.hasMiniProgress).toBe(false);
        expect(topo820.hasDirtyPillInTopology).toBe(false);
        expect(topo820.fullscreenEnabledInSandboxedIframe).toBe(false);
        expect(topo820.hasFullscreenBtnInSandboxedIframe).toBe(false);
        expect(topo820.inlineDocLinkCount).toBe(0);
        // Expanding 4-commit capsule emits ALL 4 constituent commits
        expect(topo820.capsuleAfter).toBe(topo820.capsuleBefore + 4);
        expect(topo820.capsuleExpandedAttr).toBe('true');

        // 1b. Feishu Cloud Docs native floating [ Fullscreen ] hover overlay hit-test:
        //     Inject a simulated 106x36px overlay at fixed top:6px right:6px z-index:9999 and
        //     verify EVERY topbar interactive control ([中/EN], [Theme], KPI pills, View tabs,
        //     Search input) is 100% uncovered via document.elementFromPoint(cx, cy) and clickable!
        const overlayHitTest = await evalJson<{
          blockedControls: string[];
          localeBtnTop: number;
          themeBtnTop: number;
          localeSwitchedToZh: boolean;
          localeSwitchedBackToEn: boolean;
        }>(`(async () => {
          const frame = document.getElementById('board-frame');
          const doc = frame.contentDocument;

          const overlay = doc.createElement('div');
          overlay.id = 'feishu-fullscreen-overlay';
          overlay.textContent = 'Fullscreen';
          overlay.style.cssText =
            'position:fixed;top:6px;right:6px;width:106px;height:36px;z-index:9999;pointer-events:auto;background:#fff;border:1px solid #d1d5db;border-radius:8px;display:flex;align-items:center;justify-content:center;';
          doc.body.appendChild(overlay);

          const controls = Array.from(doc.querySelectorAll('.topbar button, .topbar input'));
          const blockedControls = [];
          for (const ctrl of controls) {
            const rect = ctrl.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0) continue;
            const cy = rect.top + rect.height / 2;
            const inset = Math.min(8, Math.max(2, rect.width / 4));
            const samplePoints = [
              [rect.left + rect.width / 2, cy],
              [rect.left + inset, cy],
              [rect.right - inset, cy],
            ];
            for (const [px, py] of samplePoints) {
              const hit = doc.elementFromPoint(px, py);
              if (!hit || (hit !== ctrl && !ctrl.contains(hit))) {
                blockedControls.push(
                  (ctrl.getAttribute('data-action') ||
                    ctrl.getAttribute('data-kpi') ||
                    ctrl.getAttribute('data-view-tab') ||
                    ctrl.id ||
                    ctrl.tagName) +
                    ' hit=' +
                    (hit ? hit.id || hit.className : 'null'),
                );
                break;
              }
            }
          }

          const localeBtn = doc.querySelector('button[data-action="toggle-locale"]');
          const themeBtn = doc.querySelector('button[data-action="toggle-theme"]');
          const localeBtnTop = localeBtn.getBoundingClientRect().top;
          const themeBtnTop = themeBtn.getBoundingClientRect().top;

          localeBtn.click();
          await new Promise((r) => setTimeout(r, 16));
          const localeSwitchedToZh = doc.documentElement.lang === 'zh-CN';
          localeBtn.click();
          await new Promise((r) => setTimeout(r, 16));
          const localeSwitchedBackToEn = doc.documentElement.lang === 'en';

          overlay.remove();
          return {
            blockedControls,
            localeBtnTop,
            themeBtnTop,
            localeSwitchedToZh,
            localeSwitchedBackToEn,
          };
        })()`);

        expect(overlayHitTest.blockedControls).toEqual([]);
        expect(overlayHitTest.localeBtnTop).toBeGreaterThanOrEqual(44);
        expect(overlayHitTest.themeBtnTop).toBeGreaterThanOrEqual(44);
        expect(overlayHitTest.localeSwitchedToZh).toBe(true);
        expect(overlayHitTest.localeSwitchedBackToEn).toBe(true);

        // 2. Test modeless <dialog> 1-click row-to-row switching, 2nd-click toggle close, and Esc focus restore
        const focusRestore = await evalJson<{
          isModelessOpen: boolean;
          switchedTitle: string;
          toggledClosedOnSecondClick: boolean;
          closedByEsc: boolean;
          tag: string | null;
          className: string;
          rowId: string | null;
        }>(`(async () => {
          const frame = document.getElementById('board-frame');
          const win = frame.contentWindow;
          const doc = frame.contentDocument;
          const rowA = doc.querySelector('.dag-row[data-row-id="worktree:fix-nav-header"]');
          const rowB = doc.querySelector('.dag-row[data-row-id="worktree:feat-search"]');
          rowA.click();
          await new Promise((r) => setTimeout(r, 16));
          const dialog = doc.querySelector('dialog.detail-drawer');
          const isModelessOpen = Boolean(dialog.open && !dialog.matches(':modal'));

          // 1-click switch directly to rowB while drawer is open
          rowB.click();
          await new Promise((r) => setTimeout(r, 16));
          const switchedTitle = doc.getElementById('drawer-title')?.textContent ?? '';

          // 2nd click on already-selected rowB toggles drawer closed
          rowB.click();
          await new Promise((r) => setTimeout(r, 16));
          const toggledClosedOnSecondClick = !dialog.open;

          // Re-open rowA, push live update, then close with Escape key and verify focus restore
          rowA.click();
          await new Promise((r) => setTimeout(r, 40));
          win.__SPECOVO_GIT_GRAPH_HOST__.pushSnapshot({
            ...${JSON.stringify(richSnapshot)},
            contentHash: 'live-refresh-820-001',
          });
          await new Promise((r) => setTimeout(r, 40));
          if (!dialog.open) throw new Error('Expected dialog to stay open after live push');
          doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          const closedByEsc = !dialog.open;
          await new Promise((r) => setTimeout(r, 60));
          const active = doc.activeElement;
          return {
            isModelessOpen,
            switchedTitle,
            toggledClosedOnSecondClick,
            closedByEsc,
            tag: active?.tagName ?? null,
            className: active?.className ?? '',
            rowId: active?.getAttribute?.('data-row-id') ?? null,
          };
        })()`);
        expect(focusRestore.isModelessOpen).toBe(true);
        expect(focusRestore.switchedTitle).toContain('Instant Keyboard Search');
        expect(focusRestore.toggledClosedOnSecondClick).toBe(true);
        expect(focusRestore.closedByEsc).toBe(true);
        expect(focusRestore.tag).toBe('DIV');
        expect(focusRestore.className).toContain('dag-row');
        expect(focusRestore.rowId).toBe('worktree:fix-nav-header');

        // 3. Switch to Board tab at 820x760: verify Needs Decision shown when > 0, abandoned in History, zero overflow
        const board820 = await evalJson<{
          scrollWidth: number;
          clientWidth: number;
          hasNeedsDecision: boolean;
          hasAbandonedMutedRow: boolean;
          boardDrawerOpened: boolean;
          needsDecisionOmittedWhenZero: boolean;
        }>(`(async () => {
          const frame = document.getElementById('board-frame');
          const win = frame.contentWindow;
          const doc = frame.contentDocument;
          doc.querySelector('button[data-view-tab="board"]').click();
          await new Promise((r) => setTimeout(r, 16));

          const scrollWidth = doc.documentElement.scrollWidth;
          const clientWidth = doc.documentElement.clientWidth;
          const hasNeedsDecision = Boolean(doc.querySelector('[data-board-section="needs-decision"]'));
          const abandonedRow = doc.querySelector('[data-board-section="history"] [data-board-workflow-slug="old-sidebar-draft"]');
          const hasAbandonedMutedRow = Boolean(abandonedRow?.classList.contains('is-abandoned'));

          // Clicking a Board card opens the exact same <dialog> drawer
          doc.querySelector('[data-board-workflow-slug="fix-nav-header"]').click();
          await new Promise((r) => setTimeout(r, 16));
          const dialog = doc.querySelector('dialog.detail-drawer');
          const boardDrawerOpened = Boolean(dialog?.open);
          dialog.close();
          await new Promise((r) => setTimeout(r, 16));

          // Push snapshot with 0 decision items -> Needs Decision section MUST be completely omitted
          win.__SPECOVO_GIT_GRAPH_HOST__.pushSnapshot(${JSON.stringify(noDecisionSnapshot)});
          await new Promise((r) => setTimeout(r, 16));
          const needsDecisionOmittedWhenZero = !doc.querySelector('[data-board-section="needs-decision"]');

          return {
            scrollWidth,
            clientWidth,
            hasNeedsDecision,
            hasAbandonedMutedRow,
            boardDrawerOpened,
            needsDecisionOmittedWhenZero,
          };
        })()`);

        expect(board820.scrollWidth).toBeLessThanOrEqual(board820.clientWidth);
        expect(board820.hasNeedsDecision).toBe(true);
        expect(board820.hasAbandonedMutedRow).toBe(true);
        expect(board820.boardDrawerOpened).toBe(true);
        expect(board820.needsDecisionOmittedWhenZero).toBe(true);

        // 4. Switch to Branches tab at 820x760: verify zero overflow on BOTH document and .table-wrapper, 4 cols, 5 deduped rows
        const branches820 = await evalJson<{
          scrollWidth: number;
          clientWidth: number;
          tableScrollWidth: number;
          tableClientWidth: number;
          colCount: number;
          rowCount: number;
          hasInspectCol: boolean;
          cspViolations: string[];
        }>(`(async () => {
          const frame = document.getElementById('board-frame');
          const win = frame.contentWindow;
          const doc = frame.contentDocument;
          doc.querySelector('button[data-view-tab="branches"]').click();
          await new Promise((r) => setTimeout(r, 16));
          const wrapper = doc.querySelector('.table-wrapper');
          const headers = Array.from(doc.querySelectorAll('.matrix-table thead th')).map((th) => th.textContent?.trim() ?? '');
          return {
            scrollWidth: doc.documentElement.scrollWidth,
            clientWidth: doc.documentElement.clientWidth,
            tableScrollWidth: wrapper ? wrapper.scrollWidth : 0,
            tableClientWidth: wrapper ? wrapper.clientWidth : 0,
            colCount: headers.length,
            rowCount: doc.querySelectorAll('.matrix-table tbody tr').length,
            hasInspectCol: headers.some((h) => /inspect/i.test(h)),
            cspViolations: win.__CSP_VIOLATIONS || [],
          };
        })()`);
        expect(branches820.scrollWidth).toBeLessThanOrEqual(branches820.clientWidth);
        expect(branches820.tableScrollWidth).toBeLessThanOrEqual(branches820.tableClientWidth);
        expect(branches820.colCount).toBe(4);
        expect(branches820.rowCount).toBe(5);
        expect(branches820.hasInspectCol).toBe(false);
        expect(branches820.cspViolations).toEqual([]);

        // 4b. evoclass_viewer exact topology at 760x760 and 820x760:
        //     - zero redundant sub-filter toolbar in Topology
        //     - unstarted Grill workflow hides base SHA & "+0 / -0 Up to Date", shows "No commits yet"
        //     - merged capsule renders real "dev" branch head chip + "→ dev" target
        //     - expanding 2-commit capsule renders BOTH constituent commits with subject left >= rowLeft + 34
        //     - Branches table at 760px AND 820px has zero overflow, 3 deduped rows, zero "dev → dev"
        for (const width of [760, 820] as const) {
          await cdp.send('Emulation.setDeviceMetricsOverride', {
            width,
            height: 760,
            deviceScaleFactor: 1,
            mobile: false,
          });
          await cdp.send('Emulation.setEmulatedMedia', {
            features: [{ name: 'prefers-color-scheme', value: 'light' }],
          });
          await cdp.send('Page.navigate', { url: `${baseUrl}/host-evoclass-${width}.html` });
          await waitForIframeReady();

          const evoCheck = await evalJson<{
            hasSubToolbar: boolean;
            hasRedundantBranchesKpi: boolean;
            hasZeroNeedsActionKpi: boolean;
            primaryRowSingleLine: boolean;
            grillHasBaseSha: boolean;
            grillHasUpToDate: boolean;
            grillHasNoCommitsYet: boolean;
            grillDrawerHasMergeAction: boolean;
            grillDrawerHasWaitingNote: boolean;
            bottomSplitZeroOverlap: boolean;
            capsuleHasDevChip: boolean;
            capsuleHasTargetArrow: boolean;
            memberCount: number;
            memberSubjects: string[];
            minSubjectIndentPx: number;
            branchesTabCount: string;
            tableRowCount: number;
            tableScrollWidth: number;
            tableClientWidth: number;
            hasDevToDev: boolean;
            hasDuplicateOriginMain: boolean;
            kpiActiveJumpsToBoard: boolean;
          }>(`(async () => {
            const frame = document.getElementById('board-frame');
            const doc = frame.contentDocument;

            const hasSubToolbar = Boolean(doc.querySelector('.dag-panel-header, .filter-pills'));
            const hasRedundantBranchesKpi = Boolean(doc.querySelector('button[data-kpi="branches"]'));
            const hasZeroNeedsActionKpi = Boolean(doc.querySelector('button[data-kpi="needs-action"]'));
            const brandRect = doc.querySelector('.topbar-brand').getBoundingClientRect();
            const clusterRect = doc.querySelector('.topbar-right-cluster').getBoundingClientRect();
            const primaryRowSingleLine = Math.abs(brandRect.top - clusterRect.top) < 12;

            const grillRow = doc.querySelector('.dag-row[data-row-id="worktree:slide-fulltext-search"]');
            const grillText = grillRow?.textContent ?? '';
            const grillHasBaseSha = Boolean(grillRow?.querySelector('.dag-sha'));
            const grillHasUpToDate = /up to date|\\+0 \\/ -0/i.test(grillText);
            const grillHasNoCommitsYet = /no commits yet/i.test(grillText);

            // Click Grill row to verify bottom split sheet (< 960px) & hidden merge action
            grillRow.click();
            await new Promise((r) => setTimeout(r, 16));
            const dialog = doc.querySelector('dialog.detail-drawer');
            const mainEl = doc.querySelector('main.main-content');
            const dialogRect = dialog.getBoundingClientRect();
            const mainRect = mainEl.getBoundingClientRect();
            const bottomSplitZeroOverlap =
              dialog.open &&
              dialogRect.top >= mainRect.bottom - 2 &&
              dialogRect.width >= mainRect.width - 2;
            const grillDrawerHasMergeAction = Boolean(
              dialog.querySelector('[data-action="copy-merge-instruction"]'),
            );
            const grillDrawerHasWaitingNote = (dialog.textContent ?? '').includes(
              'Branched from dev · Waiting for implementation commits',
            );
            dialog.close();
            await new Promise((r) => setTimeout(r, 16));

            const capsuleRow = doc.querySelector('.dag-row[data-row-id="capsule:spec-baseline-init"]');
            const capsuleHasDevChip = Boolean(capsuleRow?.querySelector('[data-branch-chip="dev"]'));
            const capsuleHasTargetArrow = (capsuleRow?.querySelector('.capsule-target')?.textContent ?? '').trim() === '→ dev';

            // Expand 2-commit capsule and measure BOTH child rows + subject left indentation
            doc.querySelector('button[data-capsule-slug="spec-baseline-init"]').click();
            await new Promise((r) => setTimeout(r, 16));
            const memberRows = Array.from(doc.querySelectorAll('.dag-row.is-capsule-member'));
            const memberSubjects = memberRows.map((r) => r.querySelector('.dag-subject')?.textContent?.trim() ?? '');
            const indents = memberRows.map((r) => {
              const rowRect = r.getBoundingClientRect();
              const subjRect = r.querySelector('.dag-subject').getBoundingClientRect();
              return subjRect.left - rowRect.left;
            });
            const minSubjectIndentPx = indents.length > 0 ? Math.min(...indents) : 0;

            // Check KPI shortcut -> Workflows (board)
            doc.querySelector('button[data-kpi="active"]').click();
            await new Promise((r) => setTimeout(r, 16));
            const kpiActiveJumpsToBoard = doc.querySelector('button[data-view-tab="board"]')?.getAttribute('aria-selected') === 'true';

            // Check Branches table at this exact width
            const branchesTabBtn = doc.querySelector('button[data-view-tab="branches"]');
            const branchesTabCount = branchesTabBtn?.querySelector('.tab-count')?.textContent?.trim() ?? '';
            branchesTabBtn.click();
            await new Promise((r) => setTimeout(r, 16));
            const wrapper = doc.querySelector('.table-wrapper');
            const tableText = wrapper?.textContent ?? '';
            const tableRowCount = doc.querySelectorAll('.matrix-table tbody tr').length;

            return {
              hasSubToolbar,
              hasRedundantBranchesKpi,
              hasZeroNeedsActionKpi,
              primaryRowSingleLine,
              grillHasBaseSha,
              grillHasUpToDate,
              grillHasNoCommitsYet,
              grillDrawerHasMergeAction,
              grillDrawerHasWaitingNote,
              bottomSplitZeroOverlap,
              capsuleHasDevChip,
              capsuleHasTargetArrow,
              memberCount: memberRows.length,
              memberSubjects,
              minSubjectIndentPx,
              branchesTabCount,
              tableRowCount,
              tableScrollWidth: wrapper ? wrapper.scrollWidth : 0,
              tableClientWidth: wrapper ? wrapper.clientWidth : 0,
              hasDevToDev: tableText.includes('dev → dev'),
              hasDuplicateOriginMain: Array.from(doc.querySelectorAll('.matrix-table tbody th')).some(
                (th) => (th.textContent ?? '').includes('origin/main'),
              ),
              kpiActiveJumpsToBoard,
            };
          })()`);

          expect(evoCheck.hasSubToolbar).toBe(false);
          expect(evoCheck.hasRedundantBranchesKpi).toBe(false);
          expect(evoCheck.hasZeroNeedsActionKpi).toBe(false);
          expect(evoCheck.primaryRowSingleLine).toBe(true);
          expect(evoCheck.grillHasBaseSha).toBe(false);
          expect(evoCheck.grillHasUpToDate).toBe(false);
          expect(evoCheck.grillHasNoCommitsYet).toBe(true);
          expect(evoCheck.grillDrawerHasMergeAction).toBe(false);
          expect(evoCheck.grillDrawerHasWaitingNote).toBe(true);
          expect(evoCheck.bottomSplitZeroOverlap).toBe(true);
          expect(evoCheck.capsuleHasDevChip).toBe(true);
          expect(evoCheck.capsuleHasTargetArrow).toBe(true);
          expect(evoCheck.memberCount).toBe(2);
          expect(evoCheck.memberSubjects[0]).toContain('sync(spec-baseline-init)');
          expect(evoCheck.memberSubjects[1]).toContain('plan(spec-baseline-init)');
          expect(evoCheck.minSubjectIndentPx).toBeGreaterThanOrEqual(34);
          expect(evoCheck.branchesTabCount).toBe('3');
          expect(evoCheck.tableRowCount).toBe(3);
          expect(evoCheck.tableScrollWidth).toBeLessThanOrEqual(evoCheck.tableClientWidth);
          expect(evoCheck.hasDevToDev).toBe(false);
          expect(evoCheck.hasDuplicateOriginMain).toBe(false);
          expect(evoCheck.kpiActiveJumpsToBoard).toBe(true);
        }

        // 4c. Auto-detect Chinese (zh-CN) locale when navigator.language starts with zh
        const scriptHandle = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
          source: `Object.defineProperty(Navigator.prototype, 'language', { get: () => 'zh-CN', configurable: true });`,
        });
        await cdp.send('Page.navigate', { url: `${baseUrl}/host-evoclass-zh-820.html` });
        await waitForIframeReady();
        const zhAutoCheck = await evalJson<{
          docLang: string;
          tabTopologyText: string;
          tabWorkflowsText: string;
          tabBranchesText: string;
          grillText: string;
          capsuleText: string;
          drawerStageText: string;
          localeBtnText: string;
        }>(`(async () => {
          const doc = document.getElementById('board-frame').contentDocument;
          const grillRow = doc.querySelector('.dag-row[data-row-id="worktree:slide-fulltext-search"]');
          grillRow.click();
          await new Promise((r) => setTimeout(r, 16));
          const dialog = doc.querySelector('dialog.detail-drawer');
          return {
            docLang: doc.documentElement.lang,
            tabTopologyText: doc.querySelector('button[data-view-tab="topology"]')?.textContent?.trim() ?? '',
            tabWorkflowsText: doc.querySelector('button[data-view-tab="board"]')?.textContent?.trim() ?? '',
            tabBranchesText: doc.querySelector('button[data-view-tab="branches"]')?.textContent?.trim() ?? '',
            grillText: grillRow?.textContent ?? '',
            capsuleText: doc.querySelector('.dag-row[data-row-id="capsule:spec-baseline-init"]')?.textContent ?? '',
            drawerStageText: dialog?.textContent ?? '',
            localeBtnText: doc.querySelector('.topbar-utilities button')?.textContent?.trim() ?? '',
          };
        })()`);
        if (typeof scriptHandle.identifier === 'string') {
          await cdp.send('Page.removeScriptToEvaluateOnNewDocument', {
            identifier: scriptHandle.identifier,
          });
        }
        expect(zhAutoCheck.docLang).toBe('zh-CN');
        expect(zhAutoCheck.tabTopologyText).toContain('拓扑图');
        expect(zhAutoCheck.tabWorkflowsText).toContain('工作流');
        expect(zhAutoCheck.tabBranchesText).toContain('分支');
        expect(zhAutoCheck.grillText).toContain('需求对齐');
        expect(zhAutoCheck.grillText).toContain('暂无代码提交');
        expect(zhAutoCheck.capsuleText).toContain('已合入');
        expect(zhAutoCheck.drawerStageText).toContain('基于 dev 切出 · 当前尚无代码提交');
        expect(zhAutoCheck.localeBtnText).toContain('中');

        // 5. 1440x900 Dark Theme inside real <iframe> + open conflict drawer
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width: 1440,
          height: 900,
          deviceScaleFactor: 1,
          mobile: false,
        });
        await cdp.send('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-color-scheme', value: 'dark' }],
        });
        await cdp.send('Page.navigate', { url: `${baseUrl}/host-1440.html` });
        await waitForIframeReady();

        const dark1440 = await evalJson<{
          theme: string | undefined;
          scrollWidth: number;
          clientWidth: number;
          fullscreenEnabledInAllowedIframe: boolean;
          hasFullscreenBtnInAllowedIframe: boolean;
          drawerOpen: boolean;
          drawerText: string;
          dirtyDrawerText: string;
        }>(`(async () => {
          const frame = document.getElementById('board-frame');
          const doc = frame.contentDocument;
          const dirtyRow = doc.querySelector('.dag-row[data-row-id="worktree:feat-search"]');
          dirtyRow.click();
          await new Promise((r) => setTimeout(r, 16));
          const dialog = doc.querySelector('dialog.detail-drawer');
          const dirtyDrawerText = dialog?.textContent ?? '';
          dialog.close();
          await new Promise((r) => setTimeout(r, 16));

          const row = doc.querySelector('.dag-row[data-row-id="worktree:fix-nav-header"]');
          row.click();
          await new Promise((r) => setTimeout(r, 16));
          return {
            theme: doc.documentElement.dataset.theme,
            scrollWidth: doc.documentElement.scrollWidth,
            clientWidth: doc.documentElement.clientWidth,
            fullscreenEnabledInAllowedIframe: Boolean(doc.fullscreenEnabled),
            hasFullscreenBtnInAllowedIframe: Boolean(
              doc.querySelector('button[data-action="toggle-fullscreen"]'),
            ),
            drawerOpen: Boolean(dialog?.open),
            drawerText: dialog?.textContent ?? '',
            dirtyDrawerText,
          };
        })()`);

        expect(dark1440.theme).toBe('dark');
        expect(dark1440.scrollWidth).toBeLessThanOrEqual(dark1440.clientWidth);
        expect(dark1440.fullscreenEnabledInAllowedIframe).toBe(true);
        // Inner fullscreen button is unconditionally hidden in html5-block mode (Feishu outer toolbar provides fullscreen)
        expect(dark1440.hasFullscreenBtnInAllowedIframe).toBe(false);
        expect(dark1440.drawerOpen).toBe(true);
        expect(dark1440.drawerText).toContain('src/ui/header.ts');
        expect(dark1440.drawerText).toContain('perf-cache');
        expect(dark1440.drawerText).toContain('@SpecOvO merge fix-nav-header into main');
        expect(dark1440.dirtyDrawerText).toContain('2 dirty');
        expect(dark1440.dirtyDrawerText).toContain('Uncommitted Working Tree Changes');

        // 5b. Simulated Feishu host stripping <head><style> and injecting host wrapper <style>:
        //     ensureStylesApplied MUST self-heal from #specovo-git-graph-css with 0 CSP/console errors
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width: 820,
          height: 760,
          deviceScaleFactor: 1,
          mobile: false,
        });
        await cdp.send('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-color-scheme', value: 'light' }],
        });
        await cdp.send('Page.navigate', { url: `${baseUrl}/host-stripped-820.html` });
        await waitForIframeReady();

        const selfHealCheck = await evalJson<{
          appDisplay: string;
          hasFallbackStyleTag: boolean;
          adoptedCount: number;
          srHiddenAllOnePx: boolean;
          srCount: number;
          allIconsHaveExplicitDims: boolean;
          hasFullscreenBtn: boolean;
          scrollWidth: number;
          clientWidth: number;
          titleFontFamily: string;
          dagRowCount: number;
          cspViolations: string[];
        }>(`(() => {
          const frame = document.getElementById('board-frame');
          const win = frame.contentWindow;
          const doc = frame.contentDocument;
          const appRoot = doc.getElementById('app');
          const srNodes = Array.from(doc.querySelectorAll('.visually-hidden, .sr-only'));
          const srHiddenAllOnePx = srNodes.length > 0 && srNodes.every((node) => {
            const cs = win.getComputedStyle(node);
            return cs.width === '1px' && cs.height === '1px' && cs.overflow === 'hidden';
          });
          const icons = Array.from(doc.querySelectorAll('svg.icon'));
          const allIconsHaveExplicitDims = icons.length > 0 && icons.every((svg) => {
            const w = Number(svg.getAttribute('width'));
            const h = Number(svg.getAttribute('height'));
            return Number.isFinite(w) && w > 0 && w <= 32 && Number.isFinite(h) && h > 0 && h <= 32;
          });
          const titleEl = doc.querySelector('.project-title');
          return {
            appDisplay: win.getComputedStyle(appRoot).display,
            hasFallbackStyleTag: Boolean(doc.querySelector('style[data-specovo-fallback-styles="1"]')),
            adoptedCount: (doc.adoptedStyleSheets || []).length,
            srHiddenAllOnePx,
            srCount: srNodes.length,
            allIconsHaveExplicitDims,
            hasFullscreenBtn: Boolean(doc.querySelector('button[data-action="toggle-fullscreen"]')),
            scrollWidth: doc.documentElement.scrollWidth,
            clientWidth: doc.documentElement.clientWidth,
            titleFontFamily: titleEl ? win.getComputedStyle(titleEl).fontFamily : '',
            dagRowCount: doc.querySelectorAll('.dag-row').length,
            cspViolations: win.__CSP_VIOLATIONS || [],
          };
        })()`);

        expect(selfHealCheck.appDisplay).toBe('flex');
        expect(selfHealCheck.hasFallbackStyleTag).toBe(true);
        expect(selfHealCheck.adoptedCount).toBeGreaterThanOrEqual(1);
        expect(selfHealCheck.srCount).toBeGreaterThan(0);
        expect(selfHealCheck.srHiddenAllOnePx).toBe(true);
        expect(selfHealCheck.allIconsHaveExplicitDims).toBe(true);
        expect(selfHealCheck.hasFullscreenBtn).toBe(false);
        expect(selfHealCheck.scrollWidth).toBeLessThanOrEqual(selfHealCheck.clientWidth);
        expect(selfHealCheck.titleFontFamily).not.toMatch(/Times New Roman/i);
        expect(selfHealCheck.dagRowCount).toBeGreaterThan(0);
        expect(selfHealCheck.cspViolations).toEqual([]);

        // 6. Hostile XSS & </script> breakout test inside real <iframe>
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width: 820,
          height: 760,
          deviceScaleFactor: 1,
          mobile: false,
        });
        await cdp.send('Page.navigate', { url: `${baseUrl}/host-hostile.html` });
        await waitForIframeReady();

        const xssCheck = await evalJson<{
          xssFired: unknown;
          hasLiteralPayloadText: boolean;
          imgCount: number;
          docLinkCount: number;
        }>(`(async () => {
          const frame = document.getElementById('board-frame');
          const win = frame.contentWindow;
          const doc = frame.contentDocument;
          const row = doc.querySelector('.dag-row[data-row-id="worktree:xss-wf"]');
          row?.click();
          await new Promise((r) => setTimeout(r, 16));
          return {
            xssFired: win.__XSS_FIRED,
            hasLiteralPayloadText: (doc.body.textContent ?? '').includes('</script><img src=x onerror=alert(1)>'),
            imgCount: doc.querySelectorAll('img').length,
            docLinkCount: doc.querySelectorAll('a.inline-doc-btn').length,
          };
        })()`);

        expect(xssCheck.xssFired).toBeUndefined();
        expect(xssCheck.hasLiteralPayloadText).toBe(true);
        expect(xssCheck.imgCount).toBe(0);
        expect(xssCheck.docLinkCount).toBe(0);

        expect(cdp.cspViolations).toEqual([]);
        expect(cdp.consoleErrors).toEqual([]);
        expect(cdp.pageErrors).toEqual([]);
      } finally {
        await cdp.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }, 35_000);
  },
);
