import type { DocumentFormat } from '../protocol/domain.js';
import { hasZipEntry, parseZipArchive, type ZipArchive, ZipValidationError } from './zip.js';

export const MAX_DOCUMENT_BYTES = 100 * 1024 * 1024; // 100 MB

export class DocumentValidationError extends Error {
  readonly code:
    | 'empty'
    | 'too_large'
    | 'unsupported_legacy_office'
    | 'format_mismatch'
    | 'corrupted'
    | 'encrypted'
    | 'unsupported';

  constructor(code: DocumentValidationError['code'], message: string) {
    super(message);
    this.name = 'DocumentValidationError';
    this.code = code;
  }
}

export type DetectedSignature =
  | 'pdf'
  | 'zip'
  | 'ole2'
  | 'png'
  | 'jpeg'
  | 'gif'
  | 'webp'
  | 'gzip'
  | 'rar'
  | '7z'
  | 'html'
  | 'text'
  | 'unknown';

const SIGNATURE_LABELS: Record<DetectedSignature, string> = {
  pdf: 'PDF 文档',
  zip: 'ZIP 压缩包',
  ole2: '旧版二进制 Office 文件（.doc / .ppt / .xls）',
  png: 'PNG 图片',
  jpeg: 'JPEG 图片',
  gif: 'GIF 图片',
  webp: 'WebP 图片',
  gzip: 'GZIP 压缩文件',
  rar: 'RAR 压缩文件',
  '7z': '7-Zip 压缩文件',
  html: 'HTML 网页文件',
  text: '纯文本文件',
  unknown: '未知二进制数据',
};

const FORMAT_LABELS: Record<DocumentFormat, string> = {
  pdf: 'PDF',
  docx: 'DOCX',
  pptx: 'PPTX',
  xlsx: 'XLSX',
};

export function getDocumentExtension(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  if (dot <= 0 || dot === fileName.length - 1) return '';
  return fileName.slice(dot + 1).toLowerCase();
}

export function inferRequestedDocumentFormat(
  fileName: string,
  mimeType?: string
): DocumentFormat | 'legacy_office' | null {
  const ext = getDocumentExtension(fileName);
  if (ext === 'pdf') return 'pdf';
  if (ext === 'docx' || ext === 'docm') return 'docx';
  if (ext === 'pptx' || ext === 'pptm') return 'pptx';
  if (ext === 'xlsx' || ext === 'xlsm') return 'xlsx';
  if (ext === 'doc' || ext === 'ppt' || ext === 'xls') return 'legacy_office';

  const mime = (mimeType ?? '').toLowerCase();
  if (mime === 'application/pdf') return 'pdf';
  if (mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'docx';
  if (mime === 'application/vnd.openxmlformats-officedocument.presentationml.presentation') return 'pptx';
  if (mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') return 'xlsx';
  if (
    mime === 'application/msword' ||
    mime === 'application/vnd.ms-powerpoint' ||
    mime === 'application/vnd.ms-excel'
  ) {
    return 'legacy_office';
  }
  return null;
}

export function detectBufferSignature(buf: Buffer): DetectedSignature {
  if (buf.length === 0) return 'unknown';

  // PDF spec allows `%PDF-` header anywhere within the first 1024 bytes
  const pdfProbe = buf.subarray(0, Math.min(1024, buf.length));
  if (pdfProbe.includes(Buffer.from('%PDF-'))) {
    return 'pdf';
  }

  // ZIP / OOXML (`PK\x03\x04` or empty archive `PK\x05\x06`)
  if (
    buf.length >= 4 &&
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    ((buf[2] === 0x03 && buf[3] === 0x04) || (buf[2] === 0x05 && buf[3] === 0x06))
  ) {
    return 'zip';
  }

  // Legacy OLE2 Compound File Binary Format (DOC / PPT / XLS)
  if (
    buf.length >= 8 &&
    buf[0] === 0xd0 &&
    buf[1] === 0xcf &&
    buf[2] === 0x11 &&
    buf[3] === 0xe0 &&
    buf[4] === 0xa1 &&
    buf[5] === 0xb1 &&
    buf[6] === 0x1a &&
    buf[7] === 0xe1
  ) {
    return 'ole2';
  }

  // Common image signatures (detect spoofed extensions)
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return 'png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'jpeg';
  }
  if (
    buf.length >= 6 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38
  ) {
    return 'gif';
  }
  if (
    buf.length >= 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'webp';
  }
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    return 'gzip';
  }
  if (buf.length >= 7 && buf.toString('ascii', 0, 4) === 'Rar!') {
    return 'rar';
  }
  if (
    buf.length >= 6 &&
    buf[0] === 0x37 &&
    buf[1] === 0x7a &&
    buf[2] === 0xbc &&
    buf[3] === 0xaf &&
    buf[4] === 0x27 &&
    buf[5] === 0x1c
  ) {
    return '7z';
  }

  // Probe for HTML or UTF-8 text disguised as PDF/DOCX
  const sample = buf.subarray(0, Math.min(512, buf.length));
  let hasNul = false;
  let controlCount = 0;
  for (let i = 0; i < sample.length; i++) {
    const b = sample[i]!;
    if (b === 0) {
      hasNul = true;
      break;
    }
    if (b < 7 || (b > 14 && b < 32)) controlCount++;
  }
  if (!hasNul && controlCount / Math.max(1, sample.length) < 0.08) {
    const headText = sample.toString('utf-8').trimStart().toLowerCase();
    if (headText.startsWith('<!doctype html') || headText.startsWith('<html')) {
      return 'html';
    }
    return 'text';
  }

  return 'unknown';
}

export interface ValidatedDocument {
  format: DocumentFormat;
  buffer: Buffer;
  zipArchive?: ZipArchive;
}

