import type { DocumentComplexityReason } from '../protocol/domain.js';
import type { ConversationItem } from '../protocol/items.js';
import type { LocalToolDefinition } from '../tools/types.js';

export const COMPLEXITY_REASON_LABELS: Record<DocumentComplexityReason, string> = {
  images: '图片',
  math: '数学公式',
  scanned: '扫描页',
  diagrams: '图表/流程图',
  tables: '复杂表格',
  embedded_objects: '嵌入对象',
};

export function formatComplexityReasons(reasons: readonly DocumentComplexityReason[]): string {
  if (!reasons || reasons.length === 0) return '';
  return reasons.map((r) => COMPLEXITY_REASON_LABELS[r] ?? r).join('、');
}

/**
 * Read-only local attachment document tools mounted automatically (in both Chat and Task modes)
 * whenever the conversation contains parsed PDF / DOCX / PPTX / XLSX attachments.
 */
export const DOCUMENT_ATTACHMENT_TOOLS: LocalToolDefinition[] = [
  {
    name: 'read_attachment_pages',
    description:
      'Read specific page ranges of an attached PDF, DOCX, PPTX, or XLSX document on demand without overflowing context. Use mode="auto" (default) to get text plus rendered page images for complex pages (images/math/scanned/diagrams) when vision is available, mode="text" for pure text (up to 8 pages per call), or mode="vision" to render specific pages as images (up to 3 pages per call).',
    defaultRisk: 'read',
    concurrency: 'shared',
    parameters: {
      type: 'object',
      properties: {
        doc_id: {
          type: 'string',
          description: 'Document ID (from the attachment doc_id attribute) or exact attachment file name.',
        },
        start_page: {
          type: 'number',
          description: '1-based start page number (inclusive).',
        },
        end_page: {
          type: 'number',
          description: 'Optional 1-based end page number (inclusive, defaults to start_page).',
        },
        mode: {
          type: 'string',
          enum: ['auto', 'text', 'vision'],
          description:
            'Reading mode: "auto" (text + auto-render complex pages up to 3), "text" (text only, max 8 pages), "vision" (render pages as images, max 3 pages).',
        },
      },
      required: ['doc_id', 'start_page'],
    },
  },
  {
    name: 'search_attachment_document',
    description:
      'Search keywords or phrases across all pages of an attached PDF, DOCX, PPTX, or XLSX document to quickly locate relevant page numbers before calling read_attachment_pages.',
    defaultRisk: 'read',
    concurrency: 'shared',
    parameters: {
      type: 'object',
      properties: {
        doc_id: {
          type: 'string',
          description: 'Document ID (from the attachment doc_id attribute) or exact attachment file name.',
        },
        query: {
          type: 'string',
          description: 'Keyword or phrase to search inside the document.',
        },
      },
      required: ['doc_id', 'query'],
    },
  },
];

/**
 * Collects all parsed document IDs referenced in a conversation's message history.
 */
export function collectConversationDocumentIds(items: readonly ConversationItem[]): string[] {
  const ids = new Set<string>();
  for (const item of items) {
    if (item.type !== 'user_message' || !item.attachments) continue;
    for (const att of item.attachments) {
      if (att.documentMeta?.docId) {
        ids.add(att.documentMeta.docId);
      }
    }
  }
  return Array.from(ids);
}
