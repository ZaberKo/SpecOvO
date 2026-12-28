import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GitGraphSnapshot } from './git-graph-schema.js';

/**
 * Feishu Cloud Docs' universal built-in first-party `<html5-block>` component type ID
 * (`block_type: 40`, `<= 500 KB` single-file HTML5 document). Works out-of-the-box on
 * Feishu Free Edition with zero `opdev` setup and zero app review.
 */
export const BUILTIN_HTML5_ADDON_COMPONENT_TYPE_ID = 'blk_6358a421bca0001c190a9805';

/**
 * Strict UTF-8 byte ceiling enforced on emitted single-file HTML documents so they stay
 * safely below Feishu's `500 KB` `<html5-block>` record payload limit.
 */
export const MAX_HTML5_BLOCK_BYTES = 480_000;

/**
 * Template version tag hashed into `getBuiltinHtml5TemplateDigest()` so structural changes
 * to the single-file HTML5 wrapper (CSP, meta tags, fallback stylesheet element) automatically
 * invalidate persisted `boardDataHash` values in `ProjectBoardDocSynchronizer`.
 */
export const BUILTIN_HTML5_TEMPLATE_VERSION = 'v4';

interface CachedAddonAssets {
  readonly stylesPath: string;
  readonly stylesMtimeMs: number;
  readonly stylesCss: string;
  readonly stylesJsonEscaped: string;
  readonly stylesSha256: string;
  readonly appJsPath: string;
  readonly appJsMtimeMs: number;
  readonly appJs: string;
  readonly appJsSha256: string;
  readonly templateDigest: string;
}

let cachedAssets: CachedAddonAssets | null = null;

function resolveAddonDistDir(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    // Compiled runtime: dist/feishu/docs/git-graph-html.js -> dist/addons/feishu-git-graph
    path.resolve(currentDir, '../../addons/feishu-git-graph'),
    // Source / Vitest runtime: src/feishu/docs/git-graph-html.ts -> dist/addons/feishu-git-graph
    path.resolve(currentDir, '../../../dist/addons/feishu-git-graph'),
  ];

  for (const dir of candidates) {
    if (
      fs.existsSync(path.join(dir, 'styles.css')) &&
      fs.existsSync(path.join(dir, 'app.js'))
    ) {
      return dir;
    }
  }

  throw new Error(
    `Missing built Feishu Git Graph HTML5 assets (expected styles.css and app.js in ${candidates.join(' or ')}). Run "pnpm build" first.`,
  );
}

function sha256Base64(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('base64');
}

function loadBuiltAddonAssets(): CachedAddonAssets {
  const distDir = resolveAddonDistDir();
  const stylesPath = path.join(distDir, 'styles.css');
  const appJsPath = path.join(distDir, 'app.js');

  const stylesStat = fs.statSync(stylesPath);
  const appJsStat = fs.statSync(appJsPath);

  if (
    cachedAssets &&
    cachedAssets.stylesPath === stylesPath &&
    cachedAssets.stylesMtimeMs === stylesStat.mtimeMs &&
    cachedAssets.appJsPath === appJsPath &&
    cachedAssets.appJsMtimeMs === appJsStat.mtimeMs
  ) {
    return cachedAssets;
  }

  const stylesCss = fs.readFileSync(stylesPath, 'utf8');
  const appJs = fs.readFileSync(appJsPath, 'utf8');

  if (/<\/style/i.test(stylesCss)) {
    throw new Error('Built styles.css contains a closing </style sequence and cannot be safely inlined');
  }
  if (/<\/script/i.test(appJs)) {
    throw new Error('Built app.js contains a closing </script sequence and cannot be safely inlined');
  }

  const stylesSha256 = sha256Base64(stylesCss);
  const appJsSha256 = sha256Base64(appJs);
  const templateDigest = crypto
    .createHash('sha256')
    .update(BUILTIN_HTML5_TEMPLATE_VERSION, 'utf8')
    .update('\0')
    .update(stylesSha256, 'utf8')
    .update('\0')
    .update(appJsSha256, 'utf8')
    .digest('hex');

  cachedAssets = {
    stylesPath,
    stylesMtimeMs: stylesStat.mtimeMs,
    stylesCss,
    stylesJsonEscaped: escapeJsonForHtmlScript(JSON.stringify(stylesCss)),
    stylesSha256,
    appJsPath,
    appJsMtimeMs: appJsStat.mtimeMs,
    appJs,
    appJsSha256,
    templateDigest,
  };
  return cachedAssets;
}

/**
 * Returns the deterministic SHA-256 hex digest of the built-in HTML5 template wrapper plus
 * compiled `styles.css` and `app.js` assets so `ProjectBoardDocSynchronizer` automatically
 * invalidates stale `boardDataHash` values whenever the frontend bundle or HTML wrapper changes.
 */
export function getBuiltinHtml5TemplateDigest(): string {
  return loadBuiltAddonAssets().templateDigest;
}

/**
 * Escapes `<`, `>`, `&`, `\u2028`, and `\u2029` inside serialized JSON so embedding it in
 * `<script type="application/json">` can never terminate the script element (`</script>`)
 * or trigger HTML/comment parsing breakouts regardless of commit subjects or file paths.
 */
