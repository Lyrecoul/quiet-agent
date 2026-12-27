import { inflateRawSync } from 'node:zlib';

export class ZipValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipValidationError';
  }
}

export interface ZipEntryMeta {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  flags: number;
}

export interface ZipArchive {
  buffer: Buffer;
  entries: Map<string, ZipEntryMeta>;
  actualTotalInflatedBytes: number;
}

const SIG_LOCAL_FILE_HEADER = 0x04034b50;
const SIG_CENTRAL_DIR_HEADER = 0x02014b50;
const SIG_EOCD = 0x06054b50;

const MAX_ZIP_ENTRIES = 2_000;
const MAX_SINGLE_ENTRY_UNCOMPRESSED_BYTES = 25 * 1024 * 1024; // 25 MB
const MAX_TOTAL_UNCOMPRESSED_BYTES = 80 * 1024 * 1024; // 80 MB
const MAX_COMPRESSION_RATIO = 120;

function normalizeZipEntryName(rawName: string): string {
  const normalized = rawName.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized) return '';
  const parts = normalized.split('/');
  for (const part of parts) {
    if (part === '..') {
      throw new ZipValidationError(`压缩包包含非法路径跳转（${rawName}）`);
    }
  }
  return normalized;
}

function findEndOfCentralDirectory(buf: Buffer): number {
  const minPos = Math.max(0, buf.length - 65_557);
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen <= buf.length) {
        return i;
      }
    }
  }
  return -1;
}

/**
 * Parses a ZIP archive safely using its Central Directory with strict structural & zip-bomb guards.
 */
export function parseZipArchive(input: Buffer | Uint8Array): ZipArchive {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (buf.length < 22) {
    throw new ZipValidationError('ZIP 容器不完整或已截断');
  }

  const headSig = buf.readUInt32LE(0);
  if (headSig !== SIG_LOCAL_FILE_HEADER && headSig !== SIG_EOCD) {
    throw new ZipValidationError('文件头不符合 ZIP 压缩容器格式');
  }

  const eocdOffset = findEndOfCentralDirectory(buf);
  if (eocdOffset < 0) {
    throw new ZipValidationError('未找到有效的 ZIP 中央目录结束标记，文件可能已损坏');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const centralDirSize = buf.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = buf.readUInt32LE(eocdOffset + 16);

  if (totalEntries === 0xffff || centralDirOffset === 0xffffffff || centralDirSize === 0xffffffff) {
    throw new ZipValidationError('暂不支持 ZIP64 超大文档容器');
  }
  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new ZipValidationError(`文档内部条目数过多（${totalEntries}），已拒绝解析以防资源耗尽`);
  }
  if (centralDirOffset + centralDirSize > eocdOffset) {
    throw new ZipValidationError('ZIP 中央目录边界异常，文件可能已损坏');
  }

  const entries = new Map<string, ZipEntryMeta>();
  let offset = centralDirOffset;
  let declaredTotalUncompressed = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (offset + 46 > buf.length) {
      throw new ZipValidationError('ZIP 中央目录项意外截断');
    }
    const sig = buf.readUInt32LE(offset);
    if (sig !== SIG_CENTRAL_DIR_HEADER) {
      throw new ZipValidationError('ZIP 中央目录签名无效');
    }

    const flags = buf.readUInt16LE(offset + 8);
    const compressionMethod = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const uncompressedSize = buf.readUInt32LE(offset + 24);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localHeaderOffset = buf.readUInt32LE(offset + 42);

    const nameEnd = offset + 46 + nameLen;
    if (nameEnd + extraLen + commentLen > buf.length) {
      throw new ZipValidationError('ZIP 条目元数据超出文件长度');
    }

    const rawName = buf.toString('utf-8', offset + 46, nameEnd);
    const name = normalizeZipEntryName(rawName);
    offset = nameEnd + extraLen + commentLen;

    if (!name || name.endsWith('/')) continue;

    if ((flags & 0x01) !== 0) {
      throw new ZipValidationError('文档受密码加密保护，请先解除密码后再上传');
    }

    if (uncompressedSize > MAX_SINGLE_ENTRY_UNCOMPRESSED_BYTES) {
      throw new ZipValidationError(`文档内单个数据项过大（${name}），已拦截解析`);
    }
    declaredTotalUncompressed += uncompressedSize;
    if (declaredTotalUncompressed > MAX_TOTAL_UNCOMPRESSED_BYTES) {
      throw new ZipValidationError('文档解压后总体积超过安全上限（80 MB），疑似异常压缩包');
    }
    if (
      uncompressedSize > 64 * 1024 &&
      compressedSize > 0 &&
      uncompressedSize / compressedSize > MAX_COMPRESSION_RATIO
    ) {
      throw new ZipValidationError(`检测到异常高压缩比数据项（${name}），已拦截解析`);
    }

    entries.set(name, {
      name,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      flags,
    });
  }

  return { buffer: buf, entries, actualTotalInflatedBytes: 0 };
}

