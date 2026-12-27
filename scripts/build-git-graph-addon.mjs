#!/usr/bin/env node
/**
 * Builds the self-contained Feishu Cloud Doc Custom Add-on (`Docs Add-on`, block_type: 40)
 * bundle under `dist/addons/feishu-git-graph/`:
 *
 * 1. Runs strict TypeScript typechecking (`tsc --noEmit -p src/feishu/addons/git-graph/tsconfig.json`).
 * 2. Bundles `src/feishu/addons/git-graph/*` + `@lark-opdev/block-docs-addon-api`'s pure ESM browser
 *    entry (`dist/es/index.js`) into a single self-contained `dist/addons/feishu-git-graph/app.js`
 *    with zero external CDN dependencies and zero Vite/Webpack overhead.
 * 3. Copies `index.html` and `styles.css`, generates `opdev upload`-ready `app.json` and `block.json`,
 *    and verifies strict CSP + zero `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write` sinks.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const requireFromRoot = createRequire(path.join(repoRoot, 'package.json'));

const addonSrcDir = path.join(repoRoot, 'src', 'feishu', 'addons', 'git-graph');
const addonTsconfig = path.join(addonSrcDir, 'tsconfig.json');
const outDir = path.join(repoRoot, 'dist', 'addons', 'feishu-git-graph');

// 1. Strict TypeScript typechecking for the browser Add-on tsconfig
const tscBin = requireFromRoot.resolve('typescript/bin/tsc');
execFileSync(process.execPath, [tscBin, '--noEmit', '-p', addonTsconfig], {
  cwd: repoRoot,
  stdio: 'inherit',
});

// 2. Resolve `@lark-opdev/block-docs-addon-api` pure ESM browser entry
const sdkPkgPath = requireFromRoot.resolve('@lark-opdev/block-docs-addon-api/package.json');
const sdkEsmEntry = path.join(path.dirname(sdkPkgPath), 'dist', 'es', 'index.js');
assert.ok(fs.existsSync(sdkEsmEntry), `Expected Blockit ESM entry at ${sdkEsmEntry}`);

const FORBIDDEN_DOM_SINKS = /\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/;

/**
 * Collects all local TypeScript modules reachable from `entryRel` plus the bundled Blockit SDK.
 */
const modules = new Map();

function transpileToCommonJs(sourceText, fileName, scriptKind) {
  const result = ts.transpileModule(sourceText, {
    fileName,
    compilerOptions: {
      target: ts.ScriptTarget.ES2023,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
      isolatedModules: true,
      sourceMap: false,
      removeComments: true,
    },
    reportDiagnostics: true,
  });
  const errors = (result.diagnostics ?? []).filter(
    (d) => d.category === ts.DiagnosticCategory.Error,
  );
  if (errors.length > 0) {
    const formatted = errors
      .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))
      .join('\n');
    throw new Error(`Transpile failed for ${fileName}:\n${formatted}`);
  }
  return result.outputText;
}

function normalizeAddonId(relPath) {
  const posixRel = relPath.split(path.sep).join('/');
  const withoutExt = posixRel.replace(/\.(ts|js)$/, '');
  return withoutExt.startsWith('./') ? withoutExt : `./${withoutExt}`;
}

