import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { countCompletedConversationTurns } from '../context/title-generation.js';
import type {
  ArtifactDoc,
  AttachmentItem,
  Conversation,
  ConversationTitleSource,
  RenderedPageImage,
  WorkspaceProject,
} from '../protocol/domain.js';
import type { ConversationItem } from '../protocol/items.js';
import type { ThinkingEffort } from '../protocol/models.js';
import { repairInterruptedHistory } from '../providers/adapter.js';

export const WORKSPACE_SCHEMA_VERSION = 3;
export const DEFAULT_MAX_CACHED_SHARDS = 16;
export const INLINE_TEXT_ATTACHMENT_LIMIT = 32_768;
export const INLINE_ARTIFACT_CONTENT_LIMIT = 65_536;

export const STREAMING_SHARD_SAVE_DELAY_MS = 3_000;
export const COMMIT_SHARD_SAVE_DELAY_MS = 300;
export const INDEX_TOUCH_SAVE_DELAY_MS = 5_000;
export const INDEX_MUTATION_SAVE_DELAY_MS = 100;

const BLOB_ID_RE = /^[a-f0-9]{64}\.[a-z0-9]{1,8}$/;
const RECENT_BLOB_GRACE_MS = 5_000;

const MIME_TO_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/avif': 'avif',
  'text/plain': 'txt',
};

interface LegacyWorkspaceSnapshot {
  schemaVersion?: number;
  projects: WorkspaceProject[];
  conversations: Conversation[];
  itemsByConv: Record<string, ConversationItem[]>;
  artifactsByConv: Record<string, ArtifactDoc[]>;
}

interface WorkspaceIndexFile {
  schemaVersion: number;
  projects: WorkspaceProject[];
  conversations: Conversation[];
}

interface PersistedArtifactDoc extends ArtifactDoc {
  contentBlobId?: string;
}

interface ConversationShardFile {
  schemaVersion: number;
  conversationId: string;
  items: ConversationItem[];
  artifacts: PersistedArtifactDoc[];
}

interface CachedShard {
  conversationId: string;
  items: ConversationItem[];
  itemIndexById: Map<string, number>;
  artifacts: PersistedArtifactDoc[];
  dirty: boolean;
  writeGen: number;
  persistedGen: number;
  saveTimer: ReturnType<typeof setTimeout> | null;
  saveDueAt: number;
  pendingDelayMs: number;
  writeInFlight: Promise<void> | null;
}

export interface WorkspaceHistoryStoreOptions {
  maxCachedShards?: number;
  detectGitBranch?: (rootPath?: string) => string | undefined;
}

export interface RemovedAssetsResult {
  removedBlobIds: Set<string>;
  removedDocIds: Set<string>;
}

export interface ReferencedAssetsResult {
  blobIds: Set<string>;
  docIds: Set<string>;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function isLegacyWorkspaceSnapshot(val: unknown): val is LegacyWorkspaceSnapshot {
  if (!isPlainRecord(val)) return false;
  return (
    Array.isArray(val.projects) &&
    Array.isArray(val.conversations) &&
    isPlainRecord(val.itemsByConv) &&
    isPlainRecord(val.artifactsByConv)
  );
}

function isWorkspaceIndexFile(val: unknown): val is WorkspaceIndexFile {
  if (!isPlainRecord(val)) return false;
  return (
    typeof val.schemaVersion === 'number' &&
    val.schemaVersion >= WORKSPACE_SCHEMA_VERSION &&
    Array.isArray(val.projects) &&
    Array.isArray(val.conversations)
  );
}

function isConversationShardFile(val: unknown): val is ConversationShardFile {
  if (!isPlainRecord(val)) return false;
  return (
    typeof val.conversationId === 'string' &&
    Array.isArray(val.items) &&
    Array.isArray(val.artifacts)
  );
}

function sanitizeConvIdForFile(conversationId: string): string {
  const safe = conversationId.replace(/[^a-zA-Z0-9_-]/g, '_');
  if (safe && safe !== '.' && safe !== '..') {
    return safe;
  }
  return `conv_${createHash('sha256').update(conversationId).digest('hex').slice(0, 16)}`;
}

function renameSyncWithRetry(src: string, dst: string, maxAttempts = 5): void {
  let attempt = 0;
  while (true) {
    try {
      renameSync(src, dst);
      return;
    } catch (err: unknown) {
      attempt++;
      const code = (err as NodeJS.ErrnoException).code;
      if (
        attempt < maxAttempts &&
        (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')
      ) {
        try {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * attempt);
        } catch {
          const start = Date.now();
          while (Date.now() - start < 25 * attempt) {
            // busy wait fallback
          }
        }
        continue;
      }
      throw err;
    }
  }
}

async function renameAsyncWithRetry(src: string, dst: string, maxAttempts = 5): Promise<void> {
  let attempt = 0;
  while (true) {
    try {
      await rename(src, dst);
      return;
    } catch (err: unknown) {
      attempt++;
      const code = (err as NodeJS.ErrnoException).code;
      if (
        attempt < maxAttempts &&
        (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')
      ) {
        await new Promise((resolve) => setTimeout(resolve, 30 * attempt));
        continue;
      }
      throw err;
    }
  }
}

function atomicWriteJsonCompactSync(filePath: string, data: unknown): void {
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify(data), 'utf-8');
  renameSyncWithRetry(tmp, filePath);
}

function readJsonSafe<T>(
  filePath: string,
  fallback: T,
  validate?: (val: unknown) => val is T
): T {
  try {
    if (!existsSync(filePath)) return fallback;
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf-8'));
    if (validate && !validate(parsed)) {
      throw new Error(`Invalid schema shape in ${basename(filePath)}`);
    }
    return parsed as T;
  } catch (err) {
    console.error(`[storage] Failed to read/parse JSON (${filePath}):`, err);
    try {
      if (existsSync(filePath)) {
        copyFileSync(filePath, `${filePath}.corrupt.${Date.now()}.bak`);
      }
    } catch {
      // Ignore backup copy errors
    }
    return fallback;
  }
}

function parseBase64DataUrl(dataUrl: string): { mimeType: string; buffer: Buffer } | null {
  const trimmed = dataUrl.trim();
  if (!trimmed.startsWith('data:')) return null;
  const marker = ';base64,';
  const markerIdx = trimmed.indexOf(marker);
  if (markerIdx === -1) return null;
  const mimeType = trimmed.slice(5, markerIdx).toLowerCase() || 'application/octet-stream';
  const rawB64 = trimmed.slice(markerIdx + marker.length);
  if (!rawB64) return null;
  const cleanB64 = /\s/.test(rawB64) ? rawB64.replace(/\s+/g, '') : rawB64;
  if (!cleanB64) return null;
  return {
    mimeType,
    buffer: Buffer.from(cleanB64, 'base64'),
  };
}

function resolveBlobExt(mimeType: string): string {
  const normalized = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (MIME_TO_EXT[normalized]) return MIME_TO_EXT[normalized]!;
  if (normalized.startsWith('image/')) {
    const sub = normalized.slice('image/'.length).replace(/[^a-z0-9]/g, '');
    if (sub && sub.length <= 8) return sub;
  }
  return 'bin';
}

function buildItemIndexMap(items: readonly ConversationItem[]): Map<string, number> {
  const map = new Map<string, number>();
  for (let i = 0; i < items.length; i++) {
    map.set(items[i]!.id, i);
  }
  return map;
}

function collectAssetsFromItemsAndArtifacts(
  items: readonly ConversationItem[],
  artifacts: readonly PersistedArtifactDoc[],
  intoBlobs: Set<string>,
  intoDocs: Set<string>
): void {
  for (const item of items) {
    if (item.type !== 'user_message' || !item.attachments) continue;
    for (const att of item.attachments) {
      if (att.imageBlobId && BLOB_ID_RE.test(att.imageBlobId)) {
        intoBlobs.add(att.imageBlobId);
      }
      if (att.textBlobId && BLOB_ID_RE.test(att.textBlobId)) {
        intoBlobs.add(att.textBlobId);
      }
      if (att.pageImages) {
        for (const pImg of att.pageImages) {
          if (pImg.blobId && BLOB_ID_RE.test(pImg.blobId)) {
            intoBlobs.add(pImg.blobId);
          }
        }
      }
      if (att.documentMeta?.docId) {
        intoDocs.add(att.documentMeta.docId);
      }
    }
  }
  for (const art of artifacts) {
    if (art.contentBlobId && BLOB_ID_RE.test(art.contentBlobId)) {
      intoBlobs.add(art.contentBlobId);
    }
  }
}

/**
 * Pure-Node sharded conversation history store with content-addressed blob externalization.
 * Zero Electron dependencies so it is fully unit-tested in `@quiet-agent/core`.
 */
export class WorkspaceHistoryStore {
  readonly rootDir: string;
  private readonly indexPath: string;
  private readonly legacyWorkspacePath: string;
  private readonly conversationsDir: string;
  private readonly blobsDir: string;
  private readonly maxCachedShards: number;
  private readonly detectGitBranch?: (rootPath?: string) => string | undefined;

