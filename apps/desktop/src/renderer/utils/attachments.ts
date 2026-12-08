import { estimateTextTokens, type AttachmentItem } from '@quiet-agent/core';

const MAX_TEXT_CHARS = 120_000;
const MAX_IMAGE_EDGE = 2048;
const MAX_RAW_IMAGE_BYTES = 2_500_000;
const MAX_TEXT_PROBE_BYTES = 2_000_000;

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp']);

const DOCUMENT_EXTENSIONS = new Set([
  'pdf',
  'docx',
  'docm',
  'pptx',
  'pptm',
  'xlsx',
  'xlsm',
  'doc',
  'ppt',
  'xls',
]);

const DOCUMENT_MIME_TYPES = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/msword',
  'application/vnd.ms-powerpoint',
  'application/vnd.ms-excel',
]);

export class DocumentAttachmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DocumentAttachmentError';
  }
}

export interface ReadAttachmentResult {
  attachment: AttachmentItem;
  warning?: string;
}

export function isRichDocumentFile(file: File): boolean {
  const ext = getExtension(file.name);
  if (DOCUMENT_EXTENSIONS.has(ext)) return true;
  if (file.type && DOCUMENT_MIME_TYPES.has(file.type.toLowerCase())) return true;
  return false;
}

const TEXT_EXTENSIONS = new Set([
  'txt',
  'md',
  'markdown',
  'mdx',
  'json',
  'jsonc',
  'jsonl',
  'yaml',
  'yml',
  'toml',
  'ini',
  'cfg',
  'conf',
  'env',
  'csv',
  'tsv',
  'xml',
  'svg',
  'html',
  'htm',
  'css',
  'scss',
  'less',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'ts',
  'tsx',
  'mts',
  'cts',
  'py',
  'rs',
  'go',
  'java',
  'kt',
  'scala',
  'c',
  'h',
  'cpp',
  'hpp',
  'cc',
  'cs',
  'rb',
  'php',
  'swift',
  'dart',
  'lua',
  'r',
  'sh',
  'bash',
  'zsh',
  'fish',
  'ps1',
  'sql',
  'graphql',
  'gql',
  'vue',
  'svelte',
  'astro',
  'prisma',
  'proto',
  'dockerfile',
  'makefile',
  'gitignore',
  'gitattributes',
  'editorconfig',
  'log',
  'diff',
  'patch',
  'tex',
  'bib',
]);

const TEXT_BASENAMES = new Set([
  'makefile',
  'dockerfile',
  'license',
  'readme',
  'changelog',
  '.gitignore',
  '.env',
  '.npmrc',
  '.prettierrc',
  '.eslintrc',
]);

export interface DragFilesPreview {
  fileCount: number;
  allImages: boolean;
}

export interface ExtractedDropFiles {
  files: File[];
  skippedDirectories: string[];
}

export function isFileDragEvent(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer) return false;
  const types = Array.from(dataTransfer.types ?? []);
  if (types.includes('Files')) return true;
  if (dataTransfer.items) {
    for (const item of Array.from(dataTransfer.items)) {
      if (item.kind === 'file') return true;
    }
  }
  return false;
}

export function inspectDragFiles(dataTransfer: DataTransfer | null): DragFilesPreview {
  if (!dataTransfer?.items || dataTransfer.items.length === 0) {
    return { fileCount: 0, allImages: false };
  }
  const fileItems = Array.from(dataTransfer.items).filter((item) => item.kind === 'file');
  if (fileItems.length === 0) {
    return { fileCount: 0, allImages: false };
  }
  const allImages = fileItems.every((item) => item.type.startsWith('image/'));
  return { fileCount: fileItems.length, allImages };
}

