import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ommlToTextAndMathMl, parseDocxArchive, parsePptxArchive, parseXlsxArchive } from './ooxml.js';
import { analyzePageTextComplexity, detectPdfToolCapabilities, groupContiguousPages } from './pdf.js';
import { LocalDocumentStore } from './service.js';
import { DocumentValidationError, validateDocumentBuffer } from './validate.js';
import { parseZipArchive, readZipEntryBuffer, ZipValidationError } from './zip.js';

/** Minimal valid 1x1 PNG buffer for testing embedded images & spoofed file detection. */
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

/** Builds a valid standards-compliant ZIP buffer in memory (zero external deps). */
function buildZip(files: Record<string, string | Buffer>, compress = true): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf-8');
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf-8');
    const method = compress ? 8 : 0;
    const data = compress ? deflateRawSync(raw) : raw;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + data.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

/** Builds a valid multi-page PDF 1.4 buffer with accurate xref offsets. */
function buildMinimalPdf(pageTexts: string[]): Buffer {
  const objects: string[] = [];
  const pageObjNums: number[] = [];

  // 1: Catalog, 2: Pages, 3: Helvetica Font
  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  const pagesPlaceholderIdx = objects.length;
  objects.push('');
  objects.push('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n');

  let nextId = 4;
  for (const text of pageTexts) {
    const pageId = nextId++;
    const contentId = nextId++;
    pageObjNums.push(pageId);

    const escaped = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
    const streamBody = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET\n`;
    objects.push(
      `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`
    );
    objects.push(
      `${contentId} 0 obj\n<< /Length ${Buffer.byteLength(streamBody, 'latin1')} >>\nstream\n${streamBody}endstream\nendobj\n`
    );
  }

  const kids = pageObjNums.map((id) => `${id} 0 R`).join(' ');
  objects[pagesPlaceholderIdx] = `2 0 obj\n<< /Type /Pages /Count ${pageObjNums.length} /Kids [ ${kids} ] >>\nendobj\n`;

  const chunks: string[] = ['%PDF-1.4\n'];
  const offsets: number[] = [0];
  let byteOffset = Buffer.byteLength(chunks[0]!, 'latin1');

  for (const obj of objects) {
    offsets.push(byteOffset);
    chunks.push(obj);
    byteOffset += Buffer.byteLength(obj, 'latin1');
  }

  const xrefOffset = byteOffset;
  chunks.push(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`);
  for (let i = 1; i < offsets.length; i++) {
    chunks.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  chunks.push(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);

  return Buffer.from(chunks.join(''), 'latin1');
}

function buildSampleDocx(options?: { pageCount?: number; includeMath?: boolean; includeImage?: boolean }): Buffer {
  const pageCount = options?.pageCount ?? 1;
  const paragraphs: string[] = [];

  for (let p = 1; p <= pageCount; p++) {
    if (p > 1) {
      paragraphs.push('<w:p><w:r><w:br w:type="page"/></w:r></w:p>');
    }
    paragraphs.push(
      `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Chapter ${p}: Analysis</w:t></w:r></w:p>`
    );
    paragraphs.push(
      `<w:p><w:r><w:t>Page ${p} discusses eigenvalue decomposition and Quiet Agent architecture.</w:t></w:r></w:p>`
    );
    if (options?.includeMath && p === 1) {
      paragraphs.push(
        `<w:p><m:oMathPara><m:oMath><m:f><m:num><m:r><m:t>a</m:t></m:r></m:num><m:den><m:sSup><m:e><m:r><m:t>x</m:t></m:r></m:e><m:sup><m:r><m:t>2</m:t></m:r></m:sup></m:sSup></m:den></m:f></m:oMath></m:oMathPara></w:p>`
      );
    }
    if (options?.includeImage && p === 1) {
      paragraphs.push(
        '<w:p><w:r><w:drawing><a:blip r:embed="rIdImg1"/></w:drawing></w:r></w:p>'
      );
    }
  }

  const files: Record<string, string | Buffer> = {
    '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
    'word/document.xml': `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${paragraphs.join('')}</w:body></w:document>`,
    'word/_rels/document.xml.rels': `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${
      options?.includeImage
        ? '<Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/fig1.png"/>'
        : ''
    }</Relationships>`,
  };
  if (options?.includeImage) {
    files['word/media/fig1.png'] = TINY_PNG;
  }
  return buildZip(files);
}

describe('document format validation & legitimacy checks', () => {
  it('rejects empty files, spoofed extensions, legacy OLE2, truncated PDFs, and non-OOXML ZIPs', () => {
    expect(() => validateDocumentBuffer(Buffer.alloc(0), 'empty.pdf')).toThrowError(DocumentValidationError);

    // PNG renamed to .pdf
    try {
      validateDocumentBuffer(TINY_PNG, 'fake.pdf');
      expect.unreachable('should reject PNG disguised as PDF');
    } catch (err) {
      expect(err).toBeInstanceOf(DocumentValidationError);
      expect((err as DocumentValidationError).code).toBe('format_mismatch');
      expect((err as Error).message).toContain('PNG');
    }

    // Plain text renamed to .docx
    expect(() => validateDocumentBuffer(Buffer.from('hello world'), 'notes.docx')).toThrowError(
      /并非合法的 DOCX/
    );

    // Legacy OLE2 .doc binary header
    const ole2 = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00]);
    expect(() => validateDocumentBuffer(ole2, 'legacy.doc')).toThrowError(/旧版二进制 Office/);
    expect(() => validateDocumentBuffer(ole2, 'renamed.docx')).toThrowError(/旧版二进制 Office/);

    // Truncated PDF missing %%EOF
    expect(() =>
      validateDocumentBuffer(Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n'), 'broken.pdf')
    ).toThrowError(/%%EOF/);

    // Plain ZIP missing word/document.xml
    const plainZip = buildZip({ 'readme.txt': 'not a docx' });
    expect(() => validateDocumentBuffer(plainZip, 'archive.docx')).toThrowError(/普通 ZIP/);

    // Path traversal inside ZIP
    const evilZip = buildZip({ '../evil.txt': 'pwn' });
    expect(() => validateDocumentBuffer(evilZip, 'evil.docx')).toThrowError(/非法路径/);
  });

  it('accepts legitimate PDF and DOCX buffers', () => {
    const pdf = buildMinimalPdf(['Hello PDF world']);
    const validatedPdf = validateDocumentBuffer(pdf, 'valid.pdf');
    expect(validatedPdf.format).toBe('pdf');

    const docx = buildSampleDocx();
    const validatedDocx = validateDocumentBuffer(docx, 'valid.docx');
    expect(validatedDocx.format).toBe('docx');
    expect(validatedDocx.zipArchive).toBeDefined();
  });
});