  private index: WorkspaceIndexFile;
  private indexDirty = false;
  private indexWriteGen = 0;
  private indexPersistedGen = 0;
  private indexSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private indexSaveDueAt = 0;
  private indexPendingDelayMs = INDEX_MUTATION_SAVE_DELAY_MS;
  private indexWriteInFlight: Promise<void> | null = null;

  private readonly shardCache = new Map<string, CachedShard>();
  private readonly conversationRevisions = new Map<string, number>();
  private readonly deletedConversationIds = new Set<string>();
  private readonly knownBlobIds = new Set<string>();
  private readonly recentlyWrittenBlobIds = new Map<string, number>();
  private indexFlushRetries = 0;
  private readonly shardFlushRetries = new Map<string, number>();
  private gcInProgress = false;
  private readonly gcWriteBarrierBlobIds = new Set<string>();

  constructor(rootDir: string, options?: WorkspaceHistoryStoreOptions) {
    this.rootDir = rootDir;
    this.indexPath = join(rootDir, 'workspace-index.json');
    this.legacyWorkspacePath = join(rootDir, 'workspace.json');
    this.conversationsDir = join(rootDir, 'conversations');
    this.blobsDir = join(rootDir, 'blobs');
    this.maxCachedShards = Math.max(2, options?.maxCachedShards ?? DEFAULT_MAX_CACHED_SHARDS);
    this.detectGitBranch = options?.detectGitBranch;

    mkdirSync(this.rootDir, { recursive: true });
    mkdirSync(this.conversationsDir, { recursive: true });
    mkdirSync(this.blobsDir, { recursive: true });

    const defaultIndex = this.createDefaultIndex();

    if (existsSync(this.indexPath)) {
      const loadedIndex = readJsonSafe<WorkspaceIndexFile>(
        this.indexPath,
        defaultIndex,
        isWorkspaceIndexFile
      );
      this.index = loadedIndex.projects.length > 0 ? loadedIndex : defaultIndex;
      if (loadedIndex.projects.length === 0) {
        this.scheduleIndexSave(0);
      }
      return;
    }

    if (existsSync(this.legacyWorkspacePath)) {
      const legacy = readJsonSafe<LegacyWorkspaceSnapshot>(
        this.legacyWorkspacePath,
        {
          schemaVersion: 2,
          projects: defaultIndex.projects,
          conversations: [],
          itemsByConv: {},
          artifactsByConv: {},
        },
        isLegacyWorkspaceSnapshot
      );

      if ((legacy.schemaVersion ?? 1) < 2) {
        this.index = defaultIndex;
        atomicWriteJsonCompactSync(this.indexPath, this.index);
        this.unlinkLegacyWorkspaceQuietly();
      } else {
        this.index = {
          schemaVersion: WORKSPACE_SCHEMA_VERSION,
          projects: legacy.projects.length > 0 ? legacy.projects : defaultIndex.projects,
          conversations: legacy.conversations,
        };

        // Step 1: Write all blobs and conversation shards first before committing index
        for (const conv of legacy.conversations) {
          const rawItems = Array.isArray(legacy.itemsByConv[conv.id])
            ? legacy.itemsByConv[conv.id]!
            : [];
          const dehydratedItems = rawItems.map((it) => this.dehydrateItem(it));
          const repaired = repairInterruptedHistory(dehydratedItems, {
            reason: '工具调用因上次会话异常中断而未完成执行。',
            status: 'cancelled',
          });
          const rawArtifacts = Array.isArray(legacy.artifactsByConv[conv.id])
            ? legacy.artifactsByConv[conv.id]!
            : [];
          const dehydratedArtifacts = rawArtifacts.map((art) => this.dehydrateArtifact(art));

          const shardPayload: ConversationShardFile = {
            schemaVersion: WORKSPACE_SCHEMA_VERSION,
            conversationId: conv.id,
            items: repaired.items,
            artifacts: dehydratedArtifacts,
          };
          atomicWriteJsonCompactSync(this.getShardPath(conv.id), shardPayload);
        }

        // Step 2: Commit workspace-index.json atomically
        atomicWriteJsonCompactSync(this.indexPath, this.index);

        // Step 3: Remove legacy monolithic workspace.json once index & shards are committed
        this.unlinkLegacyWorkspaceQuietly();
      }
      return;
    }

    this.index = defaultIndex;
    this.scheduleIndexSave(0);
  }

