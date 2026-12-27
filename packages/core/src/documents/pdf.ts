import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, mkdir, readdir, readFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { inflateSync } from 'node:zlib';
import type { DocumentComplexityReason, RenderedPageImage } from '../protocol/domain.js';
import { makePagePreview, type ParsedDocumentPage, type ParsedDocumentResult } from './ooxml.js';
import { DocumentValidationError } from './validate.js';

const execFileAsync = promisify(execFile);

const EXEC_TIMEOUT_MS = 30_000;
const MAX_EXEC_BUFFER = 32 * 1024 * 1024;
const MIN_SIGNIFICANT_IMAGE_DIM = 48;
const SCANNED_PAGE_MAX_NON_WS_CHARS = 80;

const MATH_FONT_RE =
  /(?:^|[-+_])(CMMI|CMSY|CMEX|CMBSY|MSAM|MSBM|CambriaMath|Cambria-Math|STIX|MTExtra|MT-Extra|MathJax|Euclid|Symbol|Asana-Math|LatinModernMath|LMMath|XITS-Math|TeXGyre.*Math|Mathematica|MathematicalPi)/i;

const MATH_UNICODE_RE =
  /[∑∏∫∬∭∮√∛∜∂∇≈≠≤≥±∓×÷∞∀∃∄∈∉⊂⊃⊆⊇∪∩∅→←↔⇒⇐⇔↦∧∨¬⊕⊗⊥∥∠△∝≡≢≅∼≃αβγδεζηθικλμνξπρστυφχψωΓΔΘΛΞΠΣΦΨΩ]/g;

export interface PdfToolCapabilities {
  pdfinfo: boolean;
  pdftotext: boolean;
  pdfimages: boolean;
  pdffonts: boolean;
  pdftoppm: boolean;
  gs: boolean;
}

let cachedCaps: PdfToolCapabilities | null = null;
let resolvedGsBin: string | null = null;

async function renameWithRetryAsync(src: string, dst: string, maxAttempts = 4): Promise<void> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await rename(src, dst);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      const retryable = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
      if (!retryable || attempt >= maxAttempts) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 30 * (1 << (attempt - 1))));
    }
  }
}

async function checkBinaryExists(bin: string): Promise<boolean> {
  try {
    await execFileAsync(bin, ['-v'], { timeout: 3_000, windowsHide: true });
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    // Some tools like `gs -v` or `pdfinfo -v` exit 0 or non-zero when printing version,
    // whereas ENOENT strictly means binary is missing.
    return code !== 'ENOENT';
  }
}

async function detectGhostscriptBinary(): Promise<string | null> {
  const candidates = process.platform === 'win32' ? ['gswin64c', 'gswin32c', 'gs'] : ['gs'];
  for (const bin of candidates) {
    if (await checkBinaryExists(bin)) {
      return bin;
    }
  }
  return null;
}

export async function detectPdfToolCapabilities(): Promise<PdfToolCapabilities> {
  if (cachedCaps) return cachedCaps;
  const [pdfinfo, pdftotext, pdfimages, pdffonts, pdftoppm, gsBin] = await Promise.all([
    checkBinaryExists('pdfinfo'),
    checkBinaryExists('pdftotext'),
    checkBinaryExists('pdfimages'),
    checkBinaryExists('pdffonts'),
    checkBinaryExists('pdftoppm'),
    detectGhostscriptBinary(),
  ]);
  resolvedGsBin = gsBin;
  cachedCaps = { pdfinfo, pdftotext, pdfimages, pdffonts, pdftoppm, gs: Boolean(gsBin) };
  return cachedCaps;
}

interface PdfInfoSummary {
  pageCount: number;
  encrypted: boolean;
  title?: string;
}

