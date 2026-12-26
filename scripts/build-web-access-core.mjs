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

const queue = [...ENTRY_FILES];
const visited = new Set();

while (queue.length > 0) {
  const relFile = queue.shift();
  const normalizedRel = path.posix.normalize(relFile.split(path.sep).join('/'));
  if (visited.has(normalizedRel)) continue;
  visited.add(normalizedRel);

  const srcFile = path.join(piWebAccessRoot, normalizedRel);
  assert.ok(fs.existsSync(srcFile), `Expected pi-web-access source file missing: ${srcFile}`);

  const rawTs = fs.readFileSync(srcFile, 'utf8');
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
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, transpiled.outputText, 'utf8');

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