  private createDefaultIndex(): WorkspaceIndexFile {
    const now = new Date().toISOString();
    return {
      schemaVersion: WORKSPACE_SCHEMA_VERSION,
      projects: [
        {
          id: 'default',
          name: '默认工作区',
          shortName: '默认工作区',
          createdAt: now,
          updatedAt: now,
        },
      ],
      conversations: [],
    };
  }

  private unlinkLegacyWorkspaceQuietly(): void {
    try {
      if (existsSync(this.legacyWorkspacePath)) {
        unlinkSync(this.legacyWorkspacePath);
      }
    } catch (err) {
      console.warn('[storage] Failed to remove legacy workspace.json after migration:', err);
    }
  }

  private getShardPath(conversationId: string): string {
    return join(this.conversationsDir, `${sanitizeConvIdForFile(conversationId)}.json`);
  }

  private getBlobPath(blobId: string): string | null {
    if (!BLOB_ID_RE.test(blobId)) return null;
    return join(this.blobsDir, blobId);
  }

  // ---- Content-Addressed Blob Store ----

  private writeBlobBuffer(buf: Buffer, ext: string): string {
    const safeExt = ext.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'bin';
    const hash = createHash('sha256').update(buf).digest('hex');
    const blobId = `${hash}.${safeExt}`;
    const blobPath = this.getBlobPath(blobId)!;

    if (!this.knownBlobIds.has(blobId) && !existsSync(blobPath)) {
      const tmp = `${blobPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
      writeFileSync(tmp, buf);
      renameSyncWithRetry(tmp, blobPath);
    }

    const now = Date.now();
    this.knownBlobIds.add(blobId);
    this.recentlyWrittenBlobIds.set(blobId, now);
    if (this.gcInProgress) {
      this.gcWriteBarrierBlobIds.add(blobId);
    }
    if (this.recentlyWrittenBlobIds.size > 512) {
      for (const [id, ts] of this.recentlyWrittenBlobIds) {
        if (now - ts >= RECENT_BLOB_GRACE_MS) {
          this.recentlyWrittenBlobIds.delete(id);
        }
      }
    }
    return blobId;
  }

  private writeBlobDataUrl(
    dataUrl: string,
    fallbackMime?: string
  ): { blobId: string; mimeType: string } | null {
    const parsed = parseBase64DataUrl(dataUrl);
    if (!parsed || parsed.buffer.length === 0) return null;
    const mimeType = parsed.mimeType || fallbackMime || 'application/octet-stream';
    const blobId = this.writeBlobBuffer(parsed.buffer, resolveBlobExt(mimeType));
    return { blobId, mimeType };
  }

  private writeBlobText(text: string): string {
    return this.writeBlobBuffer(Buffer.from(text, 'utf-8'), 'txt');
  }

  private readBlobBuffer(blobId: string): Buffer | undefined {
    const blobPath = this.getBlobPath(blobId);
    if (!blobPath) return undefined;
    try {
      const buf = readFileSync(blobPath);
      this.knownBlobIds.add(blobId);
      return buf;
    } catch {
      return undefined;
    }
  }

  private readBlobDataUrl(blobId: string, mimeType: string): string | undefined {
    const buf = this.readBlobBuffer(blobId);
    if (!buf) return undefined;
    const cleanMime = mimeType || 'application/octet-stream';
    return `data:${cleanMime};base64,${buf.toString('base64')}`;
  }

  private readBlobText(blobId: string): string | undefined {
    const buf = this.readBlobBuffer(blobId);
    return buf ? buf.toString('utf-8') : undefined;
  }

  private hasBlobOnDisk(blobId: string): boolean {
    if (this.knownBlobIds.has(blobId)) return true;
    const blobPath = this.getBlobPath(blobId);
    if (!blobPath) return false;
    if (existsSync(blobPath)) {
      this.knownBlobIds.add(blobId);
      return true;
    }
    return false;
  }

  // ---- Item & Artifact Dehydration / Hydration ----

  private dehydrateAttachment(att: AttachmentItem): AttachmentItem {
    let next: AttachmentItem = att;
    let cloned = false;

    const ensureClone = () => {
      if (!cloned) {
        next = { ...att };
        cloned = true;
      }
      return next;
    };

    if (att.imageDataUrl) {
      let blobId = att.imageBlobId;
      let mimeType = att.mimeType;
      if (!blobId || !this.hasBlobOnDisk(blobId)) {
        const stored = this.writeBlobDataUrl(att.imageDataUrl, att.mimeType);
        if (stored) {
          blobId = stored.blobId;
          mimeType = stored.mimeType;
        }
      }
      if (blobId) {
        const target = ensureClone();
        target.imageBlobId = blobId;
        target.mimeType = mimeType;
        delete target.imageDataUrl;
      }
    }

    if (att.pageImages && att.pageImages.length > 0) {
      let pageImagesChanged = false;
      const dehydratedPages: RenderedPageImage[] = att.pageImages.map((pImg) => {
        if (!pImg.dataUrl) return pImg;
        let blobId = pImg.blobId;
        let mimeType = pImg.mimeType;
        if (!blobId || !this.hasBlobOnDisk(blobId)) {
          const stored = this.writeBlobDataUrl(pImg.dataUrl, pImg.mimeType);
          if (stored) {
            blobId = stored.blobId;
            mimeType = stored.mimeType;
          }
        }
        if (blobId) {
          pageImagesChanged = true;
          return {
            ...pImg,
            mimeType,
            blobId,
            dataUrl: '',
          };
        }
        return pImg;
      });
      if (pageImagesChanged) {
        ensureClone().pageImages = dehydratedPages;
      }
    }

    if (att.textContent && att.textContent.length > INLINE_TEXT_ATTACHMENT_LIMIT) {
      const blobId =
        att.textBlobId && this.hasBlobOnDisk(att.textBlobId)
          ? att.textBlobId
          : this.writeBlobText(att.textContent);
      const target = ensureClone();
      target.textBlobId = blobId;
      delete target.textContent;
    }

    return next;
  }

  private hydrateAttachment(att: AttachmentItem): AttachmentItem {
    let next: AttachmentItem = att;
    let cloned = false;

    const ensureClone = () => {
      if (!cloned) {
        next = { ...att };
        cloned = true;
      }
      return next;
    };

    if (!att.imageDataUrl && att.imageBlobId) {
      const dataUrl = this.readBlobDataUrl(att.imageBlobId, att.mimeType);
      if (dataUrl) {
        ensureClone().imageDataUrl = dataUrl;
      }
    }

    if (att.pageImages && att.pageImages.length > 0) {
      let pagesChanged = false;
      const hydratedPages = att.pageImages.map((pImg) => {
        if (!pImg.dataUrl && pImg.blobId) {
          const dataUrl = this.readBlobDataUrl(pImg.blobId, pImg.mimeType);
          if (dataUrl) {
            pagesChanged = true;
            return { ...pImg, dataUrl };
          }
        }
        return pImg;
      });
      if (pagesChanged) {
        ensureClone().pageImages = hydratedPages;
      }
    }

    if (!att.textContent && att.textBlobId) {
      const text = this.readBlobText(att.textBlobId);
      if (text !== undefined) {
        ensureClone().textContent = text;
      }
    }

    return next;
  }

  private dehydrateItem(item: ConversationItem): ConversationItem {
    if (item.type === 'tool_result' && item.images && item.images.length > 0) {
      const { images: _dropped, ...rest } = item;
      return rest;
    }

    if (
      item.type === 'reasoning' &&
      item.providerOpaque?.protocol === 'openai-chat-compat' &&
      item.providerOpaque.reasoningContent !== undefined &&
      (!item.providerOpaque.reasoningContent || item.providerOpaque.reasoningContent === item.text)
    ) {
      return {
        ...item,
        providerOpaque: {
          protocol: 'openai-chat-compat',
          kind: 'deepseek_reasoning_content',
        },
      };
    }

    if (item.type === 'user_message' && item.attachments && item.attachments.length > 0) {
      let anyChanged = false;
      const nextAtts = item.attachments.map((att) => {
        const nextAtt = this.dehydrateAttachment(att);
        if (nextAtt !== att) anyChanged = true;
        return nextAtt;
      });
      if (anyChanged) {
        return { ...item, attachments: nextAtts };
      }
    }

    return item;
  }

  private hydrateItem(item: ConversationItem): ConversationItem {
    if (item.type !== 'user_message' || !item.attachments || item.attachments.length === 0) {
      return item;
    }
    let anyChanged = false;
    const nextAtts = item.attachments.map((att) => {
      const nextAtt = this.hydrateAttachment(att);
      if (nextAtt !== att) anyChanged = true;
      return nextAtt;
    });
    return anyChanged ? { ...item, attachments: nextAtts } : item;
  }

  private dehydrateArtifact(artifact: ArtifactDoc): PersistedArtifactDoc {
    if (artifact.content.length <= INLINE_ARTIFACT_CONTENT_LIMIT) {
      return artifact;
    }
    const existingBlobId = (artifact as PersistedArtifactDoc).contentBlobId;
    const blobId =
      existingBlobId && this.hasBlobOnDisk(existingBlobId)
        ? existingBlobId
        : this.writeBlobText(artifact.content);
    return {
      ...artifact,
      content: '',
      contentBlobId: blobId,
    };
  }

  private hydrateArtifact(artifact: PersistedArtifactDoc): ArtifactDoc {
    if (!artifact.contentBlobId) {
      return artifact;
    }
    const content = artifact.content || this.readBlobText(artifact.contentBlobId) || '';
    const { contentBlobId: _dropped, ...rest } = artifact;
    return {
      ...rest,
      content,
    };
  }

  // ---- Bounded LRU Shard Cache ----

  private touchShard(shard: CachedShard): void {
    if (this.shardCache.has(shard.conversationId)) {
      this.shardCache.delete(shard.conversationId);
    }
    this.shardCache.set(shard.conversationId, shard);
  }

  private evictCleanShardsIfNeeded(): void {
    if (this.shardCache.size <= this.maxCachedShards) return;
    for (const [id, entry] of this.shardCache.entries()) {
      if (this.shardCache.size <= this.maxCachedShards) break;
      if (entry.dirty || entry.saveTimer !== null || entry.writeInFlight !== null) {
        continue;
      }
      this.shardCache.delete(id);
    }
  }

  private loadShard(conversationId: string): CachedShard {
    const cached = this.shardCache.get(conversationId);
    if (cached) {
      this.touchShard(cached);
      return cached;
    }

    const shardPath = this.getShardPath(conversationId);
    const parsed = existsSync(shardPath)
      ? readJsonSafe<ConversationShardFile>(
          shardPath,
          {
            schemaVersion: WORKSPACE_SCHEMA_VERSION,
            conversationId,
            items: [],
            artifacts: [],
          },
          isConversationShardFile
        )
      : {
          schemaVersion: WORKSPACE_SCHEMA_VERSION,
          conversationId,
          items: [],
          artifacts: [],
        };

    const items = parsed.items;
    const shard: CachedShard = {
      conversationId,
      items,
      itemIndexById: buildItemIndexMap(items),
      artifacts: parsed.artifacts,
      dirty: false,
      writeGen: 0,
      persistedGen: 0,
      saveTimer: null,
      saveDueAt: 0,
      pendingDelayMs: COMMIT_SHARD_SAVE_DELAY_MS,
      writeInFlight: null,
    };

    this.touchShard(shard);
    this.evictCleanShardsIfNeeded();
    return shard;
  }

  // ---- Non-Spinning Async Flush & Scheduling ----

  private scheduleIndexSave(delayMs: number): void {
    this.indexDirty = true;
    this.indexWriteGen += 1;
    if (delayMs <= 0) {
      if (this.indexSaveTimer) {
        clearTimeout(this.indexSaveTimer);
        this.indexSaveTimer = null;
        this.indexSaveDueAt = 0;
      }
      void this.flushIndexAsync({ drainAll: true });
      return;
    }
    const nextDue = Date.now() + delayMs;
    if (this.indexSaveTimer && nextDue < this.indexSaveDueAt) {
      clearTimeout(this.indexSaveTimer);
      this.indexSaveTimer = null;
      this.indexPendingDelayMs = delayMs;
    } else if (!this.indexSaveTimer) {
      this.indexPendingDelayMs = delayMs;
    }
    if (!this.indexSaveTimer) {
      this.indexSaveDueAt = nextDue;
      this.indexSaveTimer = setTimeout(() => {
        this.indexSaveTimer = null;
        this.indexSaveDueAt = 0;
        void this.flushIndexAsync({ drainAll: false });
      }, delayMs);
      this.indexSaveTimer.unref?.();
    }
  }

  private async flushIndexAsync(options?: { drainAll?: boolean }): Promise<void> {
    const drainAll = options?.drainAll ?? true;
    if (this.indexSaveTimer) {
      clearTimeout(this.indexSaveTimer);
      this.indexSaveTimer = null;
      this.indexSaveDueAt = 0;
    }
    if (this.indexWriteInFlight) {
      await this.indexWriteInFlight;
      if (drainAll && (this.indexDirty || this.indexPersistedGen < this.indexWriteGen)) {
        await this.flushIndexAsync({ drainAll: true });
      }
      return;
    }
    if (!this.indexDirty && this.indexPersistedGen >= this.indexWriteGen) return;

    const task = (async () => {
      do {
        const targetGen = this.indexWriteGen;
        this.indexDirty = false;
        const payload = JSON.stringify(this.index);
        const tmp = `${this.indexPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
        try {
          await writeFile(tmp, payload, 'utf-8');
          if (targetGen <= this.indexPersistedGen) {
            await unlink(tmp).catch(() => {});
            break;
          }
          await renameAsyncWithRetry(tmp, this.indexPath);
          this.indexPersistedGen = Math.max(this.indexPersistedGen, targetGen);
          this.indexFlushRetries = 0;
        } catch (err) {
          console.error('[storage] flushIndexAsync failed:', err);
          await unlink(tmp).catch(() => {});
          this.indexDirty = true;
          this.indexFlushRetries += 1;
          if (this.indexFlushRetries <= 5) {
            const backoff = Math.min(30_000, 3_000 * 2 ** (this.indexFlushRetries - 1));
            this.scheduleIndexSave(backoff);
          } else {
            console.error('[storage] flushIndexAsync exceeded max retries (5); pausing automatic retries.');
          }
          return;
        }
      } while (drainAll && (this.indexDirty || this.indexPersistedGen < this.indexWriteGen));

      if (!drainAll && (this.indexDirty || this.indexPersistedGen < this.indexWriteGen)) {
        const delay = Math.max(100, this.indexPendingDelayMs);
        if (!this.indexSaveTimer) {
          this.indexSaveDueAt = Date.now() + delay;
          this.indexSaveTimer = setTimeout(() => {
            this.indexSaveTimer = null;
            this.indexSaveDueAt = 0;
            void this.flushIndexAsync({ drainAll: false });
          }, delay);
          this.indexSaveTimer.unref?.();
        }
      }
    })().finally(() => {
      this.indexWriteInFlight = null;
    });

