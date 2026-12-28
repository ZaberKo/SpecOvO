import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  DOC_READER_REQUIRED_LIB_MODULES,
  SpecovoStore,
  emitCuratedSkills,
  resolveWorkflowSkillFilePath,
} from '../../src/storage/index.js';

const execFileAsync = promisify(execFile);

describe('Self-contained doc-reader skill (SKILL.md + lib/*.mjs, zero NODE_PATH)', () => {
  it('stages doc-reader/SKILL.md and self-contained lib/*.mjs modules, prunes stale files, and executes PDF/DOCX/XLSX/PPTX reads from an external cwd with NODE_PATH unset', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-doc-reader-'));
    try {
      const homeDir = path.join(tmpRoot, 'specovo-home');
      const externalRepoCwd = path.join(tmpRoot, 'external-user-repo');
      const artifactsTmpDir = path.join(tmpRoot, 'artifacts', 'tmp');
      await fs.mkdir(externalRepoCwd, { recursive: true });
      await fs.mkdir(artifactsTmpDir, { recursive: true });

      const store = new SpecovoStore({ homeDir });
      await store.initialize();

      const skillMdPath = resolveWorkflowSkillFilePath(store.paths, 'doc-reader');
      const skillDir = path.dirname(skillMdPath);
      const libDir = path.join(skillDir, 'lib');

      for (const modName of DOC_READER_REQUIRED_LIB_MODULES) {
        const stat = await fs.stat(path.join(libDir, modName));
        expect(stat.isFile()).toBe(true);
        expect(stat.size).toBeGreaterThan(100);
      }

      // Verify stale files inside doc-reader/ and doc-reader/lib/ are pruned on re-emit.
      const staleTopFile = path.join(skillDir, 'stale-leftover.txt');
      const staleLibFile = path.join(libDir, 'obsolete.mjs');
      await fs.writeFile(staleTopFile, 'stale', 'utf8');
      await fs.writeFile(staleLibFile, 'export default 1;', 'utf8');
      await emitCuratedSkills(store.paths, { includeOfficialBinarySkills: false });
      await expect(fs.access(staleTopFile)).rejects.toThrow();
      await expect(fs.access(staleLibFile)).rejects.toThrow();

      // Build sanitized environment with NODE_PATH explicitly removed.
      const cleanEnv: NodeJS.ProcessEnv = {
        ...process.env,
        SPECOVO_ARTIFACTS_DIR: path.join(tmpRoot, 'artifacts'),
      };
      delete cleanEnv.NODE_PATH;

      // 1. Confirm target repo cwd is NOT polluted by SpecOvO's dependencies.
      await expect(
        execFileAsync(
          process.execPath,
          ['-e', 'require("exceljs");'],
          { cwd: externalRepoCwd, env: cleanEnv, timeout: 15_000 },
        ),
      ).rejects.toThrow(/Cannot find module 'exceljs'/);

      // 2. Execute end-to-end PDF (text + page-to-PNG), XLSX (merged cells + formula), DOCX (text + embedded image), and PPTX (slides + speaker notes) from externalRepoCwd!
      const script = `
import fs from "node:fs/promises";
import path from "node:path";
import { getDocumentProxy, getMeta, extractText, renderPageAsImage } from ${JSON.stringify(path.join(libDir, 'unpdf.mjs'))};
import canvas from ${JSON.stringify(path.join(libDir, 'canvas.mjs'))};
import ExcelJS from ${JSON.stringify(path.join(libDir, 'exceljs.mjs'))};
import mammoth from ${JSON.stringify(path.join(libDir, 'mammoth.mjs'))};
import JSZip from ${JSON.stringify(path.join(libDir, 'jszip.mjs'))};
import { XMLParser } from ${JSON.stringify(path.join(libDir, 'xml.mjs'))};

const tmpDir = path.join(process.env.SPECOVO_ARTIFACTS_DIR, "tmp");

// --- A. PDF (multi-page + CJK + page-to-PNG without passing canvasImport) ---
const pdfDoc = new canvas.PDFDocument();
const p1 = pdfDoc.beginPage(360, 140);
p1.fillStyle = "#111827";
p1.font = "18px sans-serif";
p1.fillText("Page 1 SpecOvO 架构概览", 20, 60);
pdfDoc.endPage();
const p2 = pdfDoc.beginPage(360, 140);
p2.fillStyle = "#2563eb";
p2.fillRect(20, 20, 100, 60);
p2.fillStyle = "#111827";
p2.font = "16px sans-serif";
p2.fillText("Page 2 Diagram Node", 20, 110);
pdfDoc.endPage();
const pdfPath = path.join(tmpDir, "fixture.pdf");
await fs.writeFile(pdfPath, pdfDoc.close());

const pdfProxy = await getDocumentProxy(new Uint8Array(await fs.readFile(pdfPath)));
const pdfMeta = await getMeta(pdfProxy);
const pdfExtracted = await extractText(pdfProxy, { mergePages: false });
const page2Png = await renderPageAsImage(new Uint8Array(await fs.readFile(pdfPath)), 2, { scale: 2 });
const pngOutPath = path.join(tmpDir, "page-2.png");
await fs.writeFile(pngOutPath, page2Png);

// --- B. XLSX (2 sheets, merged header, formula + cached result) ---
const wb = new ExcelJS.Workbook();
const ws = wb.addWorksheet("API_Endpoints");
ws.mergeCells("A1:B1");
ws.getCell("A1").value = "User Service";
ws.getCell("A2").value = 120;
ws.getCell("B2").value = 80;
ws.getCell("C2").value = { formula: "SUM(A2:B2)", result: 200 };
const xlsxPath = path.join(tmpDir, "fixture.xlsx");
await wb.xlsx.writeFile(xlsxPath);

const wbRead = new ExcelJS.Workbook();
await wbRead.xlsx.readFile(xlsxPath);
const wsRead = wbRead.getWorksheet("API_Endpoints");
const mergedMaster = wsRead.getCell("A1").text;
const mergedFollowerSkipped = wsRead.getCell("B1").isMerged && wsRead.getCell("B1").master !== wsRead.getCell("B1");
const formulaStr = wsRead.getCell("C2").formula;
const formulaVal = wsRead.getCell("C2").result;

// --- C. DOCX (heading + table + embedded PNG image) ---
const tinyCanvas = canvas.createCanvas(16, 16);
const tinyCtx = tinyCanvas.getContext("2d");
tinyCtx.fillStyle = "#10b981";
tinyCtx.fillRect(0, 0, 16, 16);
const tinyPng = await tinyCanvas.encode("png");

const docxZip = new JSZip();
docxZip.file("[Content_Types].xml", \`<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>\`);
docxZip.file("_rels/.rels", \`<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>\`);
docxZip.file("word/_rels/document.xml.rels", \`<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/>
</Relationships>\`);
docxZip.file("word/media/image1.png", tinyPng);
docxZip.file("word/document.xml", \`<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
            xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
            xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
            xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
  <w:body>
    <w:p><w:r><w:t>PRD 需求文档 v1</w:t></w:r></w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Field</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Type</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
    <w:p><w:r><w:drawing><wp:inline><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:blipFill><a:blip r:embed="rImg1"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>
  </w:body>
</w:document>\`);
const docxPath = path.join(tmpDir, "fixture.docx");
await fs.writeFile(docxPath, await docxZip.generateAsync({ type: "nodebuffer" }));

const extractedImgs = [];
const docxHtml = await mammoth.convertToHtml(
  { path: docxPath },
  {
    convertImage: mammoth.images.imgElement(async (img) => {
      const outImg = path.join(tmpDir, "docx-embedded.png");
      await fs.writeFile(outImg, await img.readAsBuffer());
      extractedImgs.push(outImg);
      return { src: outImg };
    }),
  },
);

// --- D. PPTX (numerical slide sorting slide2 before slide10 + speaker notes) ---
const pptxZip = new JSZip();
pptxZip.file("ppt/slides/slide10.xml", \`<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Slide Ten Conclusion</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>\`);
pptxZip.file("ppt/slides/slide2.xml", \`<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Slide Two Architecture</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>\`);
pptxZip.file("ppt/notesSlides/notesSlide2.xml", \`<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t> presenter note for slide 2 </a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>\`);
const pptxPath = path.join(tmpDir, "fixture.pptx");
await fs.writeFile(pptxPath, await pptxZip.generateAsync({ type: "nodebuffer" }));

const loadedPptx = await JSZip.loadAsync(await fs.readFile(pptxPath));
const xmlParser = new XMLParser({ ignoreAttributes: false });
const slideNums = Object.keys(loadedPptx.files)
  .map((name) => /^ppt\\/slides\\/slide(\\d+)\\.xml$/.exec(name))
  .filter(Boolean)
  .map((m) => Number(m[1]))
  .sort((a, b) => a - b);

const slidesSummary = [];
for (const n of slideNums) {
  const xmlObj = xmlParser.parse(await loadedPptx.file(\`ppt/slides/slide\${n}.xml\`).async("string"));
  const noteFile = loadedPptx.file(\`ppt/notesSlides/notesSlide\${n}.xml\`);
  const noteObj = noteFile ? xmlParser.parse(await noteFile.async("string")) : null;
  slidesSummary.push({ n, text: JSON.stringify(xmlObj), note: noteObj ? JSON.stringify(noteObj) : "" });
}

console.log(JSON.stringify({
  pdfTotalPages: pdfExtracted.totalPages,
  pdfPage1: pdfExtracted.text[0]?.trim(),
  pdfPage2: pdfExtracted.text[1]?.trim(),
  pdfMetaDefined: Boolean(pdfMeta),
  pngMagic: Buffer.from(page2Png.slice(0, 4)).toString("hex"),
  pngBytes: page2Png.byteLength,
  mergedMaster,
  mergedFollowerSkipped,
  formulaStr,
  formulaVal,
  docxHtml: docxHtml.value,
  docxExtractedImgs: extractedImgs.length,
  slideNums,
  slide0Text: slidesSummary[0]?.text,
  slide0Note: slidesSummary[0]?.note,
  slide1Text: slidesSummary[1]?.text,
}));
`;

      const { stdout } = await execFileAsync(
        process.execPath,
        ['--input-type=module', '-e', script],
        { cwd: externalRepoCwd, env: cleanEnv, timeout: 30_000 },
      );

      const result = JSON.parse(stdout.trim()) as {
        pdfTotalPages: number;
        pdfPage1: string;
        pdfPage2: string;
        pdfMetaDefined: boolean;
        pngMagic: string;
        pngBytes: number;
        mergedMaster: string;
        mergedFollowerSkipped: boolean;
        formulaStr: string;
        formulaVal: number;
        docxHtml: string;
        docxExtractedImgs: number;
        slideNums: number[];
        slide0Text: string;
        slide0Note: string;
        slide1Text: string;
      };

      expect(result.pdfTotalPages).toBe(2);
      expect(result.pdfPage1).toContain('Page 1 SpecOvO 架构概览');
      expect(result.pdfPage2).toContain('Page 2 Diagram Node');
      expect(result.pdfMetaDefined).toBe(true);
      expect(result.pngMagic).toBe('89504e47');
      expect(result.pngBytes).toBeGreaterThan(1000);

      expect(result.mergedMaster).toBe('User Service');
      expect(result.mergedFollowerSkipped).toBe(true);
      expect(result.formulaStr).toBe('SUM(A2:B2)');
      expect(result.formulaVal).toBe(200);

      expect(result.docxHtml).toContain('PRD 需求文档 v1');
      expect(result.docxHtml).toContain('<table>');
      expect(result.docxExtractedImgs).toBe(1);
      const docxImgStat = await fs.stat(path.join(artifactsTmpDir, 'docx-embedded.png'));
      expect(docxImgStat.size).toBeGreaterThan(50);

      expect(result.slideNums).toEqual([2, 10]);
      expect(result.slide0Text).toContain('Slide Two Architecture');
      expect(result.slide0Note).toContain('presenter note for slide 2');
      expect(result.slide1Text).toContain('Slide Ten Conclusion');
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
