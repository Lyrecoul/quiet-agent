import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { access, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { estimateTextTokens } from '../context/compaction.js';
import type {
  AttachmentItem,
  DocumentAttachmentMeta,
  DocumentComplexityReason,
  DocumentFormat,
  DocumentPageSummary,
  RenderedPageImage,
} from '../protocol/domain.js';
import type { ToolResultImage } from '../protocol/items.js';
import {
  parseDocxArchive,
  parsePptxArchive,
  parseXlsxArchive,
  type ParsedDocumentPage,
  type ParsedDocumentResult,
} from './ooxml.js';
import { parsePdfFile, renderPdfPagesToImages } from './pdf.js';
import { formatComplexityReasons } from './tools.js';
import { DocumentValidationError, validateDocumentBuffer } from './validate.js';

const execFileAsync = promisify(execFile);

/** Context-budget thresholds to prevent large documents from overflowing model context. */
export const MAX_INLINE_DOCUMENT_PAGES = 6;
export const MAX_INLINE_DOCUMENT_CHARS = 18_000;
export const MAX_INLINE_VISION_PAGES = 3;
export const MAX_TOOL_TEXT_PAGES_PER_CALL = 8;
export const MAX_TOOL_VISION_PAGES_PER_CALL = 3;
export const MAX_TOOL_TEXT_CHARS_PER_CALL = 24_000;
const INDEX_EXCERPT_CHAR_BUDGET = 3_200;
const INDEX_SUMMARY_MAX_PAGES = 60;
const TOKENS_PER_RENDERED_PAGE = 1_100;

export type HtmlToImageRenderer = (html: string) => Promise<{ mimeType: string; dataUrl: string } | null>;

interface PersistedDocumentIndex {
  docId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  format: DocumentFormat;
  createdAt: string;
  originalFile: string;
  convertedPdfFile?: string;
  pageCount: number;
  totalChars: number;
  canRenderPageImages: boolean;
  note?: string;
  pages: ParsedDocumentPage[];
}

export interface IngestDocumentOptions {
  fileName: string;
  mimeType?: string;
  bytes: Buffer | Uint8Array;
  preferVision?: boolean;
}

export interface IngestDocumentOutcome {
  attachment: AttachmentItem;
  warning?: string;
}

export interface ReadPagesRequest {
  docIdOrName: string;
  startPage: number;
  endPage?: number;
  mode?: 'auto' | 'text' | 'vision';
  supportsVision: boolean;
  allowedDocIds?: readonly string[];
  signal?: AbortSignal;
}

export interface ReadPagesOutcome {
  outputText: string;
  images?: ToolResultImage[];
  summaryLabel: string;
  isError: boolean;
}

export interface SearchDocumentRequest {
  docIdOrName: string;
  query: string;
  allowedDocIds?: readonly string[];
}

export interface SearchDocumentOutcome {
  outputText: string;
  summaryLabel: string;
  isError: boolean;
}

const MIME_BY_FORMAT: Record<DocumentFormat, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

const MAX_CACHED_INDEXES = 16;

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

async function atomicWriteJsonAsync(filePath: string, value: unknown): Promise<void> {
  const tmp = `${filePath}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmp, JSON.stringify(value), 'utf-8');
  await renameWithRetryAsync(tmp, filePath);
}

async function fileExistsAsync(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

let cachedSofficeBin: string | null | undefined;

async function findSofficeBinary(): Promise<string | null> {
  if (cachedSofficeBin !== undefined) return cachedSofficeBin;
  const candidates: string[] = ['soffice', 'libreoffice'];
  if (process.platform === 'win32') {
    const winDirs = [
      process.env.ProgramFiles || 'C:\\Program Files',
      process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
    ];
    for (const dir of winDirs) {
      const candidate = join(dir, 'LibreOffice', 'program', 'soffice.exe');
      if (existsSync(candidate) && !candidates.includes(candidate)) {
        candidates.push(candidate);
      }
    }
  }
  for (const bin of candidates) {
    try {
      await execFileAsync(bin, ['--version'], { timeout: 3_000, windowsHide: true });
      cachedSofficeBin = bin;
      return bin;
    } catch {
      // try next
    }
  }
  cachedSofficeBin = null;
  return null;
}

/**
 * Local-first persistent document store and on-demand page reader/renderer.
 * Stores raw validated documents, per-page text/complexity indices, and cached page renders
 * strictly on local disk without bloating `workspace.json` or model context.
 */
export class LocalDocumentStore {
  private readonly rootDir: string;
  private readonly htmlRenderer?: HtmlToImageRenderer;
  private readonly nameToDocId = new Map<string, string>();
  private readonly indexCache = new Map<string, PersistedDocumentIndex>();

  constructor(rootDir: string, options?: { htmlRenderer?: HtmlToImageRenderer }) {
    this.rootDir = rootDir;
    this.htmlRenderer = options?.htmlRenderer;
    mkdirSync(this.rootDir, { recursive: true });
  }

  private getDocDir(docId: string): string {
    const safeId = docId.replace(/[^a-zA-Z0-9_-]/g, '');
    return join(this.rootDir, safeId);
  }

  private cacheIndex(docId: string, index: PersistedDocumentIndex): void {
    if (this.indexCache.has(docId)) {
      this.indexCache.delete(docId);
    } else if (this.indexCache.size >= MAX_CACHED_INDEXES) {
      const oldestKey = this.indexCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.indexCache.delete(oldestKey);
        for (const [nameKey, mappedDocId] of this.nameToDocId.entries()) {
          if (mappedDocId === oldestKey) {
            this.nameToDocId.delete(nameKey);
          }
        }
      }
    }
    this.indexCache.set(docId, index);
    this.nameToDocId.set(index.fileName.toLowerCase(), docId);
  }

  private getCachedIndex(docId: string): PersistedDocumentIndex | undefined {
    const hit = this.indexCache.get(docId);
    if (!hit) return undefined;
    // Refresh LRU order
    this.indexCache.delete(docId);
    this.indexCache.set(docId, hit);
    return hit;
  }

  private loadIndex(docId: string): PersistedDocumentIndex | null {
    const cached = this.getCachedIndex(docId);
    if (cached) return cached;
    const indexPath = join(this.getDocDir(docId), 'index.json');
    if (!existsSync(indexPath)) return null;
    try {
      const parsed = JSON.parse(readFileSync(indexPath, 'utf-8')) as PersistedDocumentIndex;
      this.cacheIndex(docId, parsed);
      return parsed;
    } catch {
      return null;
    }
  }

  private async loadIndexAsync(docId: string): Promise<PersistedDocumentIndex | null> {
    const cached = this.getCachedIndex(docId);
    if (cached) return cached;
    const indexPath = join(this.getDocDir(docId), 'index.json');
    try {
      const raw = await readFile(indexPath, 'utf-8');
      const parsed = JSON.parse(raw) as PersistedDocumentIndex;
      this.cacheIndex(docId, parsed);
      return parsed;
    } catch {
      return null;
    }
  }

  private resolveDocument(
    docIdOrName: string,
    allowedDocIds?: readonly string[]
  ): { index?: PersistedDocumentIndex; error?: string } {
    const raw = docIdOrName.trim();
    if (!raw) {
      return { error: '请提供有效的 doc_id 或文档文件名。' };
    }

    if (allowedDocIds !== undefined) {
      if (allowedDocIds.length === 0) {
        return { error: '当前对话没有附加文档，无权访问其他会话的文档缓存。' };
      }
      // Exact docId match inside allowed list
      if (allowedDocIds.includes(raw)) {
        const index = this.loadIndex(raw);
        if (!index) {
          return { error: `本地文档缓存中未找到文档「${raw}」，请重新上传该文件。` };
        }
        return { index };
      }
      // Match by fileName among conversation's attached documents
      const lowerRaw = raw.toLowerCase();
      for (const id of allowedDocIds) {
        const idx = this.loadIndex(id);
        if (!idx) continue;
        if (idx.fileName === raw || idx.fileName.toLowerCase() === lowerRaw) {
          return { index: idx };
        }
      }
      return {
        error: `当前会话未找到文档「${raw}」。可用文档 ID：${allowedDocIds.join(', ')}`,
      };
    }

    const mapped = this.nameToDocId.get(raw.toLowerCase());
    const index = this.loadIndex(mapped ?? raw);
    if (!index) {
      return { error: `本地文档缓存中未找到文档「${raw}」，请重新上传该文件。` };
    }
    return { index };
  }

  private async resolveDocumentAsync(
    docIdOrName: string,
    allowedDocIds?: readonly string[]
  ): Promise<{ index?: PersistedDocumentIndex; error?: string }> {
    const raw = docIdOrName.trim();
    if (!raw) {
      return { error: '请提供有效的 doc_id 或文档文件名。' };
    }

    if (allowedDocIds !== undefined) {
      if (allowedDocIds.length === 0) {
        return { error: '当前对话没有附加文档，无权访问其他会话的文档缓存。' };
      }
      if (allowedDocIds.includes(raw)) {
        const index = await this.loadIndexAsync(raw);
        if (!index) {
          return { error: `本地文档缓存中未找到文档「${raw}」，请重新上传该文件。` };
        }
        return { index };
      }
      const lowerRaw = raw.toLowerCase();
      for (const id of allowedDocIds) {
        const idx = await this.loadIndexAsync(id);
        if (!idx) continue;
        if (idx.fileName === raw || idx.fileName.toLowerCase() === lowerRaw) {
          return { index: idx };
        }
      }
      return {
        error: `当前会话未找到文档「${raw}」。可用文档 ID：${allowedDocIds.join(', ')}`,
      };
    }

    const mapped = this.nameToDocId.get(raw.toLowerCase());
    const index = await this.loadIndexAsync(mapped ?? raw);
    if (!index) {
      return { error: `本地文档缓存中未找到文档「${raw}」，请重新上传该文件。` };
    }
    return { index };
  }

  /**
   * Validates, parses, indexes, and builds a context-budgeted AttachmentItem for PDF/DOCX/PPTX/XLSX.
   * Throws `DocumentValidationError` if file format/magic-bytes/structure is invalid.
   */
  async ingestDocument(opts: IngestDocumentOptions): Promise<IngestDocumentOutcome> {
    const validated = validateDocumentBuffer(opts.bytes, opts.fileName, opts.mimeType);
    const docId = `doc_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
    const docDir = this.getDocDir(docId);
    await mkdir(docDir, { recursive: true });

    const originalFile = `source.${validated.format}`;
    const originalPath = join(docDir, originalFile);
    await writeFile(originalPath, validated.buffer);

    let parsed: ParsedDocumentResult;
    try {
      if (validated.format === 'pdf') {
        parsed = await parsePdfFile(originalPath, validated.buffer);
      } else if (validated.format === 'docx') {
        parsed = parseDocxArchive(validated.zipArchive!, opts.fileName);
      } else if (validated.format === 'pptx') {
        parsed = parsePptxArchive(validated.zipArchive!, opts.fileName);
      } else {
        parsed = parseXlsxArchive(validated.zipArchive!, opts.fileName);
      }
    } catch (err) {
      await rm(docDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }

    const soffice = await findSofficeBinary();
    const canRenderOfficeViaSoffice =
      Boolean(soffice) && (validated.format === 'docx' || validated.format === 'pptx');
    const canRenderOfficeViaHtml =
      Boolean(this.htmlRenderer) &&
      (validated.format === 'docx' || validated.format === 'pptx');
    const hasEmbeddedImages = parsed.pages.some((p) => (p.embeddedImages?.length ?? 0) > 0);

    const canRenderPageImages =
      validated.format === 'pdf'
        ? parsed.canRenderPageImages
        : canRenderOfficeViaSoffice || canRenderOfficeViaHtml || hasEmbeddedImages;

    const index: PersistedDocumentIndex = {
      docId,
      fileName: opts.fileName,
      mimeType: opts.mimeType || MIME_BY_FORMAT[validated.format],
      sizeBytes: validated.buffer.length,
      format: validated.format,
      createdAt: new Date().toISOString(),
      originalFile,
      pageCount: parsed.pageCount,
      totalChars: parsed.totalChars,
      canRenderPageImages,
      note: parsed.note,
      pages: parsed.pages,
    };

    await atomicWriteJsonAsync(join(docDir, 'index.json'), index);
    this.cacheIndex(docId, index);

    const complexPages = parsed.pages.filter((p) => p.hasComplexLayout).map((p) => p.pageNumber);
    const complexitySummary = Array.from(
      new Set<DocumentComplexityReason>(parsed.pages.flatMap((p) => p.complexityReasons))
    );

    const exceedsInlineBudget =
      parsed.pageCount > MAX_INLINE_DOCUMENT_PAGES ||
      parsed.totalChars > MAX_INLINE_DOCUMENT_CHARS ||
      complexPages.length > MAX_INLINE_VISION_PAGES;

    let textContent = '';
    let inlinedTextPages: number[] = [];
    let pageImages: RenderedPageImage[] = [];
    let warning: string | undefined;

    if (!exceedsInlineBudget) {
      // Small document: inline full extracted text cleanly
      inlinedTextPages = parsed.pages.map((p) => p.pageNumber);
      textContent = parsed.pages
        .map((p) => {
          const reasonTag =
            p.complexityReasons.length > 0
              ? ` [复杂排版：${formatComplexityReasons(p.complexityReasons)}]`
              : '';
          const titleTag = p.title ? ` · ${p.title}` : '';
          return `--- 第 ${p.pageNumber} 页${titleTag}${reasonTag} ---\n${p.text || '（本页无可提取纯文本）'}`;
        })
        .join('\n\n');

      // Render complex pages upfront (capped at MAX_INLINE_VISION_PAGES = 3) if vision is preferred
      if (complexPages.length > 0) {
        if (opts.preferVision && canRenderPageImages) {
          pageImages = await this.renderPagesInternal(
            index,
            complexPages.slice(0, MAX_INLINE_VISION_PAGES)
          );
        } else if (!opts.preferVision) {
          warning = `「${opts.fileName}」第 ${complexPages.join('、')} 页含${formatComplexityReasons(complexitySummary)}，切换支持视觉的模型可自动渲染图像识别`;
        }
      }
    } else {
      // Large or heavily complex document: switch to On-Demand Paged Mode (zero context blowup!)
      textContent = this.buildPagedIndexMarkdown(index, complexPages, complexitySummary);
      inlinedTextPages = parsed.pages.slice(0, Math.min(2, parsed.pages.length)).map((p) => p.pageNumber);
      if (complexPages.length > 0 && !opts.preferVision) {
        warning = `「${opts.fileName}」共 ${parsed.pageCount} 页（含复杂排版），已启用按需分页读取；切换视觉模型可识别公式与插图`;
      }
    }

    const compactPages: DocumentPageSummary[] = parsed.pages
      .slice(0, INDEX_SUMMARY_MAX_PAGES)
      .map((p) => ({
        pageNumber: p.pageNumber,
        title: p.title,
        charCount: p.charCount,
        hasComplexLayout: p.hasComplexLayout,
        complexityReasons: p.complexityReasons,
        preview: p.preview,
      }));

    const documentMeta: DocumentAttachmentMeta = {
      docId,
      format: validated.format,
      pageCount: parsed.pageCount,
      totalChars: parsed.totalChars,
      pagedMode: exceedsInlineBudget,
      inlinedTextPages,
      inlinedImagePages: pageImages.map((img) => img.pageNumber),
      complexPages,
      canRenderPageImages,
      pages: compactPages,
      complexitySummary,
      note: parsed.note,
    };

    const estimatedTokens =
      Math.max(40, estimateTextTokens(textContent) + 28) +
      pageImages.length * TOKENS_PER_RENDERED_PAGE;

    const attachment: AttachmentItem = {
      id: `att_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      name: opts.fileName,
      mimeType: index.mimeType,
      extLabel: validated.format.toUpperCase(),
      sizeBytes: validated.buffer.length,
      kind: 'document',
      localPath: originalPath,
      textContent,
      pageImages: pageImages.length > 0 ? pageImages : undefined,
      documentMeta,
      truncated: exceedsInlineBudget,
      estimatedTokens,
    };

    return { attachment, warning };
  }

  private buildPagedIndexMarkdown(
    index: PersistedDocumentIndex,
    complexPages: number[],
    complexitySummary: DocumentComplexityReason[]
  ): string {
    const lines: string[] = [];
    lines.push(
      `[文档索引 · 按需分页模式] 文件：${index.fileName}｜格式：${index.format.toUpperCase()}｜总页数：${index.pageCount} 页｜提取文本约 ${index.totalChars.toLocaleString()} 字符｜doc_id: ${index.docId}`
    );
    if (complexPages.length > 0) {
      const sampleList =
        complexPages.length > 20
          ? `${complexPages.slice(0, 20).join(', ')} 等共 ${complexPages.length} 页`
          : complexPages.join(', ');
      lines.push(
        `复杂排版检测（${formatComplexityReasons(complexitySummary)}）：第 ${sampleList} 页。`
      );
    }
    lines.push(
      '提示：为避免撑爆上下文，当前仅附带目录索引与前几页节选。请按需调用 `search_attachment_document` 定位关键词页码，或调用 `read_attachment_pages` 分页读取（文本每次最多 8 页；含图片/公式/扫描件的页面使用 mode="vision" 或 "auto" 渲染图像识别，每次最多 3 页）。'
    );

    // Compact page directory
    lines.push('\n### 页面目录');
    const visiblePages = index.pages.slice(0, INDEX_SUMMARY_MAX_PAGES);
    for (const p of visiblePages) {
      const flags =
        p.complexityReasons.length > 0
          ? ` [${formatComplexityReasons(p.complexityReasons)}]`
          : '';
      const titlePart = p.title ? ` ${p.title} —` : '';
      lines.push(`- 第 ${p.pageNumber} 页（${p.charCount}字）${flags}：${titlePart} ${p.preview}`);
    }
    if (index.pages.length > INDEX_SUMMARY_MAX_PAGES) {
      lines.push(
        `- …（其余第 ${INDEX_SUMMARY_MAX_PAGES + 1}–${index.pages.length} 页已省略，请使用 search_attachment_document 或 read_attachment_pages 按需查看）`
      );
    }

    // Brief excerpt from first 1-2 pages
    let excerptBudget = INDEX_EXCERPT_CHAR_BUDGET;
    const excerptBlocks: string[] = [];
    for (const p of index.pages.slice(0, 2)) {
      if (!p.text || excerptBudget <= 120) break;
      const chunk =
        p.text.length > excerptBudget
          ? `${p.text.slice(0, excerptBudget)}…（本页后续内容请用 read_attachment_pages 查看）`
          : p.text;
      excerptBlocks.push(`--- 第 ${p.pageNumber} 页节选 ---\n${chunk}`);
      excerptBudget -= chunk.length;
    }
    if (excerptBlocks.length > 0) {
      lines.push('\n### 开篇节选\n' + excerptBlocks.join('\n\n'));
    }

    return lines.join('\n');
  }

  private readonly sofficeInFlight = new Map<string, Promise<string | null>>();

  private async ensureOfficeConvertedPdf(
    index: PersistedDocumentIndex,
    signal?: AbortSignal
  ): Promise<string | null> {
    const docDir = this.getDocDir(index.docId);
    if (index.convertedPdfFile) {
      const p = join(docDir, index.convertedPdfFile);
      if (await fileExistsAsync(p)) return p;
    }
    const existing = this.sofficeInFlight.get(index.docId);
    if (existing) {
      return existing;
    }
    const soffice = await findSofficeBinary();
    if (!soffice || signal?.aborted) return null;

    const task = (async () => {
      const srcPath = join(docDir, index.originalFile);
      const profileDir = join(tmpdir(), `qa-soffice-${randomUUID()}`);
      try {
        await mkdir(profileDir, { recursive: true, mode: 0o700 });
        const profileUri = pathToFileURL(profileDir).href;
        await execFileAsync(
          soffice,
          [
            `-env:UserInstallation=${profileUri}`,
            '--headless',
            '--convert-to',
            'pdf',
            '--outdir',
            docDir,
            srcPath,
          ],
          { timeout: 45_000, signal, windowsHide: true }
        );
        const expected = join(docDir, 'source.pdf');
        if (await fileExistsAsync(expected)) {
          index.convertedPdfFile = 'source.pdf';
          await atomicWriteJsonAsync(join(docDir, 'index.json'), index);
          return expected;
        }
      } catch {
        // fall through to HTML / embedded image renderers
      } finally {
        this.sofficeInFlight.delete(index.docId);
        await rm(profileDir, { recursive: true, force: true }).catch(() => {});
      }
      return null;
    })();
    this.sofficeInFlight.set(index.docId, task);
    return task;
  }

  private async renderPagesInternal(
    index: PersistedDocumentIndex,
    pageNumbers: number[],
    signal?: AbortSignal
  ): Promise<RenderedPageImage[]> {
    if (signal?.aborted) return [];
    const docDir = this.getDocDir(index.docId);
    const cacheDir = join(docDir, 'pages');
    const validPages = pageNumbers.filter((n) => n >= 1 && n <= index.pageCount);
    if (validPages.length === 0) return [];

    // 1. Native PDF rendering via Poppler / Ghostscript
    if (index.format === 'pdf') {
      return renderPdfPagesToImages({
        pdfPath: join(docDir, index.originalFile),
        cacheDir,
        pageNumbers: validPages,
        docName: index.fileName,
        signal,
      });
    }

    // 2. Office documents: prefer LibreOffice -> PDF -> Poppler if installed
    if (index.format === 'docx' || index.format === 'pptx') {
      const convertedPdf = await this.ensureOfficeConvertedPdf(index, signal);
      if (convertedPdf && !signal?.aborted) {
        const rendered = await renderPdfPagesToImages({
          pdfPath: convertedPdf,
          cacheDir,
          pageNumbers: validPages,
          docName: index.fileName,
          signal,
        });
        if (rendered.length > 0) return rendered;
      }
    }

    if (signal?.aborted) return [];

    // 3. Electron offscreen HTML-to-image renderer (renders MathML formulas, tables & embedded figures!)
    const results: RenderedPageImage[] = [];
    if (this.htmlRenderer) {
      await mkdir(cacheDir, { recursive: true });
      for (const pageNum of validPages) {
        if (signal?.aborted) break;
        const page = index.pages[pageNum - 1];
        if (!page?.renderHtml) continue;
        const cacheFile = join(cacheDir, `html-page-${pageNum}.json`);
        if (await fileExistsAsync(cacheFile)) {
          try {
            const cached = JSON.parse(await readFile(cacheFile, 'utf-8')) as RenderedPageImage;
            if (cached.dataUrl) {
              results.push(cached);
              continue;
            }
          } catch {
            // regenerate
          }
        }
        try {
          const shot = await this.htmlRenderer(page.renderHtml);
          if (shot?.dataUrl) {
            const entry: RenderedPageImage = {
              pageNumber: pageNum,
              mimeType: shot.mimeType,
              dataUrl: shot.dataUrl,
              label: `${index.fileName} 第 ${pageNum} 页`,
            };
            await atomicWriteJsonAsync(cacheFile, entry);
            results.push(entry);
          }
        } catch {
          // fall back to embedded images below
        }
      }
      if (results.length > 0) return results;
    }

    // 4. Pure-Node fallback: return extracted embedded media images from those pages
    for (const pageNum of validPages) {
      const page = index.pages[pageNum - 1];
      if (!page?.embeddedImages || page.embeddedImages.length === 0) continue;
      for (const img of page.embeddedImages) {
        if (results.length >= MAX_TOOL_VISION_PAGES_PER_CALL) break;
        results.push({
          pageNumber: pageNum,
          mimeType: img.mimeType,
          dataUrl: img.dataUrl,
          label: `${index.fileName} 第 ${pageNum} 页 · ${img.name}`,
        });
      }
      if (results.length >= MAX_TOOL_VISION_PAGES_PER_CALL) break;
    }

    return results;
  }

  /**
   * Executes on-demand paged reading (`read_attachment_pages`) with strict context-budget caps.
   */
  async readPages(req: ReadPagesRequest): Promise<ReadPagesOutcome> {
    const resolved = await this.resolveDocumentAsync(req.docIdOrName, req.allowedDocIds);
    if (!resolved.index) {
      return {
        outputText: resolved.error ?? '未找到目标文档',
        summaryLabel: '读取文档失败',
        isError: true,
      };
    }

    const index = resolved.index;
    const mode = req.mode ?? 'auto';
    const rawStart = Number.isFinite(req.startPage) ? Math.floor(req.startPage) : 1;
    const rawEnd =
      req.endPage !== undefined && Number.isFinite(req.endPage) ? Math.floor(req.endPage) : rawStart;

    if (rawStart < 1 || rawStart > index.pageCount) {
      return {
        outputText: `页码超出范围：请求第 ${rawStart} 页，但「${index.fileName}」共 ${index.pageCount} 页（有效页码 1–${index.pageCount}）。`,
        summaryLabel: '文档页码越界',
        isError: true,
      };
    }

    const maxPages =
      mode === 'vision' ? MAX_TOOL_VISION_PAGES_PER_CALL : MAX_TOOL_TEXT_PAGES_PER_CALL;
    const requestedEnd = Math.max(rawStart, Math.min(index.pageCount, rawEnd));
    const cappedEnd = Math.min(requestedEnd, rawStart + maxPages - 1);
    const wasRangeCapped = cappedEnd < requestedEnd;

    const selectedPages = index.pages.slice(rawStart - 1, cappedEnd);
    const pagesToRender: number[] = [];

    if (mode === 'vision') {
      for (const p of selectedPages.slice(0, MAX_TOOL_VISION_PAGES_PER_CALL)) {
        pagesToRender.push(p.pageNumber);
      }
    } else if (mode === 'auto') {
      for (const p of selectedPages) {
        if (p.hasComplexLayout && pagesToRender.length < MAX_TOOL_VISION_PAGES_PER_CALL) {
          pagesToRender.push(p.pageNumber);
        }
      }
    }

    let renderedImages: RenderedPageImage[] = [];
    let visionNote = '';

    if (pagesToRender.length > 0) {
      if (!req.supportsVision) {
        visionNote = `\n[提示] 第 ${pagesToRender.join('、')} 页包含复杂排版（图片/公式/扫描件），但当前模型未启用视觉能力，已仅返回纯文本提取结果。`;
      } else if (!index.canRenderPageImages) {
        visionNote = `\n[提示] 第 ${pagesToRender.join('、')} 页包含复杂排版，但当前环境缺少页面图像渲染器，已返回纯文本提取结果。`;
      } else {
        renderedImages = await this.renderPagesInternal(index, pagesToRender, req.signal);
        if (renderedImages.length > 0) {
          visionNote = `\n[视觉渲染] 已将第 ${renderedImages.map((i) => i.pageNumber).join('、')} 页渲染为图像随本工具结果一并附带，请结合图像与文本准确识别其中的公式、图表或版面细节。`;
        }
      }
    }

    let remainingChars = MAX_TOOL_TEXT_CHARS_PER_CALL;
    const sections: string[] = [];
    let textTruncated = false;

    for (const p of selectedPages) {
      const reasonTag =
        p.complexityReasons.length > 0
          ? ` [${formatComplexityReasons(p.complexityReasons)}]`
          : '';
      const titleTag = p.title ? ` · ${p.title}` : '';
      const header = `--- 第 ${p.pageNumber}/${index.pageCount} 页${titleTag}${reasonTag} ---`;
      const body = p.text || '（本页无可提取纯文本）';
      if (body.length > remainingChars) {
        sections.push(`${header}\n${body.slice(0, Math.max(200, remainingChars))}\n…（单次返回文本达到上下文保护上限，可缩小页码范围继续读取）`);
        textTruncated = true;
        break;
      }
      sections.push(`${header}\n${body}`);
      remainingChars -= body.length;
    }

    const metaNotes: string[] = [];
    if (wasRangeCapped) {
      metaNotes.push(
        `为防止上下文溢出，本次已将请求范围自动限制为第 ${rawStart}–${cappedEnd} 页（共 ${index.pageCount} 页），如需后续页请继续分页调用 read_attachment_pages。`
      );
    }
    if (mode === 'auto') {
      const unrenderedComplex = selectedPages
        .filter((p) => p.hasComplexLayout && !pagesToRender.includes(p.pageNumber))
        .map((p) => p.pageNumber);
      if (unrenderedComplex.length > 0) {
        metaNotes.push(
          `本范围内第 ${unrenderedComplex.join('、')} 页同样包含复杂排版（单次视觉渲染上限 3 页），可单独使用 mode="vision" 查看。`
        );
      }
    }
    if (textTruncated) {
      metaNotes.push('单次返回字符已达上限（24,000 字）。');
    }

    const headerLine = `文档：${index.fileName}（第 ${rawStart}–${cappedEnd} 页 / 共 ${index.pageCount} 页，模式：${mode}）`;
    const outputText = [
      headerLine,
      ...metaNotes.map((n) => `[注意] ${n}`),
      visionNote.trim(),
      '',
      sections.join('\n\n'),
    ]
      .filter((s, i) => i === 0 || s !== '')
      .join('\n');

    const pageRangeLabel = rawStart === cappedEnd ? `第 ${rawStart} 页` : `第 ${rawStart}-${cappedEnd} 页`;
    const visionTag = renderedImages.length > 0 ? ` · 含 ${renderedImages.length} 页图像` : '';

    return {
      outputText,
      images:
        renderedImages.length > 0
          ? renderedImages.map((img) => ({
              mimeType: img.mimeType,
              dataUrl: img.dataUrl,
              label: img.label,
            }))
          : undefined,
      summaryLabel: `已阅读 ${index.fileName} ${pageRangeLabel}${visionTag}`,
      isError: false,
    };
  }

  /**
   * Executes fast local keyword search across all pages of an indexed document.
   */
  searchDocument(req: SearchDocumentRequest): SearchDocumentOutcome {
    const resolved = this.resolveDocument(req.docIdOrName, req.allowedDocIds);
    return this.executeSearchOnResolved(resolved, req.query);
  }

  /**
   * Non-blocking async variant of `searchDocument` using async file I/O.
   */
  async searchDocumentAsync(req: SearchDocumentRequest): Promise<SearchDocumentOutcome> {
    const resolved = await this.resolveDocumentAsync(req.docIdOrName, req.allowedDocIds);
    return this.executeSearchOnResolved(resolved, req.query);
  }

  private executeSearchOnResolved(
    resolved: { index?: PersistedDocumentIndex; error?: string },
    rawQuery: string
  ): SearchDocumentOutcome {
    if (!resolved.index) {
      return {
        outputText: resolved.error ?? '未找到目标文档',
        summaryLabel: '检索文档失败',
        isError: true,
      };
    }

    const query = rawQuery.trim();
    if (!query) {
      return {
        outputText: '请提供非空的检索关键词。',
        summaryLabel: '检索关键词为空',
        isError: true,
      };
    }

    const index = resolved.index;
    const needle = query.toLowerCase();
    const hits: string[] = [];

    for (const p of index.pages) {
      const lower = p.text.toLowerCase();
      const pos = lower.indexOf(needle);
      if (pos < 0) continue;
      const start = Math.max(0, pos - 60);
      const end = Math.min(p.text.length, pos + query.length + 100);
      const snippet = p.text.slice(start, end).replace(/\s+/g, ' ').trim();
      const flags =
        p.complexityReasons.length > 0
          ? ` [${formatComplexityReasons(p.complexityReasons)}]`
          : '';
      hits.push(`- 第 ${p.pageNumber} 页${flags}：…${snippet}…`);
      if (hits.length >= 15) break;
    }

    if (hits.length === 0) {
      const scannedPages = index.pages
        .filter((p) => p.complexityReasons.includes('scanned'))
        .map((p) => p.pageNumber);
      const extra =
        scannedPages.length > 0
          ? `\n提示：第 ${scannedPages.slice(0, 12).join('、')} 页为扫描页（无纯文本层），可直接使用 read_attachment_pages(mode="vision") 视觉查阅。`
          : '';
      return {
        outputText: `在「${index.fileName}」（共 ${index.pageCount} 页）的提取文本中未找到「${query}」。${extra}`,
        summaryLabel: `检索「${query}」无匹配`,
        isError: false,
      };
    }

    return {
      outputText: `在「${index.fileName}」（共 ${index.pageCount} 页）中找到 ${hits.length} 处匹配「${query}」：\n${hits.join('\n')}\n\n可调用 read_attachment_pages 读取对应页码详情。`,
      summaryLabel: `检索「${query}」命中 ${hits.length} 页`,
      isError: false,
    };
  }

  /**
   * Removes a cached document directory from disk and evicts its in-memory index cache.
   */
  async deleteDocument(docId: string): Promise<boolean> {
    const safeId = docId.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeId) return false;

    this.indexCache.delete(docId);
    this.indexCache.delete(safeId);
    for (const [nameKey, mappedDocId] of this.nameToDocId.entries()) {
      if (mappedDocId === docId || mappedDocId === safeId) {
        this.nameToDocId.delete(nameKey);
      }
    }

    const docDir = this.getDocDir(safeId);
    if (!(await fileExistsAsync(docDir))) {
      return false;
    }
    await rm(docDir, { recursive: true, force: true });
    return true;
  }

  /**
   * Prunes document directories under `rootDir` that are no longer referenced by any conversation.
   */
  async pruneUnusedDocuments(
    referencedDocIds: ReadonlySet<string>,
    options?: { onlyIds?: ReadonlySet<string>; minAgeMs?: number }
  ): Promise<string[]> {
    let entries;
    try {
      entries = await readdir(this.rootDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
        return [];
      }
      throw err;
    }

    const removed: string[] = [];
    const now = Date.now();
    const minAgeMs = options?.minAgeMs ?? 0;

    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      if (referencedDocIds.has(ent.name)) continue;
      if (options?.onlyIds && !options.onlyIds.has(ent.name)) continue;

      if (minAgeMs > 0) {
        const docDir = this.getDocDir(ent.name);
        try {
          let mtimeMs: number;
          try {
            mtimeMs = (await stat(join(docDir, 'index.json'))).mtimeMs;
          } catch {
            mtimeMs = (await stat(docDir)).mtimeMs;
          }
          if (now - mtimeMs < minAgeMs) {
            continue;
          }
        } catch {
          continue;
        }
      }

      if (await this.deleteDocument(ent.name)) {
        removed.push(ent.name);
      }
    }

    return removed;
  }
}

export { DocumentValidationError };