describe('OOXML parsing, OMML math conversion & complexity analysis', () => {
  it('converts OMML fractions & superscripts to readable text and MathML', () => {
    const omml =
      '<m:oMath><m:f><m:num><m:r><m:t>1</m:t></m:r></m:num><m:den><m:sSup><m:e><m:r><m:t>x</m:t></m:r></m:e><m:sup><m:r><m:t>2</m:t></m:r></m:sup></m:sSup></m:den></m:f></m:oMath>';
    const { text, mathml } = ommlToTextAndMathMl(omml);
    expect(text).toBe('(1)/(x^(2))');
    expect(mathml).toContain('<mfrac>');
    expect(mathml).toContain('<msup>');
  });

  it('parses DOCX with headings, OMML equations, embedded images, and flags complexity', () => {
    const buf = buildSampleDocx({ pageCount: 2, includeMath: true, includeImage: true });
    const parsed = parseDocxArchive(parseZipArchive(buf), 'paper.docx');
    expect(parsed.pageCount).toBe(2);
    expect(parsed.pages[0]?.text).toContain('# Chapter 1: Analysis');
    expect(parsed.pages[0]?.text).toContain('[公式:');
    expect(parsed.pages[0]?.complexityReasons).toContain('math');
    expect(parsed.pages[0]?.complexityReasons).toContain('images');
    expect(parsed.pages[0]?.embeddedImages?.length).toBe(1);
    expect(parsed.pages[0]?.renderHtml).toContain('<mfrac>');
    expect(parsed.pages[1]?.hasComplexLayout).toBe(false);
  });

  it('parses PPTX slides and XLSX worksheets cleanly', () => {
    const pptx = buildZip({
      '[Content_Types].xml': '<Types/>',
      'ppt/presentation.xml': '<p:presentation/>',
      'ppt/slides/slide1.xml': '<p:sld><a:p><a:r><a:t>Q4 Roadmap</a:t></a:r></a:p><a:p><a:r><a:t>Launch local PDF parser</a:t></a:r></a:p></p:sld>',
    });
    const pRes = parsePptxArchive(parseZipArchive(pptx), 'deck.pptx');
    expect(pRes.pageCount).toBe(1);
    expect(pRes.pages[0]?.text).toContain('Q4 Roadmap');

    const xlsx = buildZip({
      '[Content_Types].xml': '<Types/>',
      'xl/workbook.xml': '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Metrics" r:id="rId1"/></sheets></workbook>',
      'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
      'xl/sharedStrings.xml': '<sst><si><t>Model</t></si><si><t>Latency</t></si><si><t>Gemini</t></si></sst>',
      'xl/worksheets/sheet1.xml':
        '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>120</v></c></row></sheetData></worksheet>',
    });
    const xRes = parseXlsxArchive(parseZipArchive(xlsx), 'metrics.xlsx');
    expect(xRes.pageCount).toBe(1);
    expect(xRes.pages[0]?.text).toContain('| Model | Latency |');
    expect(xRes.pages[0]?.text).toContain('| Gemini | 120 |');
  });

  it('detects PDF scanned pages and mathematical symbols per page', () => {
    expect(analyzePageTextComplexity('', { imageCount: 1 })).toEqual(['images', 'scanned']);
    expect(analyzePageTextComplexity('∑ ∫ √ ∂ α + β = γ', {})).toContain('math');
    expect(analyzePageTextComplexity('Simple plain prose without formulas.', {})).toEqual([]);
  });
});

