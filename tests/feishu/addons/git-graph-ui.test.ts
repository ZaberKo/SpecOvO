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

  it('collapses merged/reverted workflow spans into macro capsules and expands them in-place', () => {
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
    expect(members.length).toBe(3);
    expect(expanded.rows.length).toBe(collapsed.rows.length + 3);
  });

  it('groups Board workflows into Needs Decision, Active, and History (including abandoned) and computes KPIs', () => {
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
    expect(kpi.branches).toBe(DEMO_GIT_GRAPH_SNAPSHOT.branches.length);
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

  it('filters graph rows and builds prioritized branch comparison matrix', () => {
    const searchByConflict = computeGraphLayout(DEMO_GIT_GRAPH_SNAPSHOT, {
      filterMode: 'all',
      searchQuery: 'src/styles/tokens.css',
      expandedCapsules: new Set(),
    });
    expect(searchByConflict.rows.some((r) => r.workflow?.slug === 'fix-nav-header')).toBe(true);

    const matrix = buildBranchMatrix(DEMO_GIT_GRAPH_SNAPSHOT, '');
    expect(matrix.length).toBeGreaterThanOrEqual(5);
    expect(matrix[0]?.kind).toBe('workflow');
    const fixRow = matrix.find((r) => r.workflow?.slug === 'fix-nav-header');
    expect(fixRow?.mergeStatus).toBe('conflict');
    expect(fixRow?.conflictFiles).toContain('src/ui/header.ts');
    expect(fixRow?.overlappingSlugs).toContain('perf-cache');

    const devMatrix = matrix.find((r) => r.name === 'dev');
    expect(devMatrix?.targetBranch).toBe('main');
    expect(devMatrix?.aheadCount).toBe(2);
    expect(devMatrix?.behindCount).toBe(1);
    expect(devMatrix?.mergeStatus).toBe('diverged');

    const originMainMatrix = matrix.find((r) => r.name === 'origin/main');
    expect(originMainMatrix?.aheadCount).toBe(0);
    expect(originMainMatrix?.behindCount).toBe(0);
    expect(originMainMatrix?.mergeStatus).toBe('up_to_date');
  });
});