export function extractDroppedFiles(dataTransfer: DataTransfer | null): ExtractedDropFiles {
  if (!dataTransfer) return { files: [], skippedDirectories: [] };

  const files: File[] = [];
  const skippedDirectories: string[] = [];

  const items = dataTransfer.items ? Array.from(dataTransfer.items) : [];
  if (items.length > 0) {
    let sawFileItem = false;
    for (const item of items) {
      if (item.kind !== 'file') continue;
      sawFileItem = true;
      const entry =
        typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null;
      if (entry?.isDirectory) {
        skippedDirectories.push(entry.name || '文件夹');
        continue;
      }
      const file = item.getAsFile();
      if (file) files.push(file);
    }
    if (sawFileItem) {
      return { files, skippedDirectories };
    }
  }

  if (dataTransfer.files && dataTransfer.files.length > 0) {
    return { files: Array.from(dataTransfer.files), skippedDirectories };
  }

  return { files: [], skippedDirectories };
}

export function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function getExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return '';
  return name.slice(dot + 1).toLowerCase();
}

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'));
    reader.readAsDataURL(file);
  });
}

function maybeDownscaleImageDataUrl(dataUrl: string, mimeType: string, rawSize: number): Promise<string> {
  // Preserve animated GIFs and compact images verbatim
  if (mimeType === 'image/gif') return Promise.resolve(dataUrl);
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const { naturalWidth: w, naturalHeight: h } = img;
      const needsResize = w > MAX_IMAGE_EDGE || h > MAX_IMAGE_EDGE;
      if (!needsResize && rawSize <= MAX_RAW_IMAGE_BYTES) {
        resolve(dataUrl);
        return;
      }
      const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(w, h, 1));
      const targetW = Math.max(1, Math.round(w * scale));
      const targetH = Math.max(1, Math.round(h * scale));
      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        resolve(dataUrl);
        return;
      }
      ctx.drawImage(img, 0, 0, targetW, targetH);
      const outMime = mimeType === 'image/png' && rawSize <= MAX_RAW_IMAGE_BYTES ? 'image/png' : 'image/jpeg';
      try {
        resolve(canvas.toDataURL(outMime, 0.88));
      } catch {
        resolve(dataUrl);
      }
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

async function looksLikeUtf8Text(file: File): Promise<boolean> {
  if (file.size === 0) return true;
  if (file.size > MAX_TEXT_PROBE_BYTES) return false;
  try {
    const slice = file.slice(0, Math.min(4096, file.size));
    const buf = new Uint8Array(await slice.arrayBuffer());
    let suspicious = 0;
    for (let i = 0; i < buf.length; i++) {
      const b = buf[i]!;
      if (b === 0) return false; // NUL byte => binary
      if (b < 7 || (b > 14 && b < 32)) suspicious++;
    }
    return suspicious / Math.max(1, buf.length) < 0.08;
  } catch {
    return false;
  }
}