    this.indexWriteInFlight = task;
    await task;
  }

  private flushIndexSync(): void {
    if (this.indexSaveTimer) {
      clearTimeout(this.indexSaveTimer);
      this.indexSaveTimer = null;
      this.indexSaveDueAt = 0;
    }
    if (!this.indexDirty && this.indexPersistedGen >= this.indexWriteGen) return;
    const targetGen = this.indexWriteGen;
    this.indexDirty = false;
    try {
      atomicWriteJsonCompactSync(this.indexPath, this.index);
      this.indexPersistedGen = Math.max(this.indexPersistedGen, targetGen);
    } catch (err) {
      console.error('[storage] flushIndexSync failed:', err);
      this.indexDirty = true;
    }
  }

  private scheduleShardSave(shard: CachedShard, delayMs: number): void {
    shard.dirty = true;
    shard.writeGen += 1;
    if (delayMs <= 0) {
      if (shard.saveTimer) {
        clearTimeout(shard.saveTimer);
        shard.saveTimer = null;
        shard.saveDueAt = 0;
      }
      void this.flushShardAsync(shard, { drainAll: true });
      return;
    }

    const nextDue = Date.now() + delayMs;
    if (shard.saveTimer && nextDue < shard.saveDueAt) {
      clearTimeout(shard.saveTimer);
      shard.saveTimer = null;
      shard.pendingDelayMs = delayMs;
    } else if (!shard.saveTimer) {
      shard.pendingDelayMs = delayMs;
    }

    if (!shard.saveTimer) {
      shard.saveDueAt = nextDue;
      shard.saveTimer = setTimeout(() => {
        shard.saveTimer = null;
        shard.saveDueAt = 0;
        void this.flushShardAsync(shard, { drainAll: false });
      }, delayMs);
      shard.saveTimer.unref?.();
    }
  }