describe('Git Graph Add-on static security & bundle invariants', () => {
  it('contains zero innerHTML/outerHTML/insertAdjacentHTML/document.write across sources and built bundle', () => {
    const srcFiles = fs
      .readdirSync(addonSrcDir)
      .filter((f) => f.endsWith('.ts') || f.endsWith('.html') || f.endsWith('.js'));
    expect(srcFiles.length).toBeGreaterThan(0);
    for (const file of srcFiles) {
      const text = fs.readFileSync(path.join(addonSrcDir, file), 'utf8');
      expect(FORBIDDEN_SINK_RE.test(text), `Forbidden DOM sink in ${file}`).toBe(false);
    }

    expect(fs.existsSync(path.join(addonDistDir, 'app.js'))).toBe(true);
    expect(fs.existsSync(path.join(addonDistDir, 'styles.css'))).toBe(true);
    expect(fs.existsSync(path.join(addonDistDir, 'index.html'))).toBe(true);
    expect(fs.existsSync(path.join(addonDistDir, 'app.json'))).toBe(true);
    expect(fs.existsSync(path.join(addonDistDir, 'block.json'))).toBe(true);

    const bundleJs = fs.readFileSync(path.join(addonDistDir, 'app.js'), 'utf8');
    expect(FORBIDDEN_SINK_RE.test(bundleJs)).toBe(false);

    const distHtml = fs.readFileSync(path.join(addonDistDir, 'index.html'), 'utf8');
    expect(distHtml).toContain(
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'none'; object-src 'none'; base-uri 'none'",
    );
    expect(distHtml).toContain('<meta name="color-scheme" content="light dark"');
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
            reviewDocUrl: 'javascript:window.__XSS_FIRED=1',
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

      const richHtml = buildSelfContainedGitGraphHtml(richSnapshot);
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
          '/board-stripped-head.html': {
            contentType: 'text/html; charset=utf-8',
            body: strippedHeadStylesHtml,
          },
          '/board-hostile.html': { contentType: 'text/html; charset=utf-8', body: hostileHtml },
          '/host-820.html': {
            contentType: 'text/html; charset=utf-8',
            body: makeIframeHostPage('/board-rich.html', 820, 760, false),
          },
          '/host-1440.html': {
            contentType: 'text/html; charset=utf-8',
            body: makeIframeHostPage('/board-rich.html', 1440, 900, true),
          },
          '/host-stripped-820.html': {
            contentType: 'text/html; charset=utf-8',
            body: makeIframeHostPage('/board-stripped-head.html', 820, 760, true),
          },
          '/host-hostile.html': {
            contentType: 'text/html; charset=utf-8',
            body: makeIframeHostPage('/board-hostile.html', 820, 760, false),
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
          hasRealAnchorLink: boolean;
          capsuleBefore: number;
          capsuleAfter: number;
          capsuleExpandedAttr: string | null;
        }>(`(() => {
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

          const docLinks = Array.from(doc.querySelectorAll('a.inline-doc-btn'));
          const hasRealAnchorLink = docLinks.length > 0 && docLinks.every(
            (a) => a.getAttribute('target') === '_blank' && a.getAttribute('rel') === 'noopener noreferrer' && /^https?:/.test(a.getAttribute('href') || '')
          );

          const hasDirtyPillInTopology = Array.from(doc.querySelectorAll('.dag-row .pill')).some(
            (p) => /\\bdirty\\b/i.test(p.textContent || ''),
          );
          const hasFullscreenBtnInSandboxedIframe = Boolean(
            doc.querySelector('button[data-action="toggle-fullscreen"]'),
          );

          const capsuleBefore = doc.querySelectorAll('.dag-row').length;
          const toggle = doc.querySelector('button[data-capsule-slug="init-auth"]');
          toggle.click();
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
            hasRealAnchorLink,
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
        expect(topo820.hasRealAnchorLink).toBe(true);
        expect(topo820.capsuleAfter).toBe(topo820.capsuleBefore + 3);
        expect(topo820.capsuleExpandedAttr).toBe('true');

        // 2. Test <dialog> focus restoration after live update in Topology view
        const focusRestore = await evalJson<{
          tag: string | null;
          className: string;
          rowId: string | null;
        }>(`(async () => {
          const frame = document.getElementById('board-frame');
          const win = frame.contentWindow;
          const doc = frame.contentDocument;
          const dagRow = doc.querySelector('.dag-row[data-row-id="worktree:fix-nav-header"]');
          dagRow.click();
          const dialog = doc.querySelector('dialog.detail-drawer');
          if (!dialog.open) throw new Error('Expected dialog to open');
          win.__SPECOVO_GIT_GRAPH_HOST__.pushSnapshot({
            ...${JSON.stringify(richSnapshot)},
            contentHash: 'live-refresh-820-001',
          });
          if (!dialog.open) throw new Error('Expected dialog to stay open after live push');
          dialog.close();
          await new Promise((r) => setTimeout(r, 60));
          const active = doc.activeElement;
          return {
            tag: active?.tagName ?? null,
            className: active?.className ?? '',
            rowId: active?.getAttribute?.('data-row-id') ?? null,
          };
        })()`);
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
        }>(`(() => {
          const frame = document.getElementById('board-frame');
          const win = frame.contentWindow;
          const doc = frame.contentDocument;
          doc.querySelector('button[data-view-tab="board"]').click();

          const scrollWidth = doc.documentElement.scrollWidth;
          const clientWidth = doc.documentElement.clientWidth;
          const hasNeedsDecision = Boolean(doc.querySelector('[data-board-section="needs-decision"]'));
          const abandonedRow = doc.querySelector('[data-board-section="history"] [data-board-workflow-slug="old-sidebar-draft"]');
          const hasAbandonedMutedRow = Boolean(abandonedRow?.classList.contains('is-abandoned'));

          // Clicking a Board card opens the exact same <dialog> drawer
          doc.querySelector('[data-board-workflow-slug="fix-nav-header"]').click();
          const dialog = doc.querySelector('dialog.detail-drawer');
          const boardDrawerOpened = Boolean(dialog?.open);
          dialog.close();

          // Push snapshot with 0 decision items -> Needs Decision section MUST be completely omitted
          win.__SPECOVO_GIT_GRAPH_HOST__.pushSnapshot(${JSON.stringify(noDecisionSnapshot)});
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

        // 4. Switch to Branches tab at 820x760: verify zero overflow and matrix rows render
        const branches820 = await evalJson<{
          scrollWidth: number;
          clientWidth: number;
          rowCount: number;
          cspViolations: string[];
        }>(`(() => {
          const frame = document.getElementById('board-frame');
          const win = frame.contentWindow;
          const doc = frame.contentDocument;
          doc.querySelector('button[data-view-tab="branches"]').click();
          return {
            scrollWidth: doc.documentElement.scrollWidth,
            clientWidth: doc.documentElement.clientWidth,
            rowCount: doc.querySelectorAll('.matrix-table tbody tr').length,
            cspViolations: win.__CSP_VIOLATIONS || [],
          };
        })()`);
        expect(branches820.scrollWidth).toBeLessThanOrEqual(branches820.clientWidth);
        expect(branches820.rowCount).toBeGreaterThanOrEqual(5);
        expect(branches820.cspViolations).toEqual([]);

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
        }>(`(() => {
          const frame = document.getElementById('board-frame');
          const doc = frame.contentDocument;
          const dirtyRow = doc.querySelector('.dag-row[data-row-id="worktree:feat-search"]');
          dirtyRow.click();
          const dialog = doc.querySelector('dialog.detail-drawer');
          const dirtyDrawerText = dialog?.textContent ?? '';
          dialog.close();

          const row = doc.querySelector('.dag-row[data-row-id="worktree:fix-nav-header"]');
          row.click();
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
        }>(`(() => {
          const frame = document.getElementById('board-frame');
          const win = frame.contentWindow;
          const doc = frame.contentDocument;
          const row = doc.querySelector('.dag-row[data-row-id="worktree:xss-wf"]');
          row?.click();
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
