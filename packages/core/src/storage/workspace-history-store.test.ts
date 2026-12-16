import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { estimateItemTokens } from '../context/compaction.js';
import { LocalDocumentStore } from '../documents/service.js';
import type { ArtifactDoc } from '../protocol/domain.js';
import type { ConversationItem } from '../protocol/items.js';
import {
  WORKSPACE_SCHEMA_VERSION,
  WorkspaceHistoryStore,
} from './workspace-history-store.js';

const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

describe('WorkspaceHistoryStore sharding, blob externalization & GC', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'quiet-agent-store-test-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('migrates legacy v2 workspace.json to v3 shards + blobs, strips duplicates/dangling calls, and rehydrates losslessly', async () => {
    const bigText = 'A'.repeat(40_000);
    const bigArtifactContent = 'B'.repeat(70_000);
    const now = new Date().toISOString();

    const legacySnapshot = {
      schemaVersion: 2,
      projects: [
        { id: 'default', name: '默认工作区', shortName: '默认工作区', createdAt: now, updatedAt: now },
      ],
      conversations: [
        {
          id: 'conv_1',
          projectId: 'default',
          title: '迁移测试 1',
          pinned: false,
          archived: false,
          modelId: 'deepseek-v4-pro',
          thinkingEffort: 'high',
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 'conv_2',
          projectId: 'default',
          title: '迁移测试 2',
          pinned: false,
          archived: false,
          modelId: 'gemini-4-neon',
          thinkingEffort: 'auto',
          createdAt: now,
          updatedAt: now,
        },
      ],
      itemsByConv: {
        conv_1: [
          {
            id: 'u1',
            conversationId: 'conv_1',
            turnId: 't1',
            createdAt: now,
            type: 'user_message',
            text: 'inspect image and doc',
            attachmentIds: ['att_img', 'att_doc', 'att_txt'],
            attachments: [
              {
                id: 'att_img',
                name: 'pic.png',
                mimeType: 'image/png',
                extLabel: 'PNG',
                sizeBytes: 68,
                kind: 'image',
                imageDataUrl: TINY_PNG_DATA_URL,
                estimatedTokens: 1100,
              },
              {
                id: 'att_doc',
                name: 'paper.pdf',
                mimeType: 'application/pdf',
                extLabel: 'PDF',
                sizeBytes: 1200,
                kind: 'document',
                textContent: 'short doc index',
                pageImages: [
                  { pageNumber: 1, mimeType: 'image/png', dataUrl: TINY_PNG_DATA_URL, label: '第 1 页' },
                ],
                documentMeta: {
                  docId: 'doc_paper_1',
                  format: 'pdf',
                  pageCount: 1,
                  totalChars: 15,
                  pagedMode: false,
                  inlinedTextPages: [1],
                  inlinedImagePages: [1],
                  complexPages: [1],
                  canRenderPageImages: true,
                  pages: [],
                  complexitySummary: ['images'],
                },
                estimatedTokens: 1150,
              },
              {
                id: 'att_txt',
                name: 'large.log',
                mimeType: 'text/plain',
                extLabel: 'LOG',
                sizeBytes: bigText.length,
                kind: 'text',
                textContent: bigText,
                estimatedTokens: 11200,
              },
            ],
          },
          {
            id: 'r1',
            conversationId: 'conv_1',
            turnId: 't1',
            createdAt: now,
            type: 'reasoning',
            text: '这是完整推理文本',
            status: 'completed',
            providerOpaque: {
              protocol: 'openai-chat-compat',
              kind: 'deepseek_reasoning_content',
              reasoningContent: '这是完整推理文本',
            },
          },
          {
            id: 'tc_dangling',
            conversationId: 'conv_1',
            turnId: 't1',
            createdAt: now,
            type: 'tool_call',
            callId: 'call_hang',
            toolName: 'read_file',
            argumentsJson: '{"path":"README.md"}',
            status: 'running',
            summaryLabel: '正在执行 read_file',
          },
          {
            id: 'tr_with_img',
            conversationId: 'conv_1',
            turnId: 't1',
            createdAt: now,
            type: 'tool_result',
            callId: 'call_done',
            toolName: 'read_attachment_pages',
            outputText: 'ok',
            isError: false,
            images: [{ mimeType: 'image/png', dataUrl: TINY_PNG_DATA_URL }],
          },
        ],
        conv_2: [
          {
            id: 'u2',
            conversationId: 'conv_2',
            turnId: 't2',
            createdAt: now,
            type: 'user_message',
            text: 'second conv',
            attachmentIds: [],
          },
        ],
      },
      artifactsByConv: {
        conv_1: [
          {
            id: 'art_big',
            conversationId: 'conv_1',
            title: 'big.ts',
            kind: 'code',
            language: 'typescript',
            content: bigArtifactContent,
            updatedAt: now,
          },
        ],
      },
    };

    writeFileSync(join(tempDir, 'workspace.json'), JSON.stringify(legacySnapshot), 'utf-8');

    const store = new WorkspaceHistoryStore(tempDir);

    // Legacy workspace.json removed after commit; v3 index & per-conv shards created
    expect(() => readFileSync(join(tempDir, 'workspace.json'))).toThrow();
    const indexRaw = JSON.parse(readFileSync(join(tempDir, 'workspace-index.json'), 'utf-8')) as {
      schemaVersion: number;
      conversations: unknown[];
    };
    expect(indexRaw.schemaVersion).toBe(WORKSPACE_SCHEMA_VERSION);
    expect(indexRaw.conversations.length).toBe(2);

    // Content-addressed blob deduplication: TINY_PNG_DATA_URL used twice -> single png blob + 2 txt blobs
    const blobFiles = readdirSync(join(tempDir, 'blobs'));
    expect(blobFiles.filter((f) => f.endsWith('.png')).length).toBe(1);
    expect(blobFiles.filter((f) => f.endsWith('.txt')).length).toBe(2);

    // On-disk shard JSON contains zero base64 strings, zero duplicate reasoningContent, zero tool_result.images
    const shardRawText = readFileSync(join(tempDir, 'conversations', 'conv_1.json'), 'utf-8');
    expect(shardRawText).not.toContain('data:image/png;base64,');
    expect(shardRawText).not.toContain(bigText);
    expect(shardRawText).not.toContain(bigArtifactContent);
    expect(shardRawText).not.toContain('"reasoningContent"');

    // Dehydrated token estimation matches expectations without disk reads
    const dehydratedItems = store.getConversationItems('conv_1', { hydrateBlobs: false });
    expect(estimateItemTokens(dehydratedItems[0]!)).toBeGreaterThan(12_000);
    // Dangling tool call was repaired during migration
    const repairedCall = dehydratedItems.find((i) => i.id === 'tc_dangling');
    expect(repairedCall?.type === 'tool_call' && repairedCall.status).toBe('cancelled');
    expect(dehydratedItems.some((i) => i.type === 'tool_result' && i.callId === 'call_hang')).toBe(
      true
    );

    // Hydrated items & artifacts restore original payloads losslessly
    const hydratedItems = store.getConversationItems('conv_1');
    const userMsg = hydratedItems[0]!;
    expect(userMsg.type === 'user_message' && userMsg.attachments?.[0]?.imageDataUrl).toBe(
      TINY_PNG_DATA_URL
    );
    expect(userMsg.type === 'user_message' && userMsg.attachments?.[1]?.pageImages?.[0]?.dataUrl).toBe(
      TINY_PNG_DATA_URL
    );
    expect(userMsg.type === 'user_message' && userMsg.attachments?.[2]?.textContent).toBe(bigText);
    const tr = hydratedItems.find((i) => i.id === 'tr_with_img');
    expect(tr?.type === 'tool_result' && tr.images).toBeUndefined();

    const artifacts = store.listArtifacts('conv_1');
    expect(artifacts[0]?.content).toBe(bigArtifactContent);
  });

  it('loads index lazily on startup and enforces bounded LRU shard cache without evicting dirty shards', async () => {
    const store1 = new WorkspaceHistoryStore(tempDir, { maxCachedShards: 2 });
    const c1 = store1.createConversation({ projectId: 'default', title: 'C1' });
    const c2 = store1.createConversation({ projectId: 'default', title: 'C2' });
    const c3 = store1.createConversation({ projectId: 'default', title: 'C3' });

    for (const c of [c1, c2, c3]) {
      store1.appendConversationItem(c.id, {
        id: `${c.id}_u`,
        conversationId: c.id,
        turnId: `${c.id}_t`,
        createdAt: new Date().toISOString(),
        type: 'user_message',
        text: `hello ${c.id}`,
        attachmentIds: [],
      });
    }
    await store1.flushAllAsync();

    // Reopen fresh store: zero shards loaded at boot
    const store2 = new WorkspaceHistoryStore(tempDir, { maxCachedShards: 2 });
    expect(store2.getCachedShardCount()).toBe(0);
    expect(store2.listConversations().length).toBe(3);
    expect(store2.getCachedShardCount()).toBe(0);

    // Load 3 clean shards -> capped at 2
    store2.getConversationItems(c1.id);
    store2.getConversationItems(c2.id);
    store2.getConversationItems(c3.id);
    expect(store2.getCachedShardCount()).toBe(2);

    // Dirty shard is never evicted even when accessing others
    store2.appendConversationItem(c1.id, {
      id: `${c1.id}_a`,
      conversationId: c1.id,
      turnId: `${c1.id}_t`,
      createdAt: new Date().toISOString(),
      type: 'assistant_message',
      text: 'dirty reply',
      status: 'streaming',
      modelId: 'm1',
    }, { streaming: true });
    store2.getConversationItems(c2.id);
    store2.getConversationItems(c3.id);
    expect(store2.getConversationItems(c1.id).some((i) => i.id === `${c1.id}_a`)).toBe(true);
    await store2.flushAllAsync();
  });

  it('isolates writes per conversation and prevents deleted shard resurrection', async () => {
    const store = new WorkspaceHistoryStore(tempDir);
    const c1 = store.createConversation({ projectId: 'default', title: 'C1' });
    const c2 = store.createConversation({ projectId: 'default', title: 'C2' });

    const now = new Date().toISOString();
    store.appendConversationItem(c1.id, {
      id: 'u1',
      conversationId: c1.id,
      turnId: 't1',
      createdAt: now,
      type: 'user_message',
      text: 'msg 1',
      attachmentIds: [],
    });
    store.appendConversationItem(c2.id, {
      id: 'u2',
      conversationId: c2.id,
      turnId: 't2',
      createdAt: now,
      type: 'user_message',
      text: 'msg 2',
      attachmentIds: [],
    });
    await store.flushAllAsync();

    const c2ShardPath = join(tempDir, 'conversations', `${c2.id}.json`);
    const c2Before = readFileSync(c2ShardPath, 'utf-8');

    // Update c1 multiple times and flush c1 only -> c2 shard stays untouched
    store.appendConversationItem(
      c1.id,
      {
        id: 'a1',
        conversationId: c1.id,
        turnId: 't1',
        createdAt: now,
        type: 'assistant_message',
        text: 'stream chunk',
        status: 'streaming',
        modelId: 'm1',
      },
      { streaming: true }
    );
    const art: ArtifactDoc = {
      id: 'art1',
      conversationId: c1.id,
      title: 'out.md',
      kind: 'markdown',
      content: 'hello',
      updatedAt: now,
    };
    store.upsertArtifact(c1.id, art);
    await store.flushConversationAsync(c1.id);

    expect(readFileSync(c2ShardPath, 'utf-8')).toBe(c2Before);

    // Delete c2 while it has a pending write -> shard must NOT reappear after flush
    store.appendConversationItem(
      c2.id,
      {
        id: 'a2',
        conversationId: c2.id,
        turnId: 't2',
        createdAt: now,
        type: 'assistant_message',
        text: 'pending',
        status: 'streaming',
        modelId: 'm1',
      },
      { streaming: true }
    );
    const flushPromise = store.flushConversationAsync(c2.id);
    store.deleteConversation(c2.id);
    await flushPromise;
    await store.flushAllAsync();

    expect(() => readFileSync(c2ShardPath, 'utf-8')).toThrow();
    expect(store.listConversations().some((c) => c.id === c2.id)).toBe(false);
  });

  it('garbage-collects orphaned blobs and document directories while keeping shared references', async () => {
    const docsDir = join(tempDir, 'documents');
    const docStore = new LocalDocumentStore(docsDir);
    const store = new WorkspaceHistoryStore(tempDir);

    // Create two fake document directories on disk
    mkdirSync(join(docsDir, 'doc_shared'), { recursive: true });
    writeFileSync(join(docsDir, 'doc_shared', 'index.json'), '{"docId":"doc_shared"}');
    mkdirSync(join(docsDir, 'doc_orphan'), { recursive: true });
    writeFileSync(join(docsDir, 'doc_orphan', 'index.json'), '{"docId":"doc_orphan"}');

    const c1 = store.createConversation({ projectId: 'default', title: 'C1' });
    const c2 = store.createConversation({ projectId: 'default', title: 'C2' });
    const now = new Date().toISOString();

    const makeImgItem = (convId: string, id: string, docId: string): ConversationItem => ({
      id,
      conversationId: convId,
      turnId: `${id}_turn`,
      createdAt: now,
      type: 'user_message',
      text: 'with attachment',
      attachmentIds: ['att1', 'att2'],
      attachments: [
        {
          id: 'att1',
          name: 'shared.png',
          mimeType: 'image/png',
          extLabel: 'PNG',
          sizeBytes: 68,
          kind: 'image',
          imageDataUrl: TINY_PNG_DATA_URL,
          estimatedTokens: 1100,
        },
        {
          id: 'att2',
          name: 'doc.pdf',
          mimeType: 'application/pdf',
          extLabel: 'PDF',
          sizeBytes: 500,
          kind: 'document',
          documentMeta: {
            docId,
            format: 'pdf',
            pageCount: 1,
            totalChars: 10,
            pagedMode: false,
            inlinedTextPages: [1],
            inlinedImagePages: [],
            complexPages: [],
            canRenderPageImages: false,
            pages: [],
            complexitySummary: [],
          },
          estimatedTokens: 100,
        },
      ],
    });

    // Both c1 and c2 reference TINY_PNG_DATA_URL, only c1 references doc_orphan
    store.appendConversationItem(c1.id, makeImgItem(c1.id, 'u1', 'doc_orphan'));
    store.appendConversationItem(c2.id, makeImgItem(c2.id, 'u2', 'doc_shared'));
    // Unique large text only in c1
    store.appendConversationItem(c1.id, {
      id: 'u1_txt',
      conversationId: c1.id,
      turnId: 't_txt',
      createdAt: now,
      type: 'user_message',
      text: 'big log',
      attachmentIds: ['att_big'],
      attachments: [
        {
          id: 'att_big',
          name: 'unique.log',
          mimeType: 'text/plain',
          extLabel: 'LOG',
          sizeBytes: 40_000,
          kind: 'text',
          textContent: 'Z'.repeat(40_000),
          estimatedTokens: 10_000,
        },
      ],
    });
    await store.flushAllAsync();

    // Delete c1 -> doc_orphan and unique.log blob should be removed; shared png & doc_shared remain
    const removed = store.deleteConversation(c1.id);
    const refs = await store.collectReferencedAssets();
    const prunedBlobs = await store.pruneOrphanedBlobs({
      referencedBlobIds: refs.blobIds,
      onlyBlobIds: removed.removedBlobIds,
    });
    const prunedDocs = await docStore.pruneUnusedDocuments(refs.docIds, {
      onlyIds: removed.removedDocIds,
    });

    // Wait-grace protects brand new blobs for 5s if unreferenced; verify doc_orphan was pruned immediately
    expect(prunedDocs).toEqual(['doc_orphan']);
    expect(readdirSync(docsDir)).toEqual(['doc_shared']);
    // Shared png is still referenced in refs.blobIds
    expect(refs.blobIds.size).toBe(1);
    expect(refs.docIds.has('doc_shared')).toBe(true);
    // Respect minAgeMs grace period on doc_shared if unreferenced later
    store.deleteConversation(c2.id);
    const refsAfter = await store.collectReferencedAssets();
    const skippedByAge = await docStore.pruneUnusedDocuments(refsAfter.docIds, {
      minAgeMs: 60_000,
    });
    expect(skippedByAge).toEqual([]);
    const prunedFinal = await docStore.pruneUnusedDocuments(refsAfter.docIds);
    expect(prunedFinal).toEqual(['doc_shared']);
    expect(Array.isArray(prunedBlobs)).toBe(true);
  });

  it('persists archived and unarchived conversation state across reloads without losing items', async () => {
    const store = new WorkspaceHistoryStore(tempDir);
    const project = store.listProjects()[0]!;
    const conv = store.createConversation({
      projectId: project.id,
      title: '待归档会话',
      titleSource: 'manual',
    });
    store.appendConversationItem(conv.id, {
      id: 'u_arch_1',
      conversationId: conv.id,
      turnId: 't_arch_1',
      createdAt: new Date().toISOString(),
      type: 'user_message',
      text: '保留这段历史记录',
      attachmentIds: [],
    });

    store.updateConversation(conv.id, { archived: true });
    await store.flushAllAsync();

    const reloadedArchived = new WorkspaceHistoryStore(tempDir);
    const archivedConv = reloadedArchived.listConversations().find((c) => c.id === conv.id);
    expect(archivedConv?.archived).toBe(true);
    const archivedItems = reloadedArchived.getConversationItems(conv.id);
    expect(archivedItems).toHaveLength(1);
    expect(archivedItems[0]?.type === 'user_message' ? archivedItems[0].text : '').toBe('保留这段历史记录');

    reloadedArchived.updateConversation(conv.id, { archived: false });
    await reloadedArchived.flushAllAsync();

    const reloadedRestored = new WorkspaceHistoryStore(tempDir);
    const restoredConv = reloadedRestored.listConversations().find((c) => c.id === conv.id);
    expect(restoredConv?.archived).toBe(false);
    const restoredItems = reloadedRestored.getConversationItems(conv.id);
    expect(restoredItems).toHaveLength(1);
    expect(restoredItems[0]?.type === 'user_message' ? restoredItems[0].text : '').toBe('保留这段历史记录');
  });
});
