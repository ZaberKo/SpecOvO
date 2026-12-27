---
name: local-docs
description: >-
  Read local binary documents (.pdf, .docx, .xlsx, .pptx, and OOXML/ZIP archives)
  using self-contained Node.js ESM libraries bundled in this skill's lib/ directory.
  Use whenever inspecting PDFs (text, metadata, embedded images, or page-to-PNG
  visual rendering), Word (.docx), Excel (.xlsx), or PowerPoint (.pptx) files on disk.
---

# Local Document Reading (`local-docs`)

Read and query local `.pdf`, `.docx`, `.xlsx`, and `.pptx` files directly via `node` in `bash` using the self-contained ESM modules in this skill's `lib/` folder (`<this-skill-dir>/lib/*.mjs`).

## Core Rules

1. **Import from `<this-skill-dir>/lib/*.mjs`**: Resolve `lib/` next to this `SKILL.md` file's path (shown in `<available_skills>`). No `npm install`, Python, LibreOffice, Poppler, or `NODE_PATH` is needed.
2. **Inspect structure & slice — never dump huge documents unfiltered**: Check total pages, sheet names/row counts, or slide counts first, and filter or slice to the relevant pages/rows/slides before printing to `stdout`. For multi-document or heavy extraction tasks on `Orchestrator`, delegate to a `Subagent` so raw dumps do not bloat thread context.
3. **Visual inspection via `$SPECOVO_ARTIFACTS_DIR/tmp/` + `read`**: Remember `/tmp` inside `bwrap` is wiped after each `bash` call and is not visible to `read`. Always write rendered PDF page PNGs or extracted embedded images into `$SPECOVO_ARTIFACTS_DIR/tmp/` (never `/tmp`), then call `read` on the saved image path.
4. **Online Feishu Cloud Docs vs. Legacy OLE2 Office Files**:
   - Online Feishu links (`docx`, `wiki`, `sheets`, `bitable`, `drive`) use the `lark-*` skills with `lark-cli --as bot` instead of `local-docs`.
   - Pre-2007 binary `.doc`, `.xls`, and `.ppt` (OLE2, non-ZIP) files are not OOXML archives; if encountered, ask the user to export/re-save them as `.docx`, `.xlsx`, `.pptx`, or `.pdf`.

## Bundled Self-Contained Modules (`lib/`)

| Module | Exports | Primary Use |
| --- | --- | --- |
| `lib/unpdf.mjs` | `getDocumentProxy`, `getMeta`, `extractText`, `extractLinks`, `extractImages`, `renderPageAsImage` | PDF page counts/metadata, per-page text, embedded images, and 1-call PNG page rendering (pre-wired to `lib/canvas.mjs`) |
| `lib/canvas.mjs` | `createCanvas`, `loadImage`, `GlobalFonts`, `Canvas` | `@napi-rs/canvas` Skia backend (used automatically by `renderPageAsImage` or custom image crops) |
| `lib/exceljs.mjs` | `ExcelJS` (default & named), `Workbook` | `.xlsx` / `.csv` sheets, dimensions, merged cells, cached values, and `=formulas` |
| `lib/mammoth.mjs` | `mammoth` (default & named), `extractRawText`, `convertToHtml`, `images` | `.docx` clean text / structural HTML (headings, lists, tables) and embedded images |
| `lib/jszip.mjs` | `JSZip` (default & named), `loadAsync` | Opening `.pptx` / `.docx` / `.xlsx` OOXML ZIP packages and embedded `media/*` assets |
| `lib/xml.mjs` | `XMLParser`, `XMLBuilder`, `XMLValidator` | Parsing `.pptx` slides (`ppt/slides/slideN.xml`), speaker notes (`ppt/notesSlides/notesSlideN.xml`), comments, or custom OOXML XML |

## Idiomatic Node Recipes

Replace `SKILL_DIR` below with the directory containing this `SKILL.md`:

### 1. PDF — Metadata, Paged Text & Visual Page-to-PNG Rendering

```bash
node --input-type=module -e '
import fs from "node:fs/promises";
import path from "node:path";
import { getDocumentProxy, getMeta, extractText, renderPageAsImage } from "SKILL_DIR/lib/unpdf.mjs";

const bytes = new Uint8Array(await fs.readFile(process.argv[1]));
const pdf = await getDocumentProxy(bytes);
const meta = await getMeta(pdf);
const { totalPages, text } = await extractText(pdf, { mergePages: false });
console.log("Pages:", totalPages, "Info:", meta.info);

// Print pages 1..5 (0-indexed array):
for (let i = 0; i < Math.min(5, text.length); i++) {
  console.log(`\n--- Page ${i + 1} ---\n${text[i]}`);
}

// If a page is scanned (empty/sparse text) or contains diagrams/charts/tables to inspect visually:
// Note: pass a fresh Uint8Array(await fs.readFile(...)) to renderPageAsImage if pdf took ownership.
const outDir = path.join(process.env.SPECOVO_ARTIFACTS_DIR, "tmp");
await fs.mkdir(outDir, { recursive: true });
const png = await renderPageAsImage(new Uint8Array(await fs.readFile(process.argv[1])), 1, { scale: 2 });
const pngPath = path.join(outDir, "pdf-page-1.png");
await fs.writeFile(pngPath, png);
console.log("Rendered page 1 PNG:", pngPath); // Inspect next with read({ path: pngPath })
' "/path/to/document.pdf"
```