export async function readFileAsAttachment(
  file: File,
  options?: { preferVision?: boolean }
): Promise<ReadAttachmentResult> {
  const id = `att_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const ext = getExtension(file.name);
  const extLabel = ext ? ext.toUpperCase().slice(0, 4) : 'FILE';
  const lowerName = file.name.toLowerCase();
  const mimeType =
    file.type || (IMAGE_EXTENSIONS.has(ext) ? `image/${ext === 'jpg' ? 'jpeg' : ext}` : 'application/octet-stream');

  const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
  const MAX_GIF_BYTES = 10 * 1024 * 1024;
  const MAX_DOC_BYTES = 50 * 1024 * 1024;

  // 0. Rich document attachment (PDF / DOCX / PPTX / XLSX) -> local main-process validation & parsing
  if (isRichDocumentFile(file)) {
    if (file.size > MAX_DOC_BYTES) {
      throw new DocumentAttachmentError(
        `文档「${file.name}」过大（${(file.size / (1024 * 1024)).toFixed(1)} MB），请控制在 50 MB 以内`
      );
    }
    if (window.quietAgent?.parseDocumentAttachment) {
      const rawBytes = new Uint8Array(await file.arrayBuffer());
      const res = await window.quietAgent.parseDocumentAttachment({
        fileName: file.name,
        mimeType: file.type || undefined,
        bytes: rawBytes,
        preferVision: options?.preferVision ?? true,
      });
      if (!res.ok || !res.attachment) {
        throw new DocumentAttachmentError(res.error ?? `「${file.name}」格式校验失败，请确认为合法文档`);
      }
      return {
        attachment: res.attachment,
        warning: res.warning,
      };
    }

    return {
      attachment: {
        id,
        name: file.name,
        mimeType,
        extLabel,
        sizeBytes: file.size,
        kind: 'binary',
        estimatedTokens: 60,
      },
      warning: '当前浏览器预览模式不支持本地文档解析，请在 Electron 桌面端使用 PDF / DOCX 解析能力',
    };
  }

  // 1. Image attachment (multimodal vision)
  if (mimeType.startsWith('image/') && ext !== 'svg') {
    const isGif = mimeType === 'image/gif' || ext === 'gif';
    const limit = isGif ? MAX_GIF_BYTES : MAX_IMAGE_BYTES;
    if (file.size > limit) {
      throw new DocumentAttachmentError(
        `图片「${file.name}」过大（请控制在 ${Math.round(limit / (1024 * 1024))} MB 以内）`
      );
    }
    const rawDataUrl = await readAsDataUrl(file);
    const imageDataUrl = await maybeDownscaleImageDataUrl(rawDataUrl, mimeType, file.size);
    const outMimeMatch = /^data:(image\/[a-zA-Z0-9.+-]+);base64,/.exec(imageDataUrl);
    return {
      attachment: {
        id,
        name: file.name || `image.${ext || 'png'}`,
        mimeType: outMimeMatch?.[1] ?? mimeType,
        extLabel: ext ? ext.toUpperCase().slice(0, 4) : 'IMG',
        sizeBytes: file.size,
        kind: 'image',
        imageDataUrl,
        estimatedTokens: 1_100,
      },
    };
  }

  // 2. Text / Code / Config / Markup / Data attachment
  const isKnownText =
    mimeType.startsWith('text/') ||
    mimeType === 'application/json' ||
    mimeType === 'application/xml' ||
    mimeType === 'application/javascript' ||
    mimeType === 'application/x-javascript' ||
    mimeType === 'application/typescript' ||
    mimeType === 'application/x-yaml' ||
    mimeType === 'image/svg+xml' ||
    TEXT_EXTENSIONS.has(ext) ||
    TEXT_BASENAMES.has(lowerName);

  if (isKnownText || (await looksLikeUtf8Text(file))) {
    let rawText: string;
    let truncated = false;
    let totalLabel = '';
    if (file.size > MAX_TEXT_PROBE_BYTES) {
      // Avoid loading multi-megabyte log/data files fully into memory just to truncate them
      rawText = await file.slice(0, MAX_TEXT_CHARS * 4).text();
      truncated = true;
      totalLabel = `原始文件约 ${formatAttachmentSize(file.size)}`;
    } else {
      rawText = await file.text();
      truncated = rawText.length > MAX_TEXT_CHARS;
      totalLabel = `原始文件共 ${rawText.length.toLocaleString()} 字符`;
    }
    const textContent = truncated
      ? `${rawText.slice(0, MAX_TEXT_CHARS)}\n\n[已截断：${totalLabel}，仅保留前 ${MAX_TEXT_CHARS.toLocaleString()} 字符]`
      : rawText;
    return {
      attachment: {
        id,
        name: file.name,
        mimeType: mimeType === 'application/octet-stream' ? 'text/plain' : mimeType,
        extLabel,
        sizeBytes: file.size,
        kind: 'text',
        textContent,
        truncated,
        estimatedTokens: Math.max(24, estimateTextTokens(textContent) + 20),
      },
    };
  }

  // 3. Unsupported binary file
  return {
    attachment: {
      id,
      name: file.name,
      mimeType,
      extLabel,
      sizeBytes: file.size,
      kind: 'binary',
      estimatedTokens: 60,
    },
  };
}