async function runPdfInfo(pdfPath: string): Promise<PdfInfoSummary> {
  try {
    const { stdout } = await execFileAsync('pdfinfo', [pdfPath], {
      timeout: EXEC_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    });
    const pagesMatch = /^Pages:\s*(\d+)/m.exec(stdout);
    const encMatch = /^Encrypted:\s*(.+)$/m.exec(stdout);
    const titleMatch = /^Title:\s*(.+)$/m.exec(stdout);
    const encVal = (encMatch?.[1] ?? '').trim().toLowerCase();
    return {
      pageCount: pagesMatch ? Math.max(1, Number(pagesMatch[1])) : 1,
      encrypted: encVal.startsWith('yes'),
      title: titleMatch?.[1]?.trim() || undefined,
    };
  } catch (err) {
    const stderr = String((err as { stderr?: string })?.stderr ?? '');
    if (/incorrect password|encrypted/i.test(stderr)) {
      throw new DocumentValidationError('encrypted', '该 PDF 文档受密码保护，请先解除密码后再上传');
    }
    if (/syntax error|couldn't find trailer|may not be a pdf|damaged|corrupt/i.test(stderr)) {
      throw new DocumentValidationError('corrupted', 'PDF 文件结构损坏或不合法，无法解析');
    }
    throw err;
  }
}

async function runPdfToText(pdfPath: string): Promise<string[]> {
  const { stdout } = await execFileAsync('pdftotext', ['-enc', 'UTF-8', pdfPath, '-'], {
    timeout: EXEC_TIMEOUT_MS,
    maxBuffer: MAX_EXEC_BUFFER,
    windowsHide: true,
  });
  // pdftotext separates pages with ASCII form-feed `\f` and appends a trailing `\f`
  const rawPages = stdout.split('\f');
  if (rawPages.length > 1 && rawPages[rawPages.length - 1] === '') {
    rawPages.pop();
  }
  return rawPages.map((p) => p.replace(/\r\n/g, '\n').trim());
}

/**
 * Uses `pdfimages -list` to detect which pages contain significant embedded raster images (>= 48x48).
 */