### 2. Excel (`.xlsx`) — Sheet Overview, Merged Cells, Values & Formulas

```bash
node --input-type=module -e '
import ExcelJS from "SKILL_DIR/lib/exceljs.mjs";

const wb = new ExcelJS.Workbook();
await wb.xlsx.readFile(process.argv[1]);
for (const sheet of wb.worksheets) {
  console.log(`Sheet "${sheet.name}": ${sheet.rowCount} rows x ${sheet.columnCount} cols`);
}

const sheet = wb.worksheets[0];
if (sheet) {
  for (let r = 1; r <= Math.min(sheet.rowCount, 40); r++) {
    const row = sheet.getRow(r);
    const cells = [];
    for (let c = 1; c <= Math.min(sheet.columnCount, 20); c++) {
      const cell = row.getCell(c);
      if (cell.isMerged && cell.master !== cell) { cells.push(""); continue; }
      const text = cell.text ?? "";
      cells.push(cell.formula ? `${text} [=${cell.formula}]` : text);
    }
    if (cells.some(Boolean)) console.log(`R${r}: ${cells.join(" | ")}`);
  }
}
' "/path/to/workbook.xlsx"
```

### 3. Word (`.docx`) — Structural HTML/Text & Embedded Images

```bash
node --input-type=module -e '
import fs from "node:fs/promises";
import path from "node:path";
import mammoth from "SKILL_DIR/lib/mammoth.mjs";

const outDir = path.join(process.env.SPECOVO_ARTIFACTS_DIR, "tmp");
await fs.mkdir(outDir, { recursive: true });
let imgIdx = 0;

const { value: html, messages } = await mammoth.convertToHtml(
  { path: process.argv[1] },
  {
    convertImage: mammoth.images.imgElement(async (image) => {
      imgIdx += 1;
      const ext = (image.contentType?.split("/")[1] || "png").replace(/[^a-z0-9]/gi, "");
      const imgPath = path.join(outDir, `docx-img-${imgIdx}.${ext}`);
      await fs.writeFile(imgPath, await image.readAsBuffer());
      return { src: imgPath };
    }),
  },
);
console.log(html.slice(0, 12000));
if (messages.length) console.error("Warnings:", messages);
' "/path/to/spec.docx"
```

### 4. PowerPoint (`.pptx`) & Raw OOXML — Slides, Speaker Notes & Embedded Media

```bash
node --input-type=module -e '
import fs from "node:fs/promises";
import JSZip from "SKILL_DIR/lib/jszip.mjs";
import { XMLParser } from "SKILL_DIR/lib/xml.mjs";

const zip = await JSZip.loadAsync(await fs.readFile(process.argv[1]));
const parser = new XMLParser({ ignoreAttributes: false, trimValues: false });

const slideNums = Object.keys(zip.files)
  .map((name) => /^ppt\/slides\/slide(\d+)\.xml$/.exec(name))
  .filter(Boolean)
  .map((m) => Number(m[1]))
  .sort((a, b) => a - b);

function collectRuns(node, out = []) {
  if (node == null) return out;
  if (Array.isArray(node)) { for (const item of node) collectRuns(item, out); return out; }
  if (typeof node === "object") {
    if ("a:t" in node) out.push(String(node["a:t"]));
    for (const [k, v] of Object.entries(node)) {
      if (k !== "a:t" && !k.startsWith("@_")) collectRuns(v, out);
    }
    if ("a:p" in node) out.push("\n");
  }
  return out;
}

for (const n of slideNums) {
  const slideXml = await zip.file(`ppt/slides/slide${n}.xml`).async("string");
  const slideText = collectRuns(parser.parse(slideXml)).join("").replace(/\n{3,}/g, "\n\n").trim();
  const notesFile = zip.file(`ppt/notesSlides/notesSlide${n}.xml`);
  const notesText = notesFile
    ? collectRuns(parser.parse(await notesFile.async("string"))).join("").trim()
    : "";
  console.log(`\n=== Slide ${n} ===\n${slideText}`);
  if (notesText) console.log(`[Speaker Notes]: ${notesText}`);
}
' "/path/to/deck.pptx"
```
