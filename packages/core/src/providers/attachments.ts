import { formatComplexityReasons } from '../documents/tools.js';
import type { AttachmentItem } from '../protocol/domain.js';
import type { UserMessageItem } from '../protocol/items.js';

export interface ParsedImageDataUrl {
  mimeType: string;
  base64: string;
}

export interface OutboundAttachmentImage {
  dataUrl: string;
  mimeType: string;
  label?: string;
}

const IMAGE_MIME_RE = /^image\/[a-z0-9.+-]+$/;

export function parseImageDataUrl(dataUrl: string): ParsedImageDataUrl | null {
  const trimmed = dataUrl.trim();
  if (!trimmed.startsWith('data:')) return null;
  const marker = ';base64,';
  const markerIdx = trimmed.indexOf(marker);
  if (markerIdx === -1) return null;
  const mimeType = trimmed.slice(5, markerIdx).toLowerCase();
  if (!IMAGE_MIME_RE.test(mimeType)) return null;
  const rawBase64 = trimmed.slice(markerIdx + marker.length);
  if (!rawBase64) return null;
  const base64 = /\s/.test(rawBase64) ? rawBase64.replace(/\s+/g, '') : rawBase64;
  if (!base64) return null;
  return { mimeType, base64 };
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function getImageAttachments(attachments?: readonly AttachmentItem[]): AttachmentItem[] {
  if (!attachments || attachments.length === 0) return [];
  return attachments.filter(
    (att) => Boolean(att.imageDataUrl) && (att.kind === 'image' || att.mimeType.startsWith('image/'))
  );
}

/**
 * Collects all outbound multimodal images from user attachments:
 * both standalone image attachments AND rendered page images from complex PDF/DOCX/PPTX documents.
 */
export function getAttachmentImages(
  attachments?: readonly AttachmentItem[]
): OutboundAttachmentImage[] {
  if (!attachments || attachments.length === 0) return [];
  const out: OutboundAttachmentImage[] = [];
  for (const att of attachments) {
    if (att.imageDataUrl && (att.kind === 'image' || att.mimeType.startsWith('image/'))) {
      out.push({
        dataUrl: att.imageDataUrl,
        mimeType: att.mimeType,
        label: att.name,
      });
    }
    if (att.pageImages && att.pageImages.length > 0) {
      for (const pImg of att.pageImages) {
        if (!pImg.dataUrl) continue;
        out.push({
          dataUrl: pImg.dataUrl,
          mimeType: pImg.mimeType,
          label: pImg.label ?? `${att.name} 第 ${pImg.pageNumber} 页`,
        });
      }
    }
  }
  return out;
}

/**
 * Formats non-image attachments (text files, parsed documents with page metadata,
 * and fallback notes for images when target model lacks vision)
 * into structured `<attachment>` blocks appended to the user's message text.
 */
export function buildUserMessageTextWithAttachments(
  item: UserMessageItem,
  supportsVision: boolean
): string {
  const quoteExcerpt = item.quotedReply?.excerpt?.trim() ?? '';
  const quoteBlock = quoteExcerpt
    ? `<quoted_reply source="${item.quotedReply?.role === 'user' ? 'user_message' : 'assistant_reply'}" scope="${item.quotedReply?.isPartialSelection ? 'selection' : 'full_reply'}">\n${quoteExcerpt}\n</quoted_reply>`
    : '';

  const attachments = item.attachments ?? [];
  if (attachments.length === 0) {
    if (!quoteBlock) return item.text;
    return item.text.trim() ? `${quoteBlock}\n\n${item.text}` : quoteBlock;
  }

  const blocks: string[] = [];
  for (const att of attachments) {
    const isImage = Boolean(att.imageDataUrl) && (att.kind === 'image' || att.mimeType.startsWith('image/'));
    if (isImage) {
      if (!supportsVision) {
        blocks.push(
          `<attachment name="${att.name}" mime="${att.mimeType}" size="${formatByteSize(att.sizeBytes)}" note="当前模型未启用视觉能力，无法直接查看图片内容" />`
        );
      }
      continue;
    }

    if (att.kind === 'document' && att.documentMeta) {
      const meta = att.documentMeta;
      const attrs = [
        `name="${att.name}"`,
        `doc_id="${meta.docId}"`,
        `format="${meta.format}"`,
        `pages="${meta.pageCount}"`,
        `size="${formatByteSize(att.sizeBytes)}"`,
        `paged_mode="${meta.pagedMode ? 'true' : 'false'}"`,
      ];
      if (meta.complexPages.length > 0) {
        attrs.push(`complex_pages="${meta.complexPages.slice(0, 30).join(',')}"`);
      }

      const notes: string[] = [];
      if (att.pageImages && att.pageImages.length > 0) {
        const renderedList = att.pageImages.map((p) => p.pageNumber).join('、');
        if (supportsVision) {
          notes.push(`[视觉附带] 已同步附带第 ${renderedList} 页的渲染图像，请结合图像准确识别公式、图片与版面细节。`);
        } else {
          notes.push(`[提示] 第 ${renderedList} 页包含复杂排版，但当前模型未启用视觉能力，仅能查看提取文本。`);
        }
      } else if (meta.complexPages.length > 0 && !supportsVision) {
        notes.push(
          `[提示] 第 ${meta.complexPages.slice(0, 15).join('、')} 页检测到${formatComplexityReasons(meta.complexitySummary)}，当前模型未启用视觉能力，仅提供纯文本提取内容。`
        );
      }

      const bodyParts = [...notes, att.textContent ?? ''].filter(Boolean);
      blocks.push(`<attachment ${attrs.join(' ')}>\n${bodyParts.join('\n\n')}\n</attachment>`);
      continue;
    }

    if (att.textContent !== undefined) {
      const truncAttr = att.truncated ? ' truncated="true"' : '';
      blocks.push(
        `<attachment name="${att.name}" mime="${att.mimeType}" size="${formatByteSize(att.sizeBytes)}"${truncAttr}>\n${att.textContent}\n</attachment>`
      );
      continue;
    }

    blocks.push(
      `<attachment name="${att.name}" mime="${att.mimeType}" size="${formatByteSize(att.sizeBytes)}" note="二进制文件暂未自动提取纯文本内容" />`
    );
  }

  const baseText = item.text.trim();
  if (blocks.length === 0) {
    return [quoteBlock, baseText || '请查看并分析附件中的图片内容。'].filter(Boolean).join('\n\n');
  }
  return [quoteBlock, baseText, ...blocks].filter(Boolean).join('\n\n');
}
