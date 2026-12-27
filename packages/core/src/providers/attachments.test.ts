import { describe, expect, it } from 'vitest';
import type { AttachmentItem } from '../protocol/domain.js';
import type { ConversationItem, ToolResultItem, UserMessageItem } from '../protocol/items.js';
import { buildAnthropicMessages } from './anthropic-messages.js';
import { buildGeminiContents } from './google-gemini.js';
import { buildChatCompatMessages } from './openai-chat-compat.js';
import { buildUserMessageTextWithAttachments, getAttachmentImages, parseImageDataUrl } from './attachments.js';

const TEXT_ATT: AttachmentItem = {
  id: 'att_1',
  name: 'demo.ts',
  mimeType: 'text/typescript',
  extLabel: 'TS',
  sizeBytes: 42,
  kind: 'text',
  textContent: 'export const answer = 42;',
  estimatedTokens: 12,
};

const IMG_ATT: AttachmentItem = {
  id: 'att_2',
  name: 'shot.png',
  mimeType: 'image/png',
  extLabel: 'PNG',
  sizeBytes: 128,
  kind: 'image',
  imageDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  estimatedTokens: 1100,
};

const USER_ITEM: UserMessageItem = {
  id: 'u1',
  conversationId: 'c1',
  turnId: 't1',
  createdAt: new Date().toISOString(),
  type: 'user_message',
  text: '帮我看看这个文件和截图',
  attachmentIds: ['att_1', 'att_2'],
  attachments: [TEXT_ATT, IMG_ATT],
};

