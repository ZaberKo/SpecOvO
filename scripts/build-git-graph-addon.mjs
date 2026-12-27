#!/usr/bin/env node
/**
 * Builds the self-contained Feishu Cloud Doc Project Board & Git Graph frontend bundle
 * under `dist/addons/feishu-git-graph/` using Svelte 5 + Tailwind CSS v4 + Vite:
 *
 * 1. Runs strict TypeScript typechecking (`tsc --noEmit -p src/feishu/addons/git-graph/tsconfig.json`).
 * 2. Audits all source files under `src/feishu/addons/git-graph/` for zero `{@html` directives and
 *    zero unsafe DOM sinks (`innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`).
 * 3. Runs Vite (`vite build --config src/feishu/addons/git-graph/vite.config.ts`) to produce
 *    minified, self-contained `dist/addons/feishu-git-graph/{app.js,styles.css}` with zero
 *    external runtime chunk imports and zero raw `</script` or `</style` sequences.
 * 4. Emits strict-CSP `index.html` and `opdev upload`-ready `app.json` and `block.json`.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const requireFromRoot = createRequire(path.join(repoRoot, 'package.json'));

const addonSrcDir = path.join(repoRoot, 'src', 'feishu', 'addons', 'git-graph');
const addonTsconfig = path.join(addonSrcDir, 'tsconfig.json');
const viteConfig = path.join(addonSrcDir, 'vite.config.ts');
const outDir = path.join(repoRoot, 'dist', 'addons', 'feishu-git-graph');

const FORBIDDEN_DOM_SINKS = /\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/;
const FORBIDDEN_SVELTE_HTML = /\{@html\b/;

function walkFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(abs));
    } else if (entry.isFile()) {
      results.push(abs);
    }
  }
  return results;
}

// 1. Strict TypeScript typechecking for the browser Add-on tsconfig
const tscBin = requireFromRoot.resolve('typescript/bin/tsc');
execFileSync(process.execPath, [tscBin, '--noEmit', '-p', addonTsconfig], {
  cwd: repoRoot,
  stdio: 'inherit',
});

// 2. Audit all addon source files for zero unsafe DOM sinks and zero `{@html`
const srcFiles = walkFiles(addonSrcDir).filter((f) => /\.(ts|svelte|html|js)$/.test(f));
assert.ok(srcFiles.length > 0, 'Expected source files under src/feishu/addons/git-graph');
for (const absFile of srcFiles) {
  const rel = path.relative(repoRoot, absFile);
  const raw = fs.readFileSync(absFile, 'utf8');
  assert.ok(
    !FORBIDDEN_DOM_SINKS.test(raw),
    `Forbidden DOM sink (innerHTML/outerHTML/insertAdjacentHTML/document.write) found in ${rel}`,
  );
  assert.ok(
    !FORBIDDEN_SVELTE_HTML.test(raw),
    `Forbidden Svelte {@html} directive found in ${rel}`,
  );
}

// 3. Build minified single-file app.js + styles.css via Vite
const vitePkgPath = requireFromRoot.resolve('vite/package.json');
const viteBin = path.join(path.dirname(vitePkgPath), 'bin', 'vite.js');
execFileSync(process.execPath, [viteBin, 'build', '--config', viteConfig], {
  cwd: repoRoot,
  stdio: 'inherit',
});

const appJsPath = path.join(outDir, 'app.js');
const stylesCssPath = path.join(outDir, 'styles.css');
assert.ok(fs.existsSync(appJsPath), `Missing Vite output bundle: ${appJsPath}`);
assert.ok(fs.existsSync(stylesCssPath), `Missing Vite output stylesheet: ${stylesCssPath}`);

const appJs = fs.readFileSync(appJsPath, 'utf8');
const stylesCss = fs.readFileSync(stylesCssPath, 'utf8');

assert.ok(
  !/<\/script/i.test(appJs),
  'Built dist/addons/feishu-git-graph/app.js must not contain raw </script sequences',
);
assert.ok(
  !/<\/style/i.test(stylesCss),
  'Built dist/addons/feishu-git-graph/styles.css must not contain raw </style sequences',
);
assert.ok(
  !/\bimport\s+["']\.\//.test(appJs),
  'Built dist/addons/feishu-git-graph/app.js must be self-contained with zero external runtime chunk imports',
);

// 4. Emit strict-CSP `index.html` and `opdev upload`-ready manifests (`app.json` & `block.json`)
const distIndexHtml = [
  '<!doctype html>',
  '<html lang="en">',
  '  <head>',
  '    <meta charset="utf-8" />',
  '    <meta name="viewport" content="width=device-width, initial-scale=1" />',
  '    <meta name="color-scheme" content="light dark" />',
  '    <meta',
  '      http-equiv="Content-Security-Policy"',
  '      content="default-src \'self\'; script-src \'self\'; style-src \'self\'; img-src \'self\' data:; connect-src \'none\'; object-src \'none\'; base-uri \'none\'"',
  '    />',
  '    <title>SpecOvO Project Board</title>',
  '    <link rel="icon" href="data:," />',
  '    <link rel="stylesheet" href="./styles.css" />',
  '  </head>',
  '  <body>',
  '    <div id="app" class="app-shell"></div>',
  '    <script src="./app.js"></script>',
  '  </body>',
  '</html>',
  '',
].join('\n');

fs.writeFileSync(path.join(outDir, 'index.html'), distIndexHtml, 'utf8');

const appManifest = {
  manifestVersion: 1,
  appID: 'cli_REPLACE_WITH_YOUR_APP_ID',
  appType: 'docs-addon',
  blockTypeID: 'blk_REPLACE_WITH_YOUR_BLOCK_TYPE_ID',
  projectName: 'SpecOvO-Git-Graph',
  entry: './index.html',
  contributes: {
    addPanel: {
      initialHeight: 540,
      align: 'center',
      resizeType: 'free',
    },
  },
};

const blockManifest = {
  blockTypeID: 'blk_REPLACE_WITH_YOUR_BLOCK_TYPE_ID',
  name: 'SpecOvO Git Graph',
  entry: './index.html',
  initialHeight: 540,
};

fs.writeFileSync(
  path.join(outDir, 'app.json'),
  `${JSON.stringify(appManifest, null, 2)}\n`,
  'utf8',
);
fs.writeFileSync(
  path.join(outDir, 'block.json'),
  `${JSON.stringify(blockManifest, null, 2)}\n`,
  'utf8',
);
