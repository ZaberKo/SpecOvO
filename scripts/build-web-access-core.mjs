#!/usr/bin/env node
/**
 * Pre-compiles `pi-web-access`'s host-neutral `web-tool-core.ts` (and `page-query.ts` /
 * `mcp-tool-definitions.ts`) dependency graph into pure ESM `.js` files under
 * `dist/vendor/pi-web-access/` using `typescript` (`ts.transpileModule`), omitting the
 * CLI/TUI `index.ts` entrypoint so Node 26 runs with zero `@earendil-works/pi-coding-agent`
 * or `@earendil-works/pi-tui` runtime imports and zero hardcoded host paths.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const requireFromRoot = createRequire(path.join(repoRoot, 'package.json'));

const piWebAccessPkgPath = requireFromRoot.resolve('pi-web-access/package.json');
const piWebAccessRoot = path.dirname(piWebAccessPkgPath);
const outRoot = path.join(repoRoot, 'dist', 'vendor', 'pi-web-access');

const ENTRY_FILES = [
  'web-tool-core.ts',
  'page-query.ts',
  'mcp-tool-definitions.ts',
  'web-tool-contract.ts',
];

const FORBIDDEN_RUNTIME_IMPORTS = new Set([
  '@earendil-works/pi-coding-agent',
  '@earendil-works/pi-tui',
]);

function rewriteRelativeTsSpecifiers(sourceText, fileName) {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
  const edits = [];
  const localDeps = [];

  const inspectSpecifier = (lit) => {
    if (!ts.isStringLiteral(lit)) return;
    const spec = lit.text;
    if (FORBIDDEN_RUNTIME_IMPORTS.has(spec)) {
      throw new Error(`Forbidden runtime import "${spec}" encountered in pi-web-access/${fileName}`);
    }
    if ((spec.startsWith('./') || spec.startsWith('../')) && spec.endsWith('.ts')) {
      localDeps.push(spec);
      const replacement = `${spec.slice(0, -3)}.js`;
      // Preserve original quote character
      const rawToken = sourceText.slice(lit.getStart(sf), lit.getEnd(sf));
      const quote = rawToken[0] === "'" ? "'" : '"';
      edits.push({
        start: lit.getStart(sf),
        end: lit.getEnd(sf),
        text: `${quote}${replacement}${quote}`,
      });
    }
  };

  const visit = (node) => {
    if (ts.isImportDeclaration(node)) {
      if (!node.importClause?.isTypeOnly) {
        // Also check if all named bindings are type-only
        const clause = node.importClause;
        const hasValueDefault = Boolean(clause?.name);
        let hasValueNamed = false;
        if (clause?.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            hasValueNamed = true;
          } else if (ts.isNamedImports(clause.namedBindings)) {
            hasValueNamed = clause.namedBindings.elements.some((el) => !el.isTypeOnly);
          }
        }
        const isPureTypeImport = Boolean(clause) && !hasValueDefault && !hasValueNamed;
        if (!isPureTypeImport) {
          inspectSpecifier(node.moduleSpecifier);
        }
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && !node.isTypeOnly) {
      inspectSpecifier(node.moduleSpecifier);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length >= 1
    ) {
      const arg = node.arguments[0];
      if (ts.isStringLiteral(arg)) {
        // Note: extract.ts has an optional try/catch dynamic import("@earendil-works/pi-coding-agent")
        // for resizeImage fallback when direct images are not rejected; allow optional dynamic import,
        // while rewriting any local `./*.ts` dynamic imports.
        if ((arg.text.startsWith('./') || arg.text.startsWith('../')) && arg.text.endsWith('.ts')) {
          localDeps.push(arg.text);
          const rawToken = sourceText.slice(arg.getStart(sf), arg.getEnd(sf));
          const quote = rawToken[0] === "'" ? "'" : '"';
          edits.push({
            start: arg.getStart(sf),
            end: arg.getEnd(sf),
            text: `${quote}${arg.text.slice(0, -3)}.js${quote}`,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);

  edits.sort((a, b) => b.start - a.start);
  let rewritten = sourceText;
  for (const edit of edits) {
    rewritten = rewritten.slice(0, edit.start) + edit.text + rewritten.slice(edit.end);
  }
  return { rewritten, localDeps };
}

fs.mkdirSync(outRoot, { recursive: true });
// Copy package.json so relative `import pkg from "./package.json"` if any resolves cleanly
fs.copyFileSync(piWebAccessPkgPath, path.join(outRoot, 'package.json'));
// Emit a tiny CommonJS native dynamic-import bridge so callers inside Vitest VM contexts
// invoke Node's real ESM loader (honoring `module.registerHooks`) rather than Vite SSR.
fs.writeFileSync(
  path.join(outRoot, '_loader.cjs'),
  "'use strict';\nmodule.exports = function nativeImport(specifier) {\n  return import(specifier);\n};\n",
  'utf8',
);
// Emit an AsyncLocalStorage-backed `process` proxy so vendored `pi-web-access` modules read
// `.env` secrets and per-call runtime paths without EVER mutating global `process.env`.
fs.writeFileSync(
  path.join(outRoot, '_specovo-env.js'),
  [
    "import { AsyncLocalStorage } from 'node:async_hooks';",
    "const alsKey = Symbol.for('specovo.webAccess.envAls');",
    'const als = globalThis[alsKey] ?? (globalThis[alsKey] = new AsyncLocalStorage());',
    'const envProxy = new Proxy(Object.create(null), {',
    '  get(_target, prop) {',
    "    if (typeof prop !== 'string') return Reflect.get(globalThis.process.env, prop);",
    '    const store = als.getStore();',
    '    return store ? store[prop] : globalThis.process.env[prop];',
    '  },',
    '  has(_target, prop) {',
    '    const store = als.getStore();',
    '    return store ? prop in store : prop in globalThis.process.env;',
    '  },',
    '  ownKeys() {',
    '    const store = als.getStore();',
    '    return Reflect.ownKeys(store ?? globalThis.process.env);',
    '  },',
    '  getOwnPropertyDescriptor(_target, prop) {',
    '    const store = als.getStore();',
    '    const val = store ? store[prop] : globalThis.process.env[prop];',
    '    if (val === undefined) return undefined;',
    '    return { configurable: true, enumerable: true, writable: true, value: val };',
    '  },',
    '});',
    'export const __specovoProcess = new Proxy(globalThis.process, {',
    '  get(target, prop) {',
    "    if (prop === 'env') return envProxy;",
    '    const val = Reflect.get(target, prop, target);',
    "    return typeof val === 'function' ? val.bind(target) : val;",
    '  },',
    '});',
    '',
  ].join('\n'),
  'utf8',
);

const queue = [...ENTRY_FILES];
const visited = new Set();

while (queue.length > 0) {
  const relFile = queue.shift();
  const normalizedRel = path.posix.normalize(relFile.split(path.sep).join('/'));
  if (visited.has(normalizedRel)) continue;
  visited.add(normalizedRel);

  const srcFile = path.join(piWebAccessRoot, normalizedRel);
  assert.ok(fs.existsSync(srcFile), `Expected pi-web-access source file missing: ${srcFile}`);

  let rawTs = fs.readFileSync(srcFile, 'utf8');

  if (normalizedRel === 'extract.ts') {
    const targetSnippet = 'let remoteUrl: URL | null = null;';
    assert.ok(
      rawTs.includes(targetSnippet),
      'Expected extractContent remoteUrl anchor in pi-web-access/extract.ts',
    );
    rawTs = rawTs.replace(
      targetSnippet,
      [
        'if (typeof url !== "string" || !/^https?:\\/\\//i.test(url.trim())) {',
        '  return { url: String(url ?? ""), title: "", content: "", error: `Rejected target "${String(url ?? "")}": only http:// and https:// URLs are permitted (local filesystem paths and non-HTTP schemes are forbidden).` };',
        '}',
        targetSnippet,
      ].join('\n\t'),
    );
    const remoteCheckAnchor = 'if (remoteUrl) {';
    assert.ok(
      rawTs.includes(remoteCheckAnchor),
      'Expected if (remoteUrl) anchor in pi-web-access/extract.ts',
    );
    rawTs = rawTs.replace(
      remoteCheckAnchor,
      [
        'if (!remoteUrl || !remoteUrl.hostname) {',
        '  return { url: String(url ?? ""), title: "", content: "", error: `Rejected target "${String(url ?? "")}": only http:// and https:// URLs with a valid hostname are permitted.` };',
        '}',
        remoteCheckAnchor,
      ].join('\n\t'),
    );
  }

  if (normalizedRel === 'github-api.ts') {
    const ghCheckAnchor = 'export async function checkGhAvailable(signal?: AbortSignal): Promise<boolean> {';
    const ghHintAnchor = 'export function showGhHint(): void {';
    assert.ok(
      rawTs.includes(ghCheckAnchor) && rawTs.includes(ghHintAnchor),
      'Expected checkGhAvailable and showGhHint anchors in pi-web-access/github-api.ts',
    );
    rawTs = rawTs.replace(
      ghCheckAnchor,
      'export async function checkGhAvailable(_signal?: AbortSignal): Promise<boolean> {\n\treturn false;',
    );
    rawTs = rawTs.replace(
      ghHintAnchor,
      'export function showGhHint(): void {\n\treturn;',
    );
  }

  if (normalizedRel === 'pdf-extract.ts') {
    const pdfDirAnchor = 'outputDir = DEFAULT_OUTPUT_DIR,';
    if (rawTs.includes(pdfDirAnchor)) {
      rawTs = rawTs.replace(
        pdfDirAnchor,
        'outputDir = process.env.SPECOVO_WEB_PDF_OUTPUT_DIR || DEFAULT_OUTPUT_DIR,',
      );
    }
  }

  const { rewritten, localDeps } = rewriteRelativeTsSpecifiers(rawTs, normalizedRel);

  const transpiled = ts.transpileModule(rewritten, {
    fileName: normalizedRel,
    compilerOptions: {
      target: ts.ScriptTarget.ES2023,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      verbatimModuleSyntax: false,
      isolatedModules: true,
      esModuleInterop: true,
      sourceMap: false,
    },
    reportDiagnostics: false,
  });

  const outRel = normalizedRel.replace(/\.ts$/, '.js');
  const outFile = path.join(outRoot, outRel);
  const depth = normalizedRel.split('/').length - 1;
  const envImportSpec =
    depth > 0 ? `${'../'.repeat(depth)}_specovo-env.js` : './_specovo-env.js';
  const injectedOutput = `import { __specovoProcess as process } from ${JSON.stringify(envImportSpec)};\n${transpiled.outputText}`;
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, injectedOutput, 'utf8');

  for (const dep of localDeps) {
    const depRel = path.posix.normalize(path.posix.join(path.posix.dirname(normalizedRel), dep));
    if (!visited.has(depRel)) {
      queue.push(depRel);
    }
  }
}

assert.ok(
  fs.existsSync(path.join(outRoot, 'web-tool-core.js')),
  'Expected dist/vendor/pi-web-access/web-tool-core.js to be emitted',
);