describe('multimodal attachment serialization', () => {
  it('parses base64 data URLs cleanly', () => {
    const parsed = parseImageDataUrl(IMG_ATT.imageDataUrl!);
    expect(parsed?.mimeType).toBe('image/png');
    expect(parsed?.base64.startsWith('iVBORw0KGgo')).toBe(true);
    expect(parseImageDataUrl('not-a-data-url')).toBeNull();
  });

  it('serializes text & image blocks for OpenAI Chat Compat (vision vs non-vision)', () => {
    const visionMsgs = buildChatCompatMessages('sys', [USER_ITEM], true);
    const userMsg = visionMsgs[1]!;
    expect(Array.isArray(userMsg.content)).toBe(true);
    const parts = userMsg.content as Array<Record<string, unknown>>;
    expect(parts[0]?.type).toBe('text');
    expect(String(parts[0]?.text)).toContain('export const answer = 42;');
    expect(parts[1]?.type).toBe('image_url');

    const textOnlyMsgs = buildChatCompatMessages('sys', [USER_ITEM], false);
    expect(typeof textOnlyMsgs[1]?.content).toBe('string');
    expect(String(textOnlyMsgs[1]?.content)).toContain('未启用视觉能力');
  });

  it('serializes text & image blocks for Anthropic Messages and Google Gemini', () => {
    const claudeMsgs = buildAnthropicMessages([USER_ITEM], true);
    const claudeBlocks = claudeMsgs[0]?.content as Array<Record<string, unknown>>;
    expect(claudeBlocks.some((b) => b.type === 'image')).toBe(true);
    expect(claudeBlocks.some((b) => b.type === 'text' && String(b.text).includes('demo.ts'))).toBe(true);

    const geminiContents = buildGeminiContents([USER_ITEM], true);
    const geminiParts = geminiContents[0]?.parts as Array<Record<string, unknown>>;
    expect(geminiParts.some((p) => Boolean(p.inlineData))).toBe(true);
    expect(geminiParts.some((p) => typeof p.text === 'string' && p.text.includes('answer = 42'))).toBe(true);
  });

  it('provides clean default text when only images are attached', () => {
    const imgOnly: UserMessageItem = { ...USER_ITEM, text: '', attachments: [IMG_ATT] };
    expect(buildUserMessageTextWithAttachments(imgOnly, true)).toContain('图片');
  });

  it('serializes document pageImages and multimodal tool_result images across providers', () => {
    const docAtt: AttachmentItem = {
      id: 'att_doc',
      name: 'calculus.pdf',
      mimeType: 'application/pdf',
      extLabel: 'PDF',
      sizeBytes: 2048,
      kind: 'document',
      textContent: '--- 第 1 页 ---\nIntegral derivation',
      pageImages: [
        {
          pageNumber: 1,
          mimeType: 'image/png',
          dataUrl: IMG_ATT.imageDataUrl!,
          label: 'calculus.pdf 第 1 页',
        },
      ],
      documentMeta: {
        docId: 'doc_calc',
        format: 'pdf',
        pageCount: 1,
        totalChars: 20,
        pagedMode: false,
        inlinedTextPages: [1],
        inlinedImagePages: [1],
        complexPages: [1],
        canRenderPageImages: true,
        pages: [],
        complexitySummary: ['math'],
      },
      estimatedTokens: 1150,
    };

    expect(getAttachmentImages([docAtt])).toHaveLength(1);

    const toolRes: ToolResultItem = {
      id: 'tr_1',
      conversationId: 'c1',
      turnId: 't1',
      createdAt: new Date().toISOString(),
      type: 'tool_result',
      callId: 'call_1',
      toolName: 'read_attachment_pages',
      outputText: '已读取第 1 页',
      isError: false,
      images: [{ mimeType: 'image/png', dataUrl: IMG_ATT.imageDataUrl!, label: '第 1 页' }],
    };

    const history: ConversationItem[] = [
      { ...USER_ITEM, attachments: [docAtt] },
      {
        id: 'tc_1',
        conversationId: 'c1',
        turnId: 't1',
        createdAt: new Date().toISOString(),
        type: 'tool_call',
        callId: 'call_1',
        toolName: 'read_attachment_pages',
        argumentsJson: '{"doc_id":"doc_calc","start_page":1}',
        status: 'completed',
      },
      toolRes,
    ];

    // Anthropic tool_result content becomes array with image block
    const claude = buildAnthropicMessages(history, true);
    const toolResultMsg = claude.find((m) =>
      m.content.some((b) => (b as Record<string, unknown>).type === 'tool_result')
    );
    const trBlock = toolResultMsg?.content.find(
      (b) => (b as Record<string, unknown>).type === 'tool_result'
    ) as { content?: unknown[] } | undefined;
    expect(Array.isArray(trBlock?.content)).toBe(true);
    expect(trBlock?.content?.some((b) => (b as Record<string, unknown>).type === 'image')).toBe(true);

    // Gemini includes inlineData alongside functionResponse
    const gemini = buildGeminiContents(history, true);
    const fnTurn = gemini.find((g) => g.parts.some((p) => Boolean((p as Record<string, unknown>).functionResponse)));
    expect(fnTurn?.parts.some((p) => Boolean((p as Record<string, unknown>).inlineData))).toBe(true);

    // OpenAI Chat Compat appends a follow-up user message with image_url after tool messages
    const compat = buildChatCompatMessages('sys', history, true);
    const lastMsg = compat[compat.length - 1]!;
    expect(lastMsg.role).toBe('user');
    expect(Array.isArray(lastMsg.content)).toBe(true);
    expect((lastMsg.content as Array<Record<string, unknown>>).some((p) => p.type === 'image_url')).toBe(true);

    // Non-vision omits tool image injection
    const compatNoVision = buildChatCompatMessages('sys', history, false);
    expect(compatNoVision[compatNoVision.length - 1]?.role).toBe('tool');
  });

  it('prepends quotedReply context block with and without attachments', () => {
    const partialQuoteItem: UserMessageItem = {
      ...USER_ITEM,
      text: '这段为什么这样推导？',
      attachments: [],
      attachmentIds: [],
      quotedReply: {
        turnId: 't_prev',
        role: 'assistant',
        excerpt: '使用分部积分可得结果',
        isPartialSelection: true,
      },
    };
    const partialText = buildUserMessageTextWithAttachments(partialQuoteItem, true);
    expect(partialText).toBe(
      '<quoted_reply source="assistant_reply" scope="selection">\n使用分部积分可得结果\n</quoted_reply>\n\n这段为什么这样推导？'
    );

    const fullQuoteWithAtt: UserMessageItem = {
      ...USER_ITEM,
      text: '结合代码继续优化',
      attachments: [TEXT_ATT],
      attachmentIds: ['att_1'],
      quotedReply: {
        turnId: 't_prev_2',
        role: 'assistant',
        excerpt: '建议先抽取公共函数再缓存结果。',
        isPartialSelection: false,
      },
    };
    const combinedText = buildUserMessageTextWithAttachments(fullQuoteWithAtt, true);
    expect(combinedText.startsWith('<quoted_reply source="assistant_reply" scope="full_reply">\n建议先抽取公共函数再缓存结果。\n</quoted_reply>')).toBe(true);
    expect(combinedText).toContain('结合代码继续优化');
    expect(combinedText).toContain('export const answer = 42;');
  });
});
