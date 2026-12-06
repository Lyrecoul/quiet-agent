import { describe, expect, it } from 'vitest';
import type { AttachmentItem } from '../protocol/domain.js';
import type { UserMessageItem } from '../protocol/items.js';
import { buildAnthropicMessages } from './anthropic-messages.js';
import { buildGeminiContents } from './google-gemini.js';
import { buildChatCompatMessages } from './openai-chat-compat.js';
import { buildUserMessageTextWithAttachments, parseImageDataUrl } from './attachments.js';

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
});