export function escapeJsonForHtmlScript(json: string): string {
  return json
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function escapeHtmlText(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function assembleDocument(
  snapshot: GitGraphSnapshot,
  assets: CachedAddonAssets,
): string {
  const escapedSnapshotJson = escapeJsonForHtmlScript(JSON.stringify(snapshot));
  const csp = [
    "default-src 'none'",
    `script-src 'sha256-${assets.appJsSha256}'`,
    "style-src 'unsafe-inline'",
    'img-src data:',
    "font-src 'none'",
    "connect-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');

  const safeTitle = escapeHtmlText(snapshot.project || 'SpecOvO');

  return [
    '<!doctype html>',
    '<html lang="en" data-embed-mode="html5-block">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="description" content="SpecOvO Project Board and Macro Workflow Git Graph">',
    '<meta name="use-iframe" content="true">',
    '<meta name="html-box-height-mode" content="viewport">',
    '<meta name="color-scheme" content="light dark">',
    `<meta http-equiv="Content-Security-Policy" content="${csp}">`,
    `<title>${safeTitle} · Project Board</title>`,
    '<link rel="icon" href="data:,">',
    `<style id="specovo-git-graph-styles">${assets.stylesCss}</style>`,
    '</head>',
    '<body>',
    '<div id="app" class="app-shell" data-embed-mode="html5-block"></div>',
    `<script id="specovo-git-graph-data" type="application/json">${escapedSnapshotJson}</script>`,
    `<script id="specovo-git-graph-css" type="application/json">${assets.stylesJsonEscaped}</script>`,
    `<script>${assets.appJs}</script>`,
    '</body>',
    '</html>',
  ].join('');
}

function trimSnapshotForByteBudget(
  snapshot: GitGraphSnapshot,
  assets: CachedAddonAssets,
): string {
  let candidate: GitGraphSnapshot = snapshot;
  let html = assembleDocument(candidate, assets);
  if (Buffer.byteLength(html, 'utf8') <= MAX_HTML5_BLOCK_BYTES) {
    return html;
  }

  // Stage 1: drop per-commit diffstat file lists while preserving topology and workflow details
  candidate = {
    ...candidate,
    truncatedHistory: true,
    commits: candidate.commits.map(({ files: _files, ...rest }) => rest),
  };
  html = assembleDocument(candidate, assets);
  if (Buffer.byteLength(html, 'utf8') <= MAX_HTML5_BLOCK_BYTES) {
    return html;
  }

  // Stage 2: drop workflow checklists and dirty file detail lists
  candidate = {
    ...candidate,
    workflows: candidate.workflows.map(
      ({ tasksChecklist: _tasks, dirtyFiles: _dirty, ...rest }) => rest,
    ),
  };
  html = assembleDocument(candidate, assets);
  if (Buffer.byteLength(html, 'utf8') <= MAX_HTML5_BLOCK_BYTES) {
    return html;
  }

  // Stage 3: progressively trim oldest commits until under MAX_HTML5_BLOCK_BYTES
  let keepCount = candidate.commits.length;
  while (keepCount > 0 && Buffer.byteLength(html, 'utf8') > MAX_HTML5_BLOCK_BYTES) {
    keepCount = Math.floor(keepCount / 2);
    candidate = {
      ...candidate,
      truncatedHistory: true,
      commits: candidate.commits.slice(0, keepCount),
    };
    html = assembleDocument(candidate, assets);
  }

  const finalBytes = Buffer.byteLength(html, 'utf8');
  if (finalBytes > MAX_HTML5_BLOCK_BYTES) {
    throw new Error(
      `Self-contained Project Board HTML exceeds MAX_HTML5_BLOCK_BYTES (${finalBytes} > ${MAX_HTML5_BLOCK_BYTES})`,
    );
  }

  return html;
}

/**
 * Builds a complete, single-file self-contained HTML5 document (`<= 480,000` UTF-8 bytes)
 * embedding `styles.css`, `app.js`, the `\u003c`-escaped JSON `GitGraphSnapshot`, and a
 * belt-and-suspenders `#specovo-git-graph-css` JSON stylesheet fallback, with exact SHA-256
 * `script-src` CSP (zero `'unsafe-inline'` in `script-src`) and Feishu `<html5-block>`
 * host-compatible `style-src 'unsafe-inline'`.
 */
export function buildSelfContainedGitGraphHtml(snapshot: GitGraphSnapshot): string {
  const assets = loadBuiltAddonAssets();
  return trimSnapshotForByteBudget(snapshot, assets);
}

/**
 * Builds the `add_ons.record` JSON payload (`{ html }`) for Feishu's built-in `<html5-block>`
 * (`BUILTIN_HTML5_ADDON_COMPONENT_TYPE_ID`).
 */
export function buildSelfContainedGitGraphAddonRecord(snapshot: GitGraphSnapshot): string {
  return JSON.stringify({ html: buildSelfContainedGitGraphHtml(snapshot) });
}
