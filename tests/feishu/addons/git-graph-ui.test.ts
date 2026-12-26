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
} from '../../../src/feishu/addons/git-graph/layout.js';
import { DEMO_GIT_GRAPH_SNAPSHOT } from '../../../src/feishu/addons/git-graph/mock-fixtures.js';
import {
  extractSnapshotFromBlockText,
  GIT_GRAPH_DATA_MARKER,
  isSafeExternalUrl,
  parseGitGraphSnapshot,
  type GitGraphSnapshot,
} from '../../../src/feishu/addons/git-graph/types.js';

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

describe('Git Graph Add-on deterministic DAG layout & capsule grouping', () => {
  it('reserves Lane 0 for default branch trunk and assigns parallel lanes to active worktrees', () => {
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

    // Semantic lane coloring: rose (5) is strictly reserved for conflict/blocked worktrees;
    // clean worktrees must never be assigned rose (5)
    const featRow = activeWorktreeRows.find((r) => r.workflow?.slug === 'feat-search');
    const fixRow = activeWorktreeRows.find((r) => r.workflow?.slug === 'fix-nav-header');
    const perfRow = activeWorktreeRows.find((r) => r.workflow?.slug === 'perf-cache');
    expect(fixRow?.colorIndex).toBe(5);
    expect(featRow?.colorIndex).not.toBe(5);
    expect(perfRow?.colorIndex).not.toBe(5);
    const devRow = layout.rows.find((r) => r.branches.some((b) => b.name === 'dev'));
    expect(devRow?.colorIndex).toBe(6);

    // Verify lineage map connects active worktree rows back to ancestors
    const featLineage = layout.lineageByRowId.get('worktree:feat-search');
    expect(featLineage).toBeDefined();
    expect(featLineage?.has('worktree:feat-search')).toBe(true);
    expect(featLineage?.size).toBeGreaterThanOrEqual(2);
  });

  it('collapses merged/reverted workflow spans into capsules and expands them in-place', () => {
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
    // Active worktrees appear before standard branches
    expect(matrix[0]?.kind).toBe('workflow');
    const fixRow = matrix.find((r) => r.workflow?.slug === 'fix-nav-header');
    expect(fixRow?.mergeStatus).toBe('conflict');
    expect(fixRow?.conflictFiles).toContain('src/ui/header.ts');
    expect(fixRow?.overlappingSlugs).toContain('perf-cache');

    // Non-worktree branch divergence against default branch (`dev`, `origin/main`)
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
}

async function startStaticServer(dir: string): Promise<{ server: http.Server; url: string }> {
  const mimeTypes: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
  };
  const resolvedDir = path.resolve(dir);
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const rel = reqUrl.pathname === '/' ? 'index.html' : reqUrl.pathname.replace(/^\/+/, '');
    const safeName = path.basename(rel);
    const filePath = path.join(resolvedDir, safeName);
    if (!filePath.startsWith(resolvedDir + path.sep) || !fs.existsSync(filePath)) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    const ext = path.extname(filePath);
    res.writeHead(200, {
      'Content-Type': mimeTypes[ext] ?? 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
    });
    fs.createReadStream(filePath).pipe(res);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind 127.0.0.1 ephemeral server');
  }
  return { server, url: `http://127.0.0.1:${address.port}/` };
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

  // Discover page target via HTTP endpoint derived from browser wsUrl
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
      consoleErrors.push(JSON.stringify(msg.params));
    } else if (msg.method === 'Runtime.exceptionThrown') {
      pageErrors.push(JSON.stringify(msg.params));
    } else if (msg.method === 'Log.entryAdded') {
      const entry = msg.params?.entry as { level?: string; text?: string } | undefined;
      if (entry?.level === 'error') {
        consoleErrors.push(entry.text ?? JSON.stringify(entry));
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
  await send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });

  return {
    proc,
    cdp: {
      send,
      consoleErrors,
      pageErrors,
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
  'Git Graph Add-on live Chromium DOM, XSS & state-preservation verification',
  () => {
    it('renders DAG, preserves open drawer & expanded capsule on live pushSnapshot, and neutralizes XSS/javascript: payloads', async () => {
      const { server, url } = await startStaticServer(addonDistDir);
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

      try {
        await cdp.send('Page.navigate', { url });
        // Wait until app renders initial DAG rows
        await evalJson(`new Promise((resolve, reject) => {
          const start = Date.now();
          const tick = () => {
            if (document.querySelectorAll('.dag-row').length > 0 && window.__SPECOVO_GIT_GRAPH_HOST__) {
              resolve(true);
            } else if (Date.now() - start > 5000) {
              reject(new Error('Timed out waiting for Git Graph UI render'));
            } else {
              setTimeout(tick, 40);
            }
          };
          tick();
        })`);

        // 1. Expand init-auth capsule in-place
        const expandedCheck = await evalJson<{ before: number; after: number; ariaExpanded: string | null }>(`(() => {
          const before = document.querySelectorAll('.dag-row').length;
          const toggle = document.querySelector('button[data-capsule-slug="init-auth"]');
          toggle.click();
          const after = document.querySelectorAll('.dag-row').length;
          const refreshed = document.querySelector('button[data-capsule-slug="init-auth"]');
          return { before, after, ariaExpanded: refreshed?.getAttribute('aria-expanded') ?? null };
        })()`);
        expect(expandedCheck.after).toBe(expandedCheck.before + 3);
        expect(expandedCheck.ariaExpanded).toBe('true');

        // 2. Open fix-nav-header slide-over <dialog> drawer and verify conflict diagnostics
        const drawerInfo = await evalJson<{ open: boolean; text: string }>(`(() => {
          const card = document.querySelector('button[data-workflow-slug="fix-nav-header"]');
          card.click();
          const dialog = document.querySelector('dialog.detail-drawer');
          return { open: Boolean(dialog?.open), text: dialog?.textContent ?? '' };
        })()`);
        expect(drawerInfo.open).toBe(true);
        expect(drawerInfo.text).toContain('src/ui/header.ts');
        expect(drawerInfo.text).toContain('perf-cache');
        expect(drawerInfo.text).toContain('@SpecOvO merge fix-nav-header into main');

        // 3. Push live snapshot while drawer is OPEN & capsule is EXPANDED -> both stay preserved!
        const updatedSnapshot: GitGraphSnapshot = {
          ...DEMO_GIT_GRAPH_SNAPSHOT,
          contentHash: 'demo-hash-v1-live-002',
          syncedAt: new Date().toISOString(),
          workflows: DEMO_GIT_GRAPH_SNAPSHOT.workflows.map((w) =>
            w.slug === 'feat-search' ? { ...w, tasksDone: 4, tasksTotal: 5 } : w,
          ),
        };
        const liveState = await evalJson<{
          drawerStillOpen: boolean;
          capsuleStillExpanded: boolean;
          featSearchText: string;
        }>(`(() => {
          window.__SPECOVO_GIT_GRAPH_HOST__.pushSnapshot(${JSON.stringify(updatedSnapshot)});
          const dialog = document.querySelector('dialog.detail-drawer');
          const toggle = document.querySelector('button[data-capsule-slug="init-auth"]');
          const featCard = document.querySelector('button[data-workflow-slug="feat-search"]');
          return {
            drawerStillOpen: Boolean(dialog?.open),
            capsuleStillExpanded: toggle?.getAttribute('aria-expanded') === 'true',
            featSearchText: featCard?.textContent ?? '',
          };
        })()`);
        expect(liveState.drawerStillOpen).toBe(true);
        expect(liveState.capsuleStillExpanded).toBe(true);
        expect(liveState.featSearchText).toContain('4/5');

        // 3b. Open drawer from a `.dag-row`, push a live snapshot re-rendering the DOM, close drawer,
        // and assert focus restores to the re-rendered `.dag-row` (not SVG `<g>` or `BODY`).
        const dagRowFocus = await evalJson<{
          tag: string | null;
          className: string;
          rowId: string | null;
        }>(`(async () => {
          const dialog = document.querySelector('dialog.detail-drawer');
          if (dialog?.open) {
            dialog.close();
            await new Promise((r) => setTimeout(r, 40));
          }
          const dagRow = document.querySelector('.dag-row[data-row-id="worktree:fix-nav-header"]');
          dagRow?.click();
          const thirdSnapshot = {
            ...${JSON.stringify(updatedSnapshot)},
            contentHash: 'live-updated-hash-002b',
          };
          window.__SPECOVO_GIT_GRAPH_HOST__.pushSnapshot(thirdSnapshot);
          dialog?.close();
          await new Promise((r) => setTimeout(r, 60));
          const active = document.activeElement;
          return {
            tag: active?.tagName ?? null,
            className: active?.className ?? '',
            rowId: active?.getAttribute?.('data-row-id') ?? null,
          };
        })()`);
        expect(dagRowFocus.tag).toBe('DIV');
        expect(dagRowFocus.className).toContain('dag-row');
        expect(dagRowFocus.rowId).toBe('worktree:fix-nav-header');

        // 4. Push hostile XSS + javascript: URL payload -> literal text only, zero script execution
        const xssPayload = '<img src=x onerror="window.__XSS_FIRED=1"><script>window.__XSS_FIRED=2</script>';
        const hostileSnapshot: GitGraphSnapshot = {
          version: 1,
          project: `xss-${xssPayload}`,
          defaultBranch: 'main',
          emptyRepo: false,
          truncatedHistory: false,
          syncedAt: new Date().toISOString(),
          contentHash: 'hostile-hash-003',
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
              subject: xssPayload,
              authorName: xssPayload,
              timestamp: new Date().toISOString(),
              refs: ['main'],
            },
          ],
          workflows: [
            {
              slug: 'xss-wf',
              title: xssPayload,
              stage: 'coding',
              stageLabel: 'Apply',
              isActive: true,
              requester: xssPayload,
              updatedAt: new Date().toISOString(),
              branch: 'specovo/xss-wf',
              baseRef: 'main',
              baseSha: '1111111111111111111111111111111111111111',
              targetBranch: 'main',
              headSha: '1111111111111111111111111111111111111111',
              spanCommitShas: [],
              reviewDocUrl: 'javascript:window.__XSS_FIRED=3',
              mergeReadiness: {
                targetBranch: 'main',
                aheadCount: 0,
                behindCount: 0,
                status: 'conflict',
                conflictFiles: [xssPayload],
                overlappingSlugs: [],
                overlappingFiles: [],
              },
            },
          ],
        };

        const xssResult = await evalJson<{
          xssFired: unknown;
          hasLiteralImgText: boolean;
          hasInjectedImgTag: boolean;
          hasReviewDocButton: boolean;
        }>(`(() => {
          const dialog = document.querySelector('dialog.detail-drawer');
          if (dialog?.open) dialog.close();
          window.__SPECOVO_GIT_GRAPH_HOST__.pushSnapshot(${JSON.stringify(hostileSnapshot)});
          const card = document.querySelector('button[data-workflow-slug="xss-wf"]');
          card?.click();
          const openDialog = document.querySelector('dialog.detail-drawer');
          return {
            xssFired: window.__XSS_FIRED,
            hasLiteralImgText: (document.body.textContent ?? '').includes('<img src=x onerror='),
            hasInjectedImgTag: document.querySelectorAll('img').length > 0,
            hasReviewDocButton: Boolean(openDialog?.querySelector('.inline-doc-btn')),
          };
        })()`);

        expect(xssResult.xssFired).toBeUndefined();
        expect(xssResult.hasLiteralImgText).toBe(true);
        expect(xssResult.hasInjectedImgTag).toBe(false);
        expect(xssResult.hasReviewDocButton).toBe(false);

        expect(cdp.consoleErrors).toEqual([]);
        expect(cdp.pageErrors).toEqual([]);
      } finally {
        await cdp.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }, 30_000);
  },
);