  private async flushShardAsync(
    shard: CachedShard,
    options?: { drainAll?: boolean }
  ): Promise<void> {
    const drainAll = options?.drainAll ?? true;
    if (shard.saveTimer) {
      clearTimeout(shard.saveTimer);
      shard.saveTimer = null;
      shard.saveDueAt = 0;
    }
    if (this.deletedConversationIds.has(shard.conversationId)) {
      shard.dirty = false;
      return;
    }
    if (shard.writeInFlight) {
      await shard.writeInFlight;
      if (
        drainAll &&
        !this.deletedConversationIds.has(shard.conversationId) &&
        (shard.dirty || shard.persistedGen < shard.writeGen)
      ) {
        await this.flushShardAsync(shard, { drainAll: true });
      }
      return;
    }
    if (!shard.dirty && shard.persistedGen >= shard.writeGen) return;

    const shardPath = this.getShardPath(shard.conversationId);
    const task = (async () => {
      do {
        if (this.deletedConversationIds.has(shard.conversationId)) {
          shard.dirty = false;
          return;
        }
        const targetGen = shard.writeGen;
        shard.dirty = false;
        const payload = JSON.stringify({
          schemaVersion: WORKSPACE_SCHEMA_VERSION,
          conversationId: shard.conversationId,
          items: shard.items,
          artifacts: shard.artifacts,
        } satisfies ConversationShardFile);
        const tmp = `${shardPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
        try {
          await writeFile(tmp, payload, 'utf-8');
          if (
            this.deletedConversationIds.has(shard.conversationId) ||
            targetGen <= shard.persistedGen
          ) {
            await unlink(tmp).catch(() => {});
            break;
          }
          await renameAsyncWithRetry(tmp, shardPath);
          if (this.deletedConversationIds.has(shard.conversationId)) {
            await unlink(shardPath).catch(() => {});
            break;
          }
          shard.persistedGen = Math.max(shard.persistedGen, targetGen);
          this.shardFlushRetries.delete(shard.conversationId);
        } catch (err) {
          console.error(`[storage] flushShardAsync(${shard.conversationId}) failed:`, err);
          await unlink(tmp).catch(() => {});
          shard.dirty = true;
          const retries = (this.shardFlushRetries.get(shard.conversationId) ?? 0) + 1;
          this.shardFlushRetries.set(shard.conversationId, retries);
          if (retries <= 5) {
            const backoff = Math.min(30_000, 3_000 * 2 ** (retries - 1));
            this.scheduleShardSave(shard, backoff);
          } else {
            console.error(
              `[storage] flushShardAsync(${shard.conversationId}) exceeded max retries (5); pausing automatic retries.`
            );
          }
          return;
        }
      } while (
        drainAll &&
        !this.deletedConversationIds.has(shard.conversationId) &&
        (shard.dirty || shard.persistedGen < shard.writeGen)
      );

      if (
        !drainAll &&
        !this.deletedConversationIds.has(shard.conversationId) &&
        (shard.dirty || shard.persistedGen < shard.writeGen)
      ) {
        const delay = Math.max(100, shard.pendingDelayMs);
        if (!shard.saveTimer) {
          shard.saveDueAt = Date.now() + delay;
          shard.saveTimer = setTimeout(() => {
            shard.saveTimer = null;
            shard.saveDueAt = 0;
            void this.flushShardAsync(shard, { drainAll: false });
          }, delay);
        }
      }
    })().finally(() => {
      shard.writeInFlight = null;
      this.evictCleanShardsIfNeeded();
    });

    shard.writeInFlight = task;
    await task;
  }

  private flushShardSync(shard: CachedShard): void {
    if (shard.saveTimer) {
      clearTimeout(shard.saveTimer);
      shard.saveTimer = null;
      shard.saveDueAt = 0;
    }
    if (this.deletedConversationIds.has(shard.conversationId)) {
      shard.dirty = false;
      return;
    }
    if (!shard.dirty && shard.persistedGen >= shard.writeGen) return;
    const targetGen = shard.writeGen;
    shard.dirty = false;
    try {
      atomicWriteJsonCompactSync(this.getShardPath(shard.conversationId), {
        schemaVersion: WORKSPACE_SCHEMA_VERSION,
        conversationId: shard.conversationId,
        items: shard.items,
        artifacts: shard.artifacts,
      } satisfies ConversationShardFile);
      shard.persistedGen = Math.max(shard.persistedGen, targetGen);
    } catch (err) {
      console.error(`[storage] flushShardSync(${shard.conversationId}) failed:`, err);
      shard.dirty = true;
    }
  }

  async flushConversationAsync(conversationId: string): Promise<void> {
    const shard = this.shardCache.get(conversationId);
    await Promise.all([
      shard ? this.flushShardAsync(shard, { drainAll: true }) : Promise.resolve(),
      this.flushIndexAsync({ drainAll: true }),
    ]);
  }

  async flushAllAsync(): Promise<void> {
    const shards = Array.from(this.shardCache.values());
    await Promise.all([
      this.flushIndexAsync({ drainAll: true }),
      ...shards.map((shard) => this.flushShardAsync(shard, { drainAll: true })),
    ]);
  }

  flushAllSync(): void {
    this.flushIndexSync();
    for (const shard of this.shardCache.values()) {
      this.flushShardSync(shard);
    }
  }

  // ---- Projects ----

  getProjectById(projectId: string): WorkspaceProject | undefined {
    return this.index.projects.find((p) => p.id === projectId) ?? this.index.projects[0];
  }

  getProjectRootById(projectId?: string): string | undefined {
    const proj = projectId
      ? this.index.projects.find((p) => p.id === projectId) ?? this.index.projects[0]
      : this.index.projects[0];
    return proj?.rootPath;
  }

  listProjects(): WorkspaceProject[] {
    return this.index.projects.map((p) => ({
      ...p,
      gitBranch: this.detectGitBranch?.(p.rootPath) ?? p.gitBranch,
    }));
  }

  createProject(input: { name: string; rootPath?: string }): WorkspaceProject {
    const now = new Date().toISOString();
    const clean = input.name.trim();
    const project: WorkspaceProject = {
      id: `proj_${randomUUID().slice(0, 12)}`,
      name: clean,
      shortName: clean.split('·')[0]?.trim() || clean,
      rootPath: input.rootPath,
      gitBranch: this.detectGitBranch?.(input.rootPath),
      createdAt: now,
      updatedAt: now,
    };
    this.index.projects.push(project);
    this.scheduleIndexSave(INDEX_MUTATION_SAVE_DELAY_MS);
    return project;
  }

  updateProject(
    projectId: string,
    patch: Partial<Pick<WorkspaceProject, 'name' | 'rootPath'>>
  ): WorkspaceProject {
    const idx = this.index.projects.findIndex((p) => p.id === projectId);
    if (idx === -1) throw new Error(`Project not found: ${projectId}`);
    const cur = this.index.projects[idx]!;
    const cleanName = patch.name !== undefined ? patch.name.trim() || cur.name : cur.name;
    const nextRootPath = patch.rootPath !== undefined ? patch.rootPath : cur.rootPath;
    const next: WorkspaceProject = {
      ...cur,
      name: cleanName,
      shortName: cleanName.split('·')[0]?.trim() || cleanName,
      rootPath: nextRootPath,
      gitBranch: this.detectGitBranch?.(nextRootPath),
      updatedAt: new Date().toISOString(),
    };
    this.index.projects[idx] = next;
    this.scheduleIndexSave(INDEX_MUTATION_SAVE_DELAY_MS);
    return next;
  }

  deleteProject(projectId: string): void {
    if (this.index.projects.length <= 1) return;
    const remaining = this.index.projects.filter((p) => p.id !== projectId);
    if (remaining.length === 0) return;
    const fallbackProjectId = remaining[0]!.id;
    this.index.projects = remaining;
    this.index.conversations = this.index.conversations.map((c) =>
      c.projectId === projectId ? { ...c, projectId: fallbackProjectId } : c
    );
    this.scheduleIndexSave(INDEX_MUTATION_SAVE_DELAY_MS);
  }

  // ---- Conversations, Items & Artifacts ----

  listConversations(projectId?: string): Conversation[] {
    const list = this.index.conversations;
    return projectId ? list.filter((c) => c.projectId === projectId) : list;
  }

  createConversation(input: {
    projectId: string;
    title?: string;
    titleSource?: ConversationTitleSource;
    modelId?: string;
    thinkingEffort?: ThinkingEffort | null;
  }): Conversation {
    const now = new Date().toISOString();
    const conv: Conversation = {
      id: `conv_${randomUUID().slice(0, 12)}`,
      projectId: input.projectId,
      title: input.title?.trim() || '新对话',
      titleSource: input.titleSource ?? 'placeholder',
      pinned: false,
      archived: false,
      modelId: input.modelId ?? 'gemini-4-neon',
      thinkingEffort: input.thinkingEffort ?? null,
      createdAt: now,
      updatedAt: now,
    };
    this.deletedConversationIds.delete(conv.id);
    this.index.conversations.unshift(conv);
    this.scheduleIndexSave(INDEX_MUTATION_SAVE_DELAY_MS);
    return conv;
  }

  updateConversation(
    conversationId: string,
    patch: Partial<
      Pick<
        Conversation,
        'title' | 'titleSource' | 'titleAutoGeneratedAtTurn' | 'pinned' | 'archived' | 'projectId'
      >
    >,
    options?: { preserveUpdatedAt?: boolean }
  ): Conversation {
    const idx = this.index.conversations.findIndex((c) => c.id === conversationId);
    if (idx === -1) throw new Error(`Conversation ${conversationId} not found`);
    const cur = this.index.conversations[idx]!;
    const cleanTitle = patch.title !== undefined ? patch.title.trim() || cur.title : undefined;
    const inferredTitleSource: ConversationTitleSource | undefined =
      patch.titleSource !== undefined
        ? patch.titleSource
        : cleanTitle !== undefined && cleanTitle !== cur.title
          ? 'manual'
          : cur.titleSource;

    const updated: Conversation = {
      ...cur,
      ...patch,
      ...(cleanTitle !== undefined ? { title: cleanTitle } : {}),
      ...(inferredTitleSource !== undefined ? { titleSource: inferredTitleSource } : {}),
      updatedAt: options?.preserveUpdatedAt ? cur.updatedAt : new Date().toISOString(),
    };
    this.index.conversations[idx] = updated;
    this.scheduleIndexSave(INDEX_MUTATION_SAVE_DELAY_MS);
    return updated;
  }

  getConversationRevision(conversationId: string): number {
    return this.conversationRevisions.get(conversationId) ?? 0;
  }

  private bumpConversationRevision(conversationId: string): void {
    this.conversationRevisions.set(
      conversationId,
      (this.conversationRevisions.get(conversationId) ?? 0) + 1
    );
  }

  deleteConversation(conversationId: string): RemovedAssetsResult {
    return this.deleteConversations([conversationId]);
  }

  deleteConversations(conversationIds: string[]): RemovedAssetsResult {
    const uniqueIds = Array.from(new Set(conversationIds)).filter(Boolean);
    const removedBlobIds = new Set<string>();
    const removedDocIds = new Set<string>();
    if (uniqueIds.length === 0) {
      return { removedBlobIds, removedDocIds };
    }

    const idSet = new Set(uniqueIds);
    let removedAnyConv = false;

    for (const id of uniqueIds) {
      this.deletedConversationIds.add(id);

      const cached = this.shardCache.get(id);
      const shardPath = this.getShardPath(id);
      if (cached) {
        collectAssetsFromItemsAndArtifacts(
          cached.items,
          cached.artifacts,
          removedBlobIds,
          removedDocIds
        );
        if (cached.saveTimer) {
          clearTimeout(cached.saveTimer);
          cached.saveTimer = null;
        }
        cached.dirty = false;
        this.shardCache.delete(id);
      } else if (existsSync(shardPath)) {
        const diskShard = readJsonSafe<ConversationShardFile | null>(
          shardPath,
          null,
          isConversationShardFile
        );
        if (diskShard) {
          collectAssetsFromItemsAndArtifacts(
            diskShard.items,
            diskShard.artifacts,
            removedBlobIds,
            removedDocIds
          );
        }
      }

      try {
        if (existsSync(shardPath)) {
          unlinkSync(shardPath);
        }
      } catch (err) {
        console.warn(`[storage] Failed to unlink shard for ${id}:`, err);
      }
      this.bumpConversationRevision(id);
    }

    const prevLen = this.index.conversations.length;
    this.index.conversations = this.index.conversations.filter((c) => !idSet.has(c.id));
    if (this.index.conversations.length !== prevLen) {
      removedAnyConv = true;
    }

    if (removedAnyConv) {
      this.scheduleIndexSave(INDEX_MUTATION_SAVE_DELAY_MS);
    }

    return { removedBlobIds, removedDocIds };
  }

  getConversationItems(
    conversationId: string,
    options?: { hydrateBlobs?: boolean }
  ): ConversationItem[] {
    const shard = this.loadShard(conversationId);
    if (options?.hydrateBlobs === false) {
      return [...shard.items];
    }
    return shard.items.map((it) => this.hydrateItem(it));
  }

  truncateConversationBeforeTurn(
    conversationId: string,
    turnId: string
  ): RemovedAssetsResult {
    const removedBlobIds = new Set<string>();
    const removedDocIds = new Set<string>();

    const shard = this.loadShard(conversationId);
    if (shard.items.length === 0) {
      return { removedBlobIds, removedDocIds };
    }
    const idx = shard.items.findIndex((i) => i.turnId === turnId);
    if (idx === -1) {
      return { removedBlobIds, removedDocIds };
    }

    const removedItems = shard.items.slice(idx);
    collectAssetsFromItemsAndArtifacts(removedItems, [], removedBlobIds, removedDocIds);

    shard.items.length = idx;
    shard.itemIndexById = buildItemIndexMap(shard.items);
    this.bumpConversationRevision(conversationId);

    const convIdx = this.index.conversations.findIndex((c) => c.id === conversationId);
    if (convIdx >= 0) {
      const conv = this.index.conversations[convIdx]!;
      const remainingCompleted = countCompletedConversationTurns(shard.items);
      if (
        conv.titleAutoGeneratedAtTurn !== undefined &&
        conv.titleAutoGeneratedAtTurn > remainingCompleted
      ) {
        this.index.conversations[convIdx] = {
          ...conv,
          titleAutoGeneratedAtTurn: remainingCompleted > 0 ? remainingCompleted : undefined,
          titleSource:
            conv.titleSource === 'manual'
              ? 'manual'
              : remainingCompleted === 0
                ? 'placeholder'
                : conv.titleSource,
        };
        this.scheduleIndexSave(INDEX_MUTATION_SAVE_DELAY_MS);
      }
    }

    this.scheduleShardSave(shard, COMMIT_SHARD_SAVE_DELAY_MS);
    return { removedBlobIds, removedDocIds };
  }

  appendConversationItem(
    conversationId: string,
    item: ConversationItem,
    options?: { streaming?: boolean }
  ): void {
    const convIdx = this.index.conversations.findIndex((c) => c.id === conversationId);
    if (convIdx === -1) return;

    const shard = this.loadShard(conversationId);
    const persistedItem = this.dehydrateItem(item);
    const existingIdx = shard.itemIndexById.get(persistedItem.id);
    if (existingIdx !== undefined) {
      shard.items[existingIdx] = persistedItem;
    } else {
      shard.itemIndexById.set(persistedItem.id, shard.items.length);
      shard.items.push(persistedItem);
    }

    const conv = this.index.conversations[convIdx]!;
    this.index.conversations[convIdx] = { ...conv, updatedAt: new Date().toISOString() };
    this.bumpConversationRevision(conversationId);

    const delayMs = options?.streaming
      ? STREAMING_SHARD_SAVE_DELAY_MS
      : COMMIT_SHARD_SAVE_DELAY_MS;
    this.scheduleShardSave(shard, delayMs);
    this.scheduleIndexSave(INDEX_TOUCH_SAVE_DELAY_MS);
  }

  replaceConversationItems(
    conversationId: string,
    items: ConversationItem[]
  ): RemovedAssetsResult {
    const removedBlobIds = new Set<string>();
    const removedDocIds = new Set<string>();

    const convIdx = this.index.conversations.findIndex((c) => c.id === conversationId);
    if (convIdx === -1) {
      return { removedBlobIds, removedDocIds };
    }

    const shard = this.loadShard(conversationId);
    const oldBlobs = new Set<string>();
    const oldDocs = new Set<string>();
    collectAssetsFromItemsAndArtifacts(shard.items, [], oldBlobs, oldDocs);

    const nextItems = items.map((it) => this.dehydrateItem(it));
    const newBlobs = new Set<string>();
    const newDocs = new Set<string>();
    collectAssetsFromItemsAndArtifacts(nextItems, [], newBlobs, newDocs);

    for (const b of oldBlobs) {
      if (!newBlobs.has(b)) removedBlobIds.add(b);
    }
    for (const d of oldDocs) {
      if (!newDocs.has(d)) removedDocIds.add(d);
    }

    shard.items = nextItems;
    shard.itemIndexById = buildItemIndexMap(nextItems);
    this.bumpConversationRevision(conversationId);
    this.scheduleShardSave(shard, COMMIT_SHARD_SAVE_DELAY_MS);
    return { removedBlobIds, removedDocIds };
  }

  repairConversationHistory(
    conversationId: string,
    reason = '工具调用因上次会话异常中断而未完成执行。',
    options?: { hydrateBlobs?: boolean }
  ): ConversationItem[] {
    const shard = this.loadShard(conversationId);
    if (shard.items.length === 0) return [];
    const repaired = repairInterruptedHistory(shard.items, {
      reason,
      status: 'cancelled',
    });
    if (repaired.changed) {
      this.replaceConversationItems(conversationId, repaired.items);
    }
    const targetItems = shard.items;
    if (options?.hydrateBlobs === false) {
      return [...targetItems];
    }
    return targetItems.map((it) => this.hydrateItem(it));
  }

  listArtifacts(conversationId: string): ArtifactDoc[] {
    const shard = this.loadShard(conversationId);
    return shard.artifacts.map((art) => this.hydrateArtifact(art));
  }

  upsertArtifact(conversationId: string, artifact: ArtifactDoc): void {
    const convExists = this.index.conversations.some((c) => c.id === conversationId);
    if (!convExists) return;

    const shard = this.loadShard(conversationId);
    const persistedArtifact = this.dehydrateArtifact(artifact);
    const idx = shard.artifacts.findIndex((a) => a.id === persistedArtifact.id);
    if (idx >= 0) {
      shard.artifacts[idx] = persistedArtifact;
    } else {
      shard.artifacts.push(persistedArtifact);
    }
    this.scheduleShardSave(shard, COMMIT_SHARD_SAVE_DELAY_MS);
  }

  // ---- Garbage Collection & Asset Auditing ----

  async collectReferencedAssets(): Promise<ReferencedAssetsResult> {
    const blobIds = new Set<string>();
    const docIds = new Set<string>();

    const convIds = this.index.conversations.map((c) => c.id);
    for (const convId of convIds) {
      const cached = this.shardCache.get(convId);
      if (cached) {
        collectAssetsFromItemsAndArtifacts(cached.items, cached.artifacts, blobIds, docIds);
        continue;
      }
      const shardPath = this.getShardPath(convId);
      try {
        const raw = await readFile(shardPath, 'utf-8');
        const parsed: unknown = JSON.parse(raw);
        if (isConversationShardFile(parsed)) {
          collectAssetsFromItemsAndArtifacts(parsed.items, parsed.artifacts, blobIds, docIds);
        }
      } catch {
        // Missing or unreadable shard
      }
    }

    return { blobIds, docIds };
  }

  async pruneOrphanedBlobs(options?: {
    referencedBlobIds?: ReadonlySet<string>;
    onlyBlobIds?: ReadonlySet<string>;
    minAgeMs?: number;
  }): Promise<string[]> {
    this.gcInProgress = true;
    this.gcWriteBarrierBlobIds.clear();
    let referencedBlobIds: ReadonlySet<string>;
    try {
      referencedBlobIds =
        options?.referencedBlobIds ?? (await this.collectReferencedAssets()).blobIds;
    } finally {
      this.gcInProgress = false;
    }

    let entries;
    try {
      entries = await readdir(this.blobsDir, { withFileTypes: true });
    } catch (err) {
      this.gcWriteBarrierBlobIds.clear();
      if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
        return [];
      }
      throw err;
    }

    const removed: string[] = [];
    const now = Date.now();
    const minAgeMs = options?.minAgeMs ?? 0;

    for (const ent of entries) {
      if (!ent.isFile()) continue;
      const blobId = ent.name;
      if (!BLOB_ID_RE.test(blobId)) continue;
      if (referencedBlobIds.has(blobId) || this.gcWriteBarrierBlobIds.has(blobId)) continue;
      if (options?.onlyBlobIds && !options.onlyBlobIds.has(blobId)) continue;

      const recentlyWrittenAt = this.recentlyWrittenBlobIds.get(blobId);
      if (recentlyWrittenAt !== undefined) {
        if (now - recentlyWrittenAt < RECENT_BLOB_GRACE_MS) {
          continue;
        }
        this.recentlyWrittenBlobIds.delete(blobId);
      }

      const blobPath = this.getBlobPath(blobId);
      if (!blobPath) continue;

      if (minAgeMs > 0) {
        try {
          const st = await stat(blobPath);
          if (now - st.mtimeMs < minAgeMs) {
            continue;
          }
        } catch {
          continue;
        }
      }

      try {
        await unlink(blobPath);
        this.knownBlobIds.delete(blobId);
        removed.push(blobId);
      } catch {
        // Ignore ENOENT or transient unlink errors
      }
    }

    this.gcWriteBarrierBlobIds.clear();
    return removed;
  }

  getCachedShardCount(): number {
    return this.shardCache.size;
  }
}
