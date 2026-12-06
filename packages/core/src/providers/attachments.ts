import type { AttachmentItem } from '../protocol/domain.js';
import type { UserMessageItem } from '../protocol/items.js';

export interface ParsedImageDataUrl {
  mimeType: string;
  base64: string;
}

export function parseImageDataUrl(dataUrl: string): ParsedImageDataUrl | null {
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl.trim());
  if (!match) return null;
  return {
    mimeType: match[1]!.toLowerCase(),
    base64: match[2]!.replace(/\s+/g, ''),
  };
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
 * Formats non-image attachments (and fallback notes for images when target model lacks vision)
 * into structured `<attachment>` blocks appended to the user's message text.
 */
export function buildUserMessageTextWithAttachments(
  item: UserMessageItem,
  supportsVision: boolean
): string {
  const attachments = item.attachments ?? [];
  if (attachments.length === 0) {
    return item.text;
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
    return baseText || '请查看并分析附件中的图片内容。';
  }
  return baseText ? `${baseText}\n\n${blocks.join('\n\n')}` : blocks.join('\n\n');
}
