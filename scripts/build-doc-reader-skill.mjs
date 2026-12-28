#!/usr/bin/env node
/**
 * Builds the self-contained Node ESM runtime libraries for the bundled
 * `skills/workflow/doc-reader/` skill under `dist/vendor/doc-reader/lib/`:
 *
 * - `unpdf.mjs`   (`unpdf` serverless PDF.js bundle, pre-wired to `./canvas.mjs` for `renderPageAsImage`)
 * - `canvas.mjs`  (`@napi-rs/canvas` + co-located prebuilt `skia.*.node` binary)
 * - `exceljs.mjs` (single-file self-contained `exceljs` bundle)
 * - `mammoth.mjs` (single-file self-contained `mammoth` bundle)
 * - `jszip.mjs`   (single-file self-contained `jszip` bundle)
 * - `xml.mjs`     (single-file self-contained `fast-xml-parser` bundle)
 *
 * Every emitted `.mjs` module resolves strictly from its own `lib/vendor/` folder
 * with zero external `node_modules` or `NODE_PATH` requirements.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build as viteBuild } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const requireFromRoot = createRequire(path.join(repoRoot, 'package.json'));

const outLibDir = path.join(repoRoot, 'dist', 'vendor', 'doc-reader', 'lib');
const outVendorDir = path.join(outLibDir, 'vendor');

const NODE_EXTERNALS = [
  ...new Set([
    ...builtinModules,
    ...builtinModules.map((mod) => (mod.startsWith('node:') ? mod.slice(5) : `node:${mod}`)),
  ]),
];

function resetDirSync(dirPath) {
  if (fs.existsSync(dirPath)) {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const target = path.join(dirPath, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        resetDirSync(target);
        fs.rmdirSync(target);
      } else {
        fs.unlinkSync(target);
      }
    }
  } else {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function copyFileOrHardlinkSync(srcPath, destPath) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  if (fs.existsSync(destPath)) {
    fs.unlinkSync(destPath);
  }
  try {
    fs.linkSync(srcPath, destPath);
  } catch {
    fs.copyFileSync(srcPath, destPath);
  }
}

async function bundleCjsVendorPackage({ name, entryPath, outFileName }) {
  await viteBuild({
    configFile: false,
    logLevel: 'warn',
    resolve: {
      mainFields: ['module', 'main'],
      conditions: ['node', 'import', 'require', 'default'],
    },
    build: {
      outDir: outVendorDir,
      emptyOutDir: false,
      minify: false,
      sourcemap: false,
      target: 'node24',
      lib: {
        entry: entryPath,
        name,
        formats: ['cjs'],
        fileName: () => outFileName,
      },
      rolldownOptions: {
        platform: 'node',
        external: NODE_EXTERNALS,
      },
    },
  });

  const emittedPath = path.join(outVendorDir, outFileName);
  assert.ok(fs.existsSync(emittedPath), `Expected bundled vendor file at ${emittedPath}`);
}

function stageUnpdfVendor() {
  const unpdfEntryPath = requireFromRoot.resolve('unpdf');
  const unpdfDistDir = path.dirname(unpdfEntryPath);
  const destUnpdfDir = path.join(outVendorDir, 'unpdf');
  fs.mkdirSync(destUnpdfDir, { recursive: true });

  for (const entry of fs.readdirSync(unpdfDistDir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.mjs')) {
      copyFileOrHardlinkSync(
        path.join(unpdfDistDir, entry.name),
        path.join(destUnpdfDir, entry.name),
      );
    }
  }

  const unpdfWrapper = [
    'import * as rawUnpdf from "./vendor/unpdf/index.mjs";',
    '',
    'await rawUnpdf.definePDFJSModule(() => import("./vendor/unpdf/pdfjs.mjs"));',
    '',
    'export const {',
    '  configureUnPDF,',
    '  createIsomorphicCanvasFactory,',
    '  definePDFJSModule,',
    '  extractAttachments,',
    '  extractImages,',
    '  extractLinks,',
    '  extractText,',
    '  extractTextItems,',
    '  getDocumentProxy,',
    '  getMeta,',
    '  getResolvedPDFJS,',
    '  resolvePDFJSImport,',
    '} = rawUnpdf;',
    '',
    'export async function renderPageAsImage(source, pageNumber, options = {}) {',
    '  const resolvedOptions = {',
    '    canvasImport: () => import("./canvas.mjs"),',
    '    ...options,',
    '  };',
    '  return rawUnpdf.renderPageAsImage(source, pageNumber, resolvedOptions);',
    '}',
    '',
    'const unpdf = {',
    '  ...rawUnpdf,',
    '  renderPageAsImage,',
    '};',
    '',
    'export { unpdf };',
    'export default unpdf;',
    '',
  ].join('\n');

  fs.writeFileSync(path.join(outLibDir, 'unpdf.mjs'), unpdfWrapper, 'utf8');
}

function stageCanvasVendor() {
  const canvasPkgPath = requireFromRoot.resolve('@napi-rs/canvas/package.json');
  const canvasDir = path.dirname(canvasPkgPath);
  const canvasRequire = createRequire(canvasPkgPath);
  const canvasPkgJson = JSON.parse(fs.readFileSync(canvasPkgPath, 'utf8'));

  const destCanvasDir = path.join(outVendorDir, 'canvas');
  fs.mkdirSync(destCanvasDir, { recursive: true });

  for (const fileName of [
    'package.json',
    'index.js',
    'js-binding.js',
    'geometry.js',
    'load-image.js',
    'node-canvas.js',
  ]) {
    const srcFile = path.join(canvasDir, fileName);
    assert.ok(fs.existsSync(srcFile), `Missing @napi-rs/canvas runtime file: ${srcFile}`);
    copyFileOrHardlinkSync(srcFile, path.join(destCanvasDir, fileName));
  }

  let copiedNodes = 0;
  const optionalDeps = Object.keys(canvasPkgJson.optionalDependencies ?? {});
  for (const depName of optionalDeps) {
    let depEntry;
    try {
      depEntry = canvasRequire.resolve(depName);
    } catch {
      continue;
    }
    const depDir = path.dirname(depEntry);
    for (const entry of fs.readdirSync(depDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.node')) {
        copyFileOrHardlinkSync(
          path.join(depDir, entry.name),
          path.join(destCanvasDir, entry.name),
        );
        copiedNodes += 1;
      }
    }
  }
  assert.ok(
    copiedNodes >= 1,
    'Expected at least one prebuilt @napi-rs/canvas skia.*.node binary for the current platform',
  );

  const canvasWrapper = [
    'import { createRequire } from "node:module";',
    'const require = createRequire(import.meta.url);',
    'const canvas = require("./vendor/canvas/index.js");',
    '',
    'export const {',
    '  Canvas,',
    '  CanvasElement,',
    '  DOMMatrix,',
    '  DOMPoint,',
    '  DOMRect,',
    '  FillType,',
    '  FontKey,',
    '  GifDisposal,',
    '  GifEncoder,',
    '  GlobalFonts,',
    '  Image,',
    '  ImageData,',
    '  LottieAnimation,',
    '  PDFDocument,',
    '  Path2D,',
    '  PathOp,',
    '  PngFilter,',
    '  SVGCanvas,',
    '  StrokeCap,',
    '  StrokeJoin,',
    '  SvgExportFlag,',
    '  clearAllCache,',
    '  convertSVGTextToPath,',
    '  createCanvas,',
    '  getTextRenderer,',
    '  loadImage,',
    '  setTextRenderer,',
    '} = canvas;',
    '',
    'export { canvas };',
    'export default canvas;',
    '',
  ].join('\n');

  fs.writeFileSync(path.join(outLibDir, 'canvas.mjs'), canvasWrapper, 'utf8');
}

async function main() {
  resetDirSync(outLibDir);
  fs.mkdirSync(outVendorDir, { recursive: true });

  stageUnpdfVendor();
  stageCanvasVendor();

  await bundleCjsVendorPackage({
    name: 'exceljs',
    entryPath: requireFromRoot.resolve('exceljs'),
    outFileName: 'exceljs.cjs',
  });
  fs.writeFileSync(
    path.join(outLibDir, 'exceljs.mjs'),
    [
      'import { createRequire } from "node:module";',
      'const require = createRequire(import.meta.url);',
      'const raw = require("./vendor/exceljs.cjs");',
      'const ExcelJS = raw?.default ?? raw;',
      'export const Workbook = ExcelJS.Workbook;',
      'export const ValueType = ExcelJS.ValueType;',
      'export const FormulaType = ExcelJS.FormulaType;',
      'export const RelationshipType = ExcelJS.RelationshipType;',
      'export const ReadingOrder = ExcelJS.ReadingOrder;',
      'export const ErrorValue = ExcelJS.ErrorValue;',
      'export { ExcelJS };',
      'export default ExcelJS;',
      '',
    ].join('\n'),
    'utf8',
  );

  await bundleCjsVendorPackage({
    name: 'mammoth',
    entryPath: requireFromRoot.resolve('mammoth'),
    outFileName: 'mammoth.cjs',
  });
  fs.writeFileSync(
    path.join(outLibDir, 'mammoth.mjs'),
    [
      'import { createRequire } from "node:module";',
      'const require = createRequire(import.meta.url);',
      'const raw = require("./vendor/mammoth.cjs");',
      'const mammoth = raw?.default ?? raw;',
      'export const convertToHtml = mammoth.convertToHtml;',
      'export const convertToMarkdown = mammoth.convertToMarkdown;',
      'export const extractRawText = mammoth.extractRawText;',
      'export const images = mammoth.images;',
      'export const transforms = mammoth.transforms;',
      'export const underline = mammoth.underline;',
      'export const embedStyleMap = mammoth.embedStyleMap;',
      'export const readStyleMap = mammoth.readStyleMap;',
      'export { mammoth };',
      'export default mammoth;',
      '',
    ].join('\n'),
    'utf8',
  );

  await bundleCjsVendorPackage({
    name: 'jszip',
    entryPath: requireFromRoot.resolve('jszip'),
    outFileName: 'jszip.cjs',
  });
  fs.writeFileSync(
    path.join(outLibDir, 'jszip.mjs'),
    [
      'import { createRequire } from "node:module";',
      'const require = createRequire(import.meta.url);',
      'const raw = require("./vendor/jszip.cjs");',
      'const JSZip = raw?.default ?? raw;',
      'export const loadAsync = (...args) => JSZip.loadAsync(...args);',
      'export { JSZip };',
      'export default JSZip;',
      '',
    ].join('\n'),
    'utf8',
  );

  await bundleCjsVendorPackage({
    name: 'fastXmlParser',
    entryPath: requireFromRoot.resolve('fast-xml-parser'),
    outFileName: 'xml.cjs',
  });
  fs.writeFileSync(
    path.join(outLibDir, 'xml.mjs'),
    [
      'import { createRequire } from "node:module";',
      'const require = createRequire(import.meta.url);',
      'const raw = require("./vendor/xml.cjs");',
      'const fxp = raw?.default ?? raw;',
      'export const XMLParser = fxp.XMLParser;',
      'export const XMLBuilder = fxp.XMLBuilder;',
      'export const XMLValidator = fxp.XMLValidator;',
      'export { fxp };',
      'export default fxp;',
      '',
    ].join('\n'),
    'utf8',
  );

  for (const modName of [
    'unpdf.mjs',
    'canvas.mjs',
    'exceljs.mjs',
    'mammoth.mjs',
    'jszip.mjs',
    'xml.mjs',
  ]) {
    assert.ok(
      fs.existsSync(path.join(outLibDir, modName)),
      `Missing expected doc-reader module: ${modName}`,
    );
  }
}

await main();