export function listZipEntries(archive: ZipArchive): string[] {
  return Array.from(archive.entries.keys());
}

export function hasZipEntry(archive: ZipArchive, name: string): boolean {
  return archive.entries.has(name.replace(/^\/+/, ''));
}

export function readZipEntryBuffer(archive: ZipArchive, rawName: string): Buffer | null {
  const name = rawName.replace(/\\/g, '/').replace(/^\/+/, '');
  const meta = archive.entries.get(name);
  if (!meta) return null;

  const { buffer } = archive;
  const lh = meta.localHeaderOffset;
  if (lh + 30 > buffer.length || buffer.readUInt32LE(lh) !== SIG_LOCAL_FILE_HEADER) {
    throw new ZipValidationError(`ZIP 条目「${name}」本地头损坏`);
  }

  const localNameLen = buffer.readUInt16LE(lh + 26);
  const localExtraLen = buffer.readUInt16LE(lh + 28);
  const dataStart = lh + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + meta.compressedSize;
  if (dataEnd > buffer.length) {
    throw new ZipValidationError(`ZIP 条目「${name}」数据越界，文件可能不完整`);
  }

  const slice = buffer.subarray(dataStart, dataEnd);
  if (meta.compressionMethod === 0) {
    archive.actualTotalInflatedBytes += slice.length;
    if (archive.actualTotalInflatedBytes > MAX_TOTAL_UNCOMPRESSED_BYTES) {
      throw new ZipValidationError('文档累计解压体积超过安全上限（80 MB），已拦截解析');
    }
    return Buffer.from(slice);
  }
  if (meta.compressionMethod === 8) {
    const remainingBudget = MAX_TOTAL_UNCOMPRESSED_BYTES - archive.actualTotalInflatedBytes;
    if (remainingBudget <= 0) {
      throw new ZipValidationError('文档累计解压体积超过安全上限（80 MB），已拦截解析');
    }
    const maxOutputLength = Math.min(MAX_SINGLE_ENTRY_UNCOMPRESSED_BYTES, remainingBudget);
    let out: Buffer;
    try {
      out = inflateRawSync(slice, { maxOutputLength });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ERR_BUFFER_TOO_LARGE' || err instanceof RangeError) {
        throw new ZipValidationError(`ZIP 条目「${name}」解压体积超过安全上限，已拦截解析`);
      }
      throw new ZipValidationError(`ZIP 条目「${name}」解压失败，文件可能已损坏`);
    }
    if (
      out.length > 64 * 1024 &&
      meta.compressedSize > 0 &&
      out.length / meta.compressedSize > MAX_COMPRESSION_RATIO
    ) {
      throw new ZipValidationError(`ZIP 条目「${name}」解压体积异常，已中止`);
    }
    archive.actualTotalInflatedBytes += out.length;
    if (archive.actualTotalInflatedBytes > MAX_TOTAL_UNCOMPRESSED_BYTES) {
      throw new ZipValidationError('文档累计解压体积超过安全上限（80 MB），已拦截解析');
    }
    return out;
  }

  throw new ZipValidationError(`不支持的 ZIP 压缩算法（method=${meta.compressionMethod}）`);
}

export function readZipEntryText(archive: ZipArchive, name: string): string | null {
  const buf = readZipEntryBuffer(archive, name);
  if (!buf) return null;
  // Strip optional UTF-8 BOM
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.toString('utf-8', 3);
  }
  return buf.toString('utf-8');
}