function detectOoxmlFormat(archive: ZipArchive): DocumentFormat | null {
  if (!hasZipEntry(archive, '[Content_Types].xml')) {
    return null;
  }
  if (hasZipEntry(archive, 'word/document.xml')) return 'docx';
  if (hasZipEntry(archive, 'ppt/presentation.xml')) return 'pptx';
  if (hasZipEntry(archive, 'xl/workbook.xml')) return 'xlsx';
  return null;
}

/**
 * Validates file legitimacy via magic bytes, structural integrity, and OOXML/PDF signatures.
 * Throws `DocumentValidationError` with actionable Chinese messages when invalid.
 */
export function validateDocumentBuffer(
  rawBytes: Buffer | Uint8Array,
  fileName: string,
  mimeType?: string
): ValidatedDocument {
  const buf = Buffer.isBuffer(rawBytes)
    ? rawBytes
    : Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);

  if (buf.length === 0) {
    throw new DocumentValidationError('empty', `文件「${fileName}」内容为空，无法解析`);
  }
  if (buf.length > MAX_DOCUMENT_BYTES) {
    throw new DocumentValidationError(
      'too_large',
      `文件「${fileName}」超过 100 MB 大小上限，请拆分后再上传`
    );
  }

  const requested = inferRequestedDocumentFormat(fileName, mimeType);
  const sig = detectBufferSignature(buf);

  if (sig === 'ole2' || requested === 'legacy_office') {
    if (sig === 'ole2') {
      throw new DocumentValidationError(
        'unsupported_legacy_office',
        `「${fileName}」是旧版二进制 Office 格式（.doc/.ppt/.xls），请另存为 .docx / .pptx / .xlsx 或导出为 PDF 后再上传`
      );
    }
    if (requested === 'legacy_office') {
      throw new DocumentValidationError(
        'format_mismatch',
        `「${fileName}」后缀为旧版 Office 格式，且实际内容为${SIGNATURE_LABELS[sig]}，请确认文件格式正确`
      );
    }
  }

  if (requested === 'pdf') {
    if (sig !== 'pdf') {
      throw new DocumentValidationError(
        'format_mismatch',
        `文件格式校验失败：「${fileName}」实际内容为${SIGNATURE_LABELS[sig]}，并非合法的 PDF 文档`
      );
    }
    validatePdfStructureBasic(buf, fileName);
    return { format: 'pdf', buffer: buf };
  }

  if (requested === 'docx' || requested === 'pptx' || requested === 'xlsx') {
    if (sig !== 'zip') {
      throw new DocumentValidationError(
        'format_mismatch',
        `文件格式校验失败：「${fileName}」实际内容为${SIGNATURE_LABELS[sig]}，并非合法的 ${FORMAT_LABELS[requested]} 文档`
      );
    }
    let archive: ZipArchive;
    try {
      archive = parseZipArchive(buf);
    } catch (err) {
      if (err instanceof ZipValidationError) {
        const isEncrypted = err.message.includes('加密');
        throw new DocumentValidationError(
          isEncrypted ? 'encrypted' : 'corrupted',
          `「${fileName}」校验失败：${err.message}`
        );
      }
      throw new DocumentValidationError('corrupted', `「${fileName}」压缩结构损坏，无法解析`);
    }

    const actualOoxml = detectOoxmlFormat(archive);
    if (!actualOoxml) {
      throw new DocumentValidationError(
        'format_mismatch',
        `文件格式校验失败：「${fileName}」是普通 ZIP 压缩包，缺少 ${FORMAT_LABELS[requested]} 必需的内部结构`
      );
    }
    if (actualOoxml !== requested) {
      throw new DocumentValidationError(
        'format_mismatch',
        `文件格式校验失败：「${fileName}」扩展名为 ${FORMAT_LABELS[requested]}，但实际内部结构为 ${FORMAT_LABELS[actualOoxml]} 文档`
      );
    }
    return { format: actualOoxml, buffer: buf, zipArchive: archive };
  }

  // Extension missing or generic: auto-detect by magic bytes
  if (sig === 'pdf') {
    validatePdfStructureBasic(buf, fileName);
    return { format: 'pdf', buffer: buf };
  }
  if (sig === 'zip') {
    try {
      const archive = parseZipArchive(buf);
      const actualOoxml = detectOoxmlFormat(archive);
      if (actualOoxml) {
        return { format: actualOoxml, buffer: buf, zipArchive: archive };
      }
    } catch (err) {
      if (err instanceof ZipValidationError) {
        throw new DocumentValidationError('corrupted', `「${fileName}」校验失败：${err.message}`);
      }
    }
  }

  throw new DocumentValidationError(
    'unsupported',
    `「${fileName}」不是受支持的文档格式（目前支持 PDF、DOCX、PPTX、XLSX）`
  );
}

function validatePdfStructureBasic(buf: Buffer, fileName: string): void {
  const headText = buf.subarray(0, Math.min(1024, buf.length)).toString('latin1');
  const verMatch = /%PDF-(\d\.\d)/.exec(headText);
  if (!verMatch) {
    throw new DocumentValidationError('corrupted', `「${fileName}」缺少有效的 PDF 版本头（%PDF-x.y）`);
  }

  // Check trailer / EOF presence near tail of file (allow trailing garbage up to 4KB)
  const tailStart = Math.max(0, buf.length - 4096);
  const tailText = buf.subarray(tailStart).toString('latin1');
  if (!tailText.includes('%%EOF')) {
    throw new DocumentValidationError(
      'corrupted',
      `「${fileName}」缺少 PDF 结束标记（%%EOF），文件可能已损坏或未下载完整`
    );
  }
}