describe('LocalDocumentStore context budgeting, on-demand reading & PDF rendering', () => {
  let tempDir: string;
  let store: LocalDocumentStore;

  beforeAll(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'quiet-agent-docs-test-'));
    store = new LocalDocumentStore(tempDir, {
      htmlRenderer: async () => ({
        mimeType: 'image/jpeg',
        dataUrl: `data:image/jpeg;base64,${TINY_PNG.toString('base64')}`,
      }),
    });
  });

  afterAll(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('inlines small complex DOCX and renders complex page images when vision is preferred', async () => {
    const docx = buildSampleDocx({ pageCount: 2, includeMath: true, includeImage: true });
    const { attachment } = await store.ingestDocument({
      fileName: 'small-math.docx',
      bytes: docx,
      preferVision: true,
    });

    expect(attachment.kind).toBe('document');
    expect(attachment.documentMeta?.pagedMode).toBe(false);
    expect(attachment.documentMeta?.pageCount).toBe(2);
    expect(attachment.documentMeta?.complexPages).toEqual([1]);
    expect(attachment.pageImages?.length).toBe(1);
    expect(attachment.pageImages?.[0]?.pageNumber).toBe(1);
  });

  it('switches large documents (>6 pages) to paged mode and reads/searches pages on demand with strict caps', async () => {
    const largeDocx = buildSampleDocx({ pageCount: 12, includeMath: true });
    const { attachment } = await store.ingestDocument({
      fileName: 'large-spec.docx',
      bytes: largeDocx,
      preferVision: true,
    });

    const docId = attachment.documentMeta!.docId;
    expect(attachment.documentMeta?.pagedMode).toBe(true);
    expect(attachment.pageImages).toBeUndefined();
    expect(attachment.textContent).toContain('按需分页模式');
    expect(attachment.textContent).toContain(docId);

    // Search locates Chapter 9 cleanly
    const searchRes = store.searchDocument({
      docIdOrName: docId,
      query: 'Chapter 9',
      allowedDocIds: [docId],
    });
    expect(searchRes.isError).toBe(false);
    expect(searchRes.outputText).toContain('第 9 页');

    // Requesting 12 pages in text mode is capped at 8 pages to protect context
    const textRead = await store.readPages({
      docIdOrName: docId,
      startPage: 1,
      endPage: 12,
      mode: 'text',
      supportsVision: true,
      allowedDocIds: [docId],
    });
    expect(textRead.isError).toBe(false);
    expect(textRead.outputText).toContain('自动限制为第 1–8 页');
    expect(textRead.images).toBeUndefined();

    // Auto mode on page 1 (which has math) renders 1 vision page when supportsVision=true
    const autoVision = await store.readPages({
      docIdOrName: docId,
      startPage: 1,
      endPage: 2,
      mode: 'auto',
      supportsVision: true,
      allowedDocIds: [docId],
    });
    expect(autoVision.images?.length).toBe(1);

    // Non-vision model degrades gracefully without returning image payloads
    const autoNoVision = await store.readPages({
      docIdOrName: docId,
      startPage: 1,
      endPage: 2,
      mode: 'auto',
      supportsVision: false,
      allowedDocIds: [docId],
    });
    expect(autoNoVision.images).toBeUndefined();
    expect(autoNoVision.outputText).toContain('未启用视觉能力');

    // Rejects unauthorized docId not attached to the conversation
    const denied = await store.readPages({
      docIdOrName: docId,
      startPage: 1,
      supportsVision: true,
      allowedDocIds: ['doc_other'],
    });
    expect(denied.isError).toBe(true);

    // Rejects access when allowedDocIds is an empty array (conversation with zero attachments)
    const deniedEmpty = await store.readPages({
      docIdOrName: docId,
      startPage: 1,
      supportsVision: true,
      allowedDocIds: [],
    });
    expect(deniedEmpty.isError).toBe(true);
  });

  it('parses a real multi-page PDF and renders pages via Poppler when installed', async () => {
    const pdfBuf = buildMinimalPdf([
      'Quiet Agent Page One Overview',
      'Page Two Formula Check',
      'Page Three Conclusion',
    ]);
    const { attachment } = await store.ingestDocument({
      fileName: 'sample.pdf',
      bytes: pdfBuf,
      preferVision: true,
    });

    expect(attachment.documentMeta?.format).toBe('pdf');
    expect(attachment.documentMeta?.pageCount).toBe(3);
    expect(attachment.textContent).toContain('Quiet Agent Page One Overview');

    const caps = await detectPdfToolCapabilities();
    if (caps.pdftoppm) {
      const visionRes = await store.readPages({
        docIdOrName: attachment.documentMeta!.docId,
        startPage: 1,
        endPage: 5, // capped at 3 pages in vision mode
        mode: 'vision',
        supportsVision: true,
        allowedDocIds: [attachment.documentMeta!.docId],
      });
      expect(visionRes.isError).toBe(false);
      expect(visionRes.images?.length).toBe(3);
      expect(visionRes.images?.[0]?.dataUrl.startsWith('data:image/jpeg;base64,')).toBe(true);

      // Second read of overlapping pages should hit on-disk cache cleanly
      const cachedRes = await store.readPages({
        docIdOrName: attachment.documentMeta!.docId,
        startPage: 2,
        endPage: 3,
        mode: 'vision',
        supportsVision: true,
        allowedDocIds: [attachment.documentMeta!.docId],
      });
      expect(cachedRes.isError).toBe(false);
      expect(cachedRes.images?.length).toBe(2);

      // Aborted signal short-circuits rendering cleanly without throwing
      const aborted = new AbortController();
      aborted.abort();
      const abortedRes = await store.readPages({
        docIdOrName: attachment.documentMeta!.docId,
        startPage: 1,
        endPage: 2,
        mode: 'vision',
        supportsVision: true,
        allowedDocIds: [attachment.documentMeta!.docId],
        signal: aborted.signal,
      });
      expect(abortedRes.isError).toBe(false);
      expect(abortedRes.images).toBeUndefined();
    }
  });

  it('groups contiguous page numbers into minimal batch ranges for pdftoppm', () => {
    expect(groupContiguousPages([])).toEqual([]);
    expect(groupContiguousPages([4])).toEqual([[4, 4]]);
    expect(groupContiguousPages([1, 2, 3])).toEqual([[1, 3]]);
    expect(groupContiguousPages([1, 2, 5, 7, 8, 9])).toEqual([
      [1, 2],
      [5, 5],
      [7, 9],
    ]);
  });

  it('safely handles out-of-range numeric XML entities without RangeError and caps cumulative ZIP inflated bytes', () => {
    const docxZip = buildZip({
      'word/document.xml':
        '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Before &#9999999; &#x110000; &#x4E2D; After</w:t></w:r></w:p></w:body></w:document>',
    });
    const parsedDocx = parseDocxArchive(parseZipArchive(docxZip), 'entities.docx');
    expect(parsedDocx.pageCount).toBe(1);
    expect(parsedDocx.pages[0]?.text).toContain('中');
    expect(parsedDocx.pages[0]?.text).toContain('After');

    // Spoof declared uncompressedSize in Central Directory to bypass header check and hit actualTotalInflatedBytes guard
    const chunkPayload = Buffer.alloc(21 * 1024 * 1024, 0x41);
    const spoofedZip = buildZip({ 'blob.bin': chunkPayload }, false);
    const cdOffset = spoofedZip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    expect(cdOffset).toBeGreaterThan(0);
    // Patch Central Directory uncompressedSize (offset +24) to a small declared value (100 bytes)
    spoofedZip.writeUInt32LE(100, cdOffset + 24);

    const archive = parseZipArchive(spoofedZip);
    // 3 reads = 63 MB (< 80 MB) succeed; 4th read = 84 MB (> 80 MB) throws ZipValidationError
    for (let i = 0; i < 3; i++) {
      expect(readZipEntryBuffer(archive, 'blob.bin')?.length).toBe(21 * 1024 * 1024);
    }
    expect(() => readZipEntryBuffer(archive, 'blob.bin')).toThrow(ZipValidationError);
  });
});