function collectLocalDependencies(sourceText, fileName) {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
  const deps = [];
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
      const clause = node.importClause;
      const hasDefault = Boolean(clause?.name);
      let hasValueNamed = false;
      if (clause?.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          hasValueNamed = true;
        } else if (ts.isNamedImports(clause.namedBindings)) {
          hasValueNamed = clause.namedBindings.elements.some((el) => !el.isTypeOnly);
        }
      }
      if ((hasDefault || hasValueNamed || !clause) && ts.isStringLiteral(node.moduleSpecifier)) {
        deps.push(node.moduleSpecifier.text);
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && !node.isTypeOnly) {
      if (ts.isStringLiteral(node.moduleSpecifier)) {
        deps.push(node.moduleSpecifier.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return deps;
}

// Register Blockit SDK module
const sdkSource = fs.readFileSync(sdkEsmEntry, 'utf8');
assert.ok(
  !FORBIDDEN_DOM_SINKS.test(sdkSource),
  'Unexpected forbidden DOM sink in @lark-opdev/block-docs-addon-api/dist/es/index.js',
);
modules.set(
  '@lark-opdev/block-docs-addon-api',
  transpileToCommonJs(sdkSource, 'block-docs-addon-api.js', ts.ScriptKind.JS),
);

// Traverse local addon modules starting from `./app.ts`
const queue = ['app.ts'];
const visited = new Set();

while (queue.length > 0) {
  const rel = queue.shift();
  const normalizedRel = path.posix.normalize(rel.split(path.sep).join('/'));
  if (visited.has(normalizedRel)) continue;
  visited.add(normalizedRel);

  const absFile = path.join(addonSrcDir, normalizedRel);
  assert.ok(fs.existsSync(absFile), `Missing addon source module: ${absFile}`);
  const rawTs = fs.readFileSync(absFile, 'utf8');
  assert.ok(
    !FORBIDDEN_DOM_SINKS.test(rawTs),
    `Forbidden DOM sink (innerHTML/outerHTML/insertAdjacentHTML/document.write) found in ${normalizedRel}`,
  );

  const deps = collectLocalDependencies(rawTs, normalizedRel);
  for (const spec of deps) {
    if (spec === '@lark-opdev/block-docs-addon-api') continue;
    assert.ok(
      spec.startsWith('./') || spec.startsWith('../'),
      `External bare import "${spec}" is not allowed in self-contained Git Graph Add-on (${normalizedRel})`,
    );
    const resolvedRel = path.posix.normalize(
      path.posix.join(path.posix.dirname(normalizedRel), spec.replace(/\.js$/, '.ts')),
    );
    if (!visited.has(resolvedRel)) {
      queue.push(resolvedRel);
    }
  }

  const moduleId = normalizeAddonId(normalizedRel);
  const cjsCode = transpileToCommonJs(rawTs, normalizedRel, ts.ScriptKind.TS);
  modules.set(moduleId, cjsCode);
}

// Emit single self-contained browser ES module bundle (`dist/addons/feishu-git-graph/app.js`)
const moduleEntries = [];
for (const [id, code] of modules.entries()) {
  moduleEntries.push(
    `  ${JSON.stringify(id)}: function(exports, require, module) {\n${code}\n  }`,
  );
}

const bundleSource = [
  '/* SpecOvO Feishu Cloud Doc Add-on (Git Graph) — Self-Contained Bundle */',
  '(() => {',
  '  "use strict";',
  '  const __modules = {',
  moduleEntries.join(',\n'),
  '  };',
  '  const __cache = Object.create(null);',
  '  function __resolve(fromId, request) {',
  '    if (!request.startsWith(".")) return request;',
  '    const baseParts = fromId.split("/");',
  '    baseParts.pop();',
  '    for (const part of request.replace(/\\.(js|ts)$/, "").split("/")) {',
  '      if (!part || part === ".") continue;',
  '      if (part === "..") baseParts.pop();',
  '      else baseParts.push(part);',
  '    }',
  '    const joined = baseParts.join("/");',
  '    return joined.startsWith("./") ? joined : "./" + joined;',
  '  }',
  '  function __require(id) {',
  '    if (__cache[id]) return __cache[id].exports;',
  '    const factory = __modules[id];',
  '    if (!factory) throw new Error("Unknown bundled module: " + id);',
  '    const mod = { exports: {} };',
  '    __cache[id] = mod;',
  '    factory(mod.exports, (req) => __require(__resolve(id, req)), mod);',
  '    return mod.exports;',
  '  }',
  '  __require("./app");',
  '})();',
  '',
].join('\n');

assert.ok(
  !FORBIDDEN_DOM_SINKS.test(bundleSource),
  'Built dist/addons/feishu-git-graph/app.js must contain zero innerHTML/outerHTML/insertAdjacentHTML/document.write sinks',
);
assert.ok(
  !/<\/script/i.test(bundleSource),
  'Built dist/addons/feishu-git-graph/app.js must not contain raw </script sequences',
);

const stylesCss = fs.readFileSync(path.join(addonSrcDir, 'styles.css'), 'utf8');
assert.ok(
  !/<\/style/i.test(stylesCss),
  'styles.css must not contain raw </style sequences',
);

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'app.js'), bundleSource, 'utf8');

const indexHtml = fs.readFileSync(path.join(addonSrcDir, 'index.html'), 'utf8');
assert.ok(
  indexHtml.includes("default-src 'self'; script-src 'self'; style-src 'self'"),
  'index.html must enforce strict Content-Security-Policy',
);
fs.writeFileSync(path.join(outDir, 'index.html'), indexHtml, 'utf8');
fs.writeFileSync(path.join(outDir, 'styles.css'), stylesCss, 'utf8');

// Emit `opdev upload`-ready templates (`app.json` & `block.json`)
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