async function detectPdfImagesByPage(pdfPath: string): Promise<Map<number, number>> {
  const imageCountByPage = new Map<number, number>();
  try {
    const { stdout } = await execFileAsync('pdfimages', ['-list', pdfPath], {
      timeout: EXEC_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    const lines = stdout.split('\n');
    for (const line of lines) {
      // Format: page num type width height color comp bpc enc interp object ID ...
      const m = /^\s*(\d+)\s+\d+\s+(image|smask|stencil)\s+(\d+)\s+(\d+)\b/i.exec(line);
      if (!m) continue;
      const page = Number(m[1]);
      const kind = m[2]!.toLowerCase();
      const width = Number(m[3]);
      const height = Number(m[4]);
      if (kind === 'smask') continue;
      if (width >= MIN_SIGNIFICANT_IMAGE_DIM && height >= MIN_SIGNIFICANT_IMAGE_DIM) {
        imageCountByPage.set(page, (imageCountByPage.get(page) ?? 0) + 1);
      }
    }
  } catch {
    // Non-fatal: complexity detection degrades gracefully
  }
  return imageCountByPage;
}

async function detectPdfMathFonts(pdfPath: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('pdffonts', [pdfPath], {
      timeout: EXEC_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
    return MATH_FONT_RE.test(stdout);
  } catch {
    return false;
  }
}

/**
 * Heuristic per-page complexity analysis on extracted text + image/font signals.
 */
export function analyzePageTextComplexity(
  pageText: string,
  options: {
    imageCount?: number;
    documentHasMathFonts?: boolean;
    hasVectorDrawings?: boolean;
  }
): DocumentComplexityReason[] {
  const reasons = new Set<DocumentComplexityReason>();
  const nonWsLen = pageText.replace(/\s+/g, '').length;
  const imageCount = options.imageCount ?? 0;

  if (imageCount > 0) {
    reasons.add('images');
    if (nonWsLen < SCANNED_PAGE_MAX_NON_WS_CHARS) {
      reasons.add('scanned');
    }
  } else if (nonWsLen === 0) {
    // Empty text layer on a PDF page often indicates scanned / vector-outlined content
    reasons.add('scanned');
  }

  // Math signals: Unicode math symbols OR (document math fonts + equation-like line structure)
  const mathMatches = pageText.match(MATH_UNICODE_RE);
  const mathSymbolCount = mathMatches ? mathMatches.length : 0;
  const hasEquationNumbering = /(?:^|\s)\(\d+(?:\.\d+)?\)\s*$/m.test(pageText);
  const lines = pageText.split('\n').map((l) => l.trim()).filter(Boolean);
  const shortSymbolLines = lines.filter(
    (l) => l.length <= 16 && /[=+\-*/^_∑∫√∂∇≤≥≠±∞()]/.test(l)
  ).length;
  const hasFormulaOperators =
    /[=<>≤≥≈≠].*[+\-*/^_]|[∑∫√∂∇]/.test(pageText) ||
    /\b(?:lim|sin|cos|tan|log|ln|exp|det|argmax|argmin|max|min)\s*[_(]/.test(pageText);

  if (
    mathSymbolCount >= 3 ||
    (options.documentHasMathFonts && (mathSymbolCount >= 1 || shortSymbolLines >= 4 || hasFormulaOperators)) ||
    (shortSymbolLines >= 6 && hasEquationNumbering)
  ) {
    reasons.add('math');
  }

  if (options.hasVectorDrawings) {
    reasons.add('diagrams');
  }

  // Dense multi-column / tabular structure detection
  const tabularLines = pageText
    .split('\n')
    .filter((l) => (l.match(/\S\s{3,}\S/g)?.length ?? 0) >= 2).length;
  if (tabularLines >= 6) {
    reasons.add('tables');
  }

  return Array.from(reasons);
}

/**
 * Pure-Node fallback PDF parser when Poppler binaries are unavailable.
 * Validates `/Encrypt`, counts `/Type /Page` objects, and extracts basic text from uncompressed or FlateDecode streams.
 */
export function parsePdfFallbackPureNode(buffer: Buffer): ParsedDocumentResult {
  const latin1 = buffer.toString('latin1');
  if (/\/Encrypt\s+(\d+\s+\d+\s+R|<<)/.test(latin1)) {
    throw new DocumentValidationError('encrypted', '该 PDF 文档受密码保护，请先解除密码后再上传');
  }

  const pageMatches = latin1.match(/\/Type\s*\/Page\b(?!s)/g);
  const pageCount = Math.max(1, pageMatches ? pageMatches.length : 1);
  const hasImages = /\/Subtype\s*\/Image\b/.test(latin1);
  const hasMathFonts = MATH_FONT_RE.test(latin1);

  // Extract readable literal text strings inside `BT ... ET` blocks from raw or FlateDecode streams
  const extractedChunks: string[] = [];
  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let sm: RegExpExecArray | null;
  let totalInflatedBytes = 0;
  const MAX_STREAM_INFLATE_BYTES = 16 * 1024 * 1024;
  const MAX_TOTAL_PDF_INFLATE_BYTES = 48 * 1024 * 1024;

  while ((sm = streamRe.exec(latin1)) !== null && extractedChunks.length < 200) {
    // Inspect preceding object dictionary to skip binary image streams and non-Flate streams
    const dictStart = Math.max(0, sm.index - 512);
    const precedingDict = latin1.slice(dictStart, sm.index);
    if (/\/Subtype\s*\/Image\b/.test(precedingDict)) {
      continue;
    }

    let content = sm[1]!;
    const isFlate = /\/Filter\s*(?:\[[^\]]*\/FlateDecode|\/FlateDecode)\b/.test(precedingDict) || !/\/Filter\b/.test(precedingDict);
    if (isFlate && totalInflatedBytes < MAX_TOTAL_PDF_INFLATE_BYTES) {
      const rawStream = Buffer.from(sm[1]!, 'latin1');
      try {
        const inflated = inflateSync(rawStream, { maxOutputLength: MAX_STREAM_INFLATE_BYTES });
        totalInflatedBytes += inflated.length;
        content = inflated.toString('latin1');
      } catch {
        // Not Flate-compressed or exceeded safety limit; treat raw stream directly if small
      }
    }

    const btRe = /BT\b([\s\S]*?)\bET/g;
    let bm: RegExpExecArray | null;
    while ((bm = btRe.exec(content)) !== null) {
      const block = bm[1]!;
      const litRe = /\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*(?:Tj|'|")/g;
      let lm: RegExpExecArray | null;
      const lineParts: string[] = [];
      while ((lm = litRe.exec(block)) !== null) {
        const unescaped = lm[1]!
          .replace(/\\n/g, '\n')
          .replace(/\\r/g, '\r')
          .replace(/\\t/g, '\t')
          .replace(/\\\(/g, '(')
          .replace(/\\\)/g, ')')
          .replace(/\\\\/g, '\\');
        lineParts.push(unescaped);
      }
      if (lineParts.length > 0) {
        extractedChunks.push(lineParts.join(' '));
      }
    }
  }

  const MAX_PDF_PAGES = 500;
  const cappedPageCount = Math.min(pageCount, MAX_PDF_PAGES);
  const fullText = extractedChunks.join('\n').trim();
  const pages: ParsedDocumentPage[] = [];
  for (let p = 1; p <= cappedPageCount; p++) {
    const text = p === 1 ? fullText : '';
    const reasons = analyzePageTextComplexity(text, {
      imageCount: hasImages ? 1 : 0,
      documentHasMathFonts: hasMathFonts,
    });
    pages.push({
      pageNumber: p,
      text,
      charCount: text.length,
      hasComplexLayout: reasons.length > 0,
      complexityReasons: reasons,
      preview: makePagePreview(text),
    });
  }

  return {
    format: 'pdf',
    pageCount: cappedPageCount,
    totalChars: pages.reduce((sum, p) => sum + p.charCount, 0),
    pages,
    canRenderPageImages: false,
    note:
      pageCount > MAX_PDF_PAGES
        ? `未检测到本地 Poppler 工具，已使用内置基础 PDF 解析器（已截断至前 ${MAX_PDF_PAGES} 页）`
        : '未检测到本地 Poppler 工具，已使用内置基础 PDF 解析器（复杂版面视觉渲染不可用）',
  };
}

/**
 * Parses a validated PDF file on disk using Poppler (`pdfinfo`, `pdftotext`, `pdfimages`, `pdffonts`)
 * with automatic fallback to pure-Node parser.
 */
export async function parsePdfFile(pdfPath: string, buffer: Buffer): Promise<ParsedDocumentResult> {
  const caps = await detectPdfToolCapabilities();

  if (!caps.pdfinfo || !caps.pdftotext) {
    return parsePdfFallbackPureNode(buffer);
  }

  const info = await runPdfInfo(pdfPath);
  // Note: some PDFs are marked "Encrypted: yes (print:yes ...)" with empty user password (readable by pdftotext).
  // Attempt pdftotext first; if it fails with password error, throw DocumentValidationError('encrypted').
  let pageTexts: string[];
  try {
    pageTexts = await runPdfToText(pdfPath);
  } catch (err) {
    const stderr = String((err as { stderr?: string })?.stderr ?? '');
    if (info.encrypted || /password|encrypted/i.test(stderr)) {
      throw new DocumentValidationError('encrypted', '该 PDF 文档受密码保护，请先解除密码后再上传');
    }
    throw new DocumentValidationError('corrupted', 'PDF 文本解析失败，文件可能已损坏');
  }

  const [imageCountByPage, documentHasMathFonts] = await Promise.all([
    caps.pdfimages ? detectPdfImagesByPage(pdfPath) : Promise.resolve(new Map<number, number>()),
    caps.pdffonts ? detectPdfMathFonts(pdfPath) : Promise.resolve(false),
  ]);

  const MAX_PDF_PAGES = 500;
  const rawPageCount = Math.max(info.pageCount, pageTexts.length, 1);
  const pageCount = Math.min(rawPageCount, MAX_PDF_PAGES);
  const pages: ParsedDocumentPage[] = [];

  for (let i = 0; i < pageCount; i++) {
    const pageNumber = i + 1;
    const text = pageTexts[i] ?? '';
    const imageCount = imageCountByPage.get(pageNumber) ?? 0;
    const reasons = analyzePageTextComplexity(text, {
      imageCount,
      documentHasMathFonts,
    });
    pages.push({
      pageNumber,
      text,
      charCount: text.length,
      hasComplexLayout: reasons.length > 0,
      complexityReasons: reasons,
      preview: makePagePreview(text),
    });
  }

  return {
    format: 'pdf',
    pageCount,
    totalChars: pages.reduce((sum, p) => sum + p.charCount, 0),
    pages,
    canRenderPageImages: caps.pdftoppm || caps.gs,
  };
}

/**
 * Groups sorted 1-based page numbers into contiguous inclusive `[start, end]` ranges
 * so `pdftoppm` can parse the PDF document structure once per range instead of once per page.
 */
export function groupContiguousPages(sortedPages: readonly number[]): Array<[number, number]> {
  if (sortedPages.length === 0) return [];
  const ranges: Array<[number, number]> = [];
  let start = sortedPages[0]!;
  let prev = start;
  for (let i = 1; i < sortedPages.length; i++) {
    const cur = sortedPages[i]!;
    if (cur === prev + 1) {
      prev = cur;
    } else {
      ranges.push([start, prev]);
      start = cur;
      prev = cur;
    }
  }
  ranges.push([start, prev]);
  return ranges;
}

async function fileExistsAsync(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

interface InFlightRenderEntry {
  promise: Promise<void>;
  controller: AbortController;
  waiters: number;
}

const inFlightRangeRenders = new Map<string, InFlightRenderEntry>();

function awaitWithSignal(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

/**
 * Renders specific 1-based PDF pages into JPEG Data URLs (max 1536px edge, quality 82)
 * with on-disk caching under `cacheDir`, contiguous-range batching, async I/O, and ref-counted abort support.
 */
export async function renderPdfPagesToImages(params: {
  pdfPath: string;
  cacheDir: string;
  pageNumbers: number[];
  docName: string;
  signal?: AbortSignal;
}): Promise<RenderedPageImage[]> {
  const { pdfPath, cacheDir, docName, signal } = params;
  if (signal?.aborted) return [];

  const uniquePages = Array.from(new Set(params.pageNumbers.filter((n) => Number.isInteger(n) && n >= 1))).sort(
    (a, b) => a - b
  );
  if (uniquePages.length === 0) return [];

  const caps = await detectPdfToolCapabilities();
  if (!caps.pdftoppm && !caps.gs) return [];

  await mkdir(cacheDir, { recursive: true });

  // Identify which pages are missing from on-disk cache
  const cacheChecks = await Promise.all(
    uniquePages.map(async (pageNum) => ({
      pageNum,
      cached: await fileExistsAsync(join(cacheDir, `page-${pageNum}.jpg`)),
    }))
  );
  const missingPages = cacheChecks.filter((c) => !c.cached).map((c) => c.pageNum);

  if (missingPages.length > 0 && !signal?.aborted) {
    const ranges = groupContiguousPages(missingPages);
    for (const [startPage, endPage] of ranges) {
      if (signal?.aborted) break;
      const key = `${cacheDir}::${startPage}-${endPage}`;
      let entry = inFlightRangeRenders.get(key);
      if (!entry) {
        const jobController = new AbortController();
        const jobPromise = (async () => {
          if (caps.pdftoppm) {
            const batchTag = `tmp-b${randomUUID().slice(0, 8)}`;
            const prefix = join(cacheDir, batchTag);
            try {
              await execFileAsync(
                'pdftoppm',
                [
                  '-jpeg',
                  '-jpegopt',
                  'quality=82',
                  '-scale-to',
                  '1536',
                  '-f',
                  String(startPage),
                  '-l',
                  String(endPage),
                  pdfPath,
                  prefix,
                ],
                { timeout: EXEC_TIMEOUT_MS, signal: jobController.signal, windowsHide: true }
              );
              // pdftoppm outputs `<prefix>-<zeroPaddedPageNum>.jpg`
              const entries = await readdir(cacheDir);
              const matcher = new RegExp(`^${batchTag}-0*(\\d+)\\.jpg$`);
              for (const dirEntry of entries) {
                const m = matcher.exec(dirEntry);
                if (!m) continue;
                const renderedPage = Number(m[1]);
                const src = join(cacheDir, dirEntry);
                const dst = join(cacheDir, `page-${renderedPage}.jpg`);
                try {
                  await renameWithRetryAsync(src, dst);
                } catch {
                  // Ignore concurrent rename race; remove stray temp file if dst already exists
                  await unlink(src).catch(() => {});
                }
              }
            } catch (err) {
              // Clean up any partial temp files on error or abort
              const entries = await readdir(cacheDir).catch(() => [] as string[]);
              for (const dirEntry of entries) {
                if (dirEntry.startsWith(`${batchTag}-`)) {
                  await unlink(join(cacheDir, dirEntry)).catch(() => {});
                }
              }
              if (jobController.signal.aborted) return;
              throw err;
            }
          } else if (caps.gs) {
            const gsBin = resolvedGsBin ?? 'gs';
            for (let pageNum = startPage; pageNum <= endPage; pageNum++) {
              if (jobController.signal.aborted) break;
              const cachedJpg = join(cacheDir, `page-${pageNum}.jpg`);
              const tmpJpg = join(cacheDir, `tmp-gs-${randomUUID().slice(0, 8)}-p${pageNum}.jpg`);
              try {
                await execFileAsync(
                  gsBin,
                  [
                    '-q',
                    '-dNOPAUSE',
                    '-dBATCH',
                    '-sDEVICE=jpeg',
                    '-dJPEGQ=82',
                    '-r144',
                    `-dFirstPage=${pageNum}`,
                    `-dLastPage=${pageNum}`,
                    `-sOutputFile=${tmpJpg}`,
                    pdfPath,
                  ],
                  { timeout: EXEC_TIMEOUT_MS, signal: jobController.signal, windowsHide: true }
                );
                await renameWithRetryAsync(tmpJpg, cachedJpg).catch(() => unlink(tmpJpg).catch(() => {}));
              } catch (err) {
                await unlink(tmpJpg).catch(() => {});
                if (jobController.signal.aborted) break;
                throw err;
              }
            }
          }
        })().finally(() => {
          inFlightRangeRenders.delete(key);
        });
        entry = { promise: jobPromise, controller: jobController, waiters: 0 };
        inFlightRangeRenders.set(key, entry);
      }

      entry.waiters += 1;
      let released = false;
      const releaseWaiter = (wasAborted: boolean) => {
        if (released || !entry) return;
        released = true;
        entry.waiters = Math.max(0, entry.waiters - 1);
        if (wasAborted && entry.waiters === 0) {
          entry.controller.abort();
        }
      };
      const onCallerAbort = () => releaseWaiter(true);
      signal?.addEventListener('abort', onCallerAbort, { once: true });
      try {
        await awaitWithSignal(entry.promise, signal);
      } catch (err) {
        if (signal?.aborted) {
          releaseWaiter(true);
          return [];
        }
        throw err;
      } finally {
        signal?.removeEventListener('abort', onCallerAbort);
        releaseWaiter(false);
      }
    }
  }

  if (signal?.aborted) return [];

  const results: RenderedPageImage[] = [];
  for (const pageNum of uniquePages) {
    const cachedJpg = join(cacheDir, `page-${pageNum}.jpg`);
    try {
      const buf = await readFile(cachedJpg);
      results.push({
        pageNumber: pageNum,
        mimeType: 'image/jpeg',
        dataUrl: `data:image/jpeg;base64,${buf.toString('base64')}`,
        label: `${docName} 第 ${pageNum} 页`,
      });
    } catch {
      // Skip missing page render
    }
  }

  return results;
}
