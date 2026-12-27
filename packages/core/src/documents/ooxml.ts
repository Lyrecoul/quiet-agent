import type { DocumentComplexityReason, DocumentFormat } from '../protocol/domain.js';
import {
  listZipEntries,
  readZipEntryBuffer,
  readZipEntryText,
  type ZipArchive,
} from './zip.js';

export interface ExtractedMediaImage {
  name: string;
  mimeType: string;
  dataUrl: string;
}

export interface ParsedDocumentPage {
  pageNumber: number;
  title?: string;
  text: string;
  charCount: number;
  hasComplexLayout: boolean;
  complexityReasons: DocumentComplexityReason[];
  preview: string;
  /** Self-contained static HTML (no JS) for rendering complex DOCX/PPTX/XLSX pages to images. */
  renderHtml?: string;
  /** Embedded images extracted directly from OOXML media entries on this page. */
  embeddedImages?: ExtractedMediaImage[];
}

export interface ParsedDocumentResult {
  format: DocumentFormat;
  pageCount: number;
  totalChars: number;
  pages: ParsedDocumentPage[];
  canRenderPageImages: boolean;
  note?: string;
}

const DOCX_VIRTUAL_PAGE_CHAR_TARGET = 2_600;
const XLSX_ROWS_PER_PAGE = 80;
const XLSX_MAX_COLS = 24;
const MAX_MEDIA_IMAGE_BYTES = 4 * 1024 * 1024; // 4 MB per embedded image

const MEDIA_MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
};

export function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function makePagePreview(text: string, maxLen = 110): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (!compact) return '（无纯文本内容）';
  return compact.length > maxLen ? `${compact.slice(0, maxLen)}…` : compact;
}

/**
 * Extracts a single balanced XML element starting at `startIdx` without slicing the remaining string.
 */
function extractBalancedElementAt(
  xml: string,
  startIdx: number,
  tagName: string
): { element: string; end: number } | null {
  const openToken = `<${tagName}`;
  const closeToken = `</${tagName}>`;
  if (!xml.startsWith(openToken, startIdx)) return null;
  const afterName = xml[startIdx + openToken.length];
  if (afterName && !/[\s/>]/.test(afterName)) return null;

  const firstGt = xml.indexOf('>', startIdx);
  if (firstGt < 0) return null;
  if (xml[firstGt - 1] === '/') {
    const end = firstGt + 1;
    return { element: xml.slice(startIdx, end), end };
  }

  let depth = 1;
  let pos = firstGt + 1;
  while (pos < xml.length && depth > 0) {
    const nextOpen = xml.indexOf(openToken, pos);
    const nextClose = xml.indexOf(closeToken, pos);
    if (nextClose < 0) {
      pos = xml.length;
      break;
    }
    if (nextOpen >= 0 && nextOpen < nextClose) {
      const ch = xml[nextOpen + openToken.length];
      if (!ch || /[\s/>]/.test(ch)) {
        const gt = xml.indexOf('>', nextOpen);
        if (gt > 0 && xml[gt - 1] !== '/') {
          depth++;
        }
        pos = gt >= 0 ? gt + 1 : nextOpen + openToken.length;
      } else {
        pos = nextOpen + openToken.length;
      }
    } else {
      depth--;
      pos = nextClose + closeToken.length;
    }
  }

  return { element: xml.slice(startIdx, pos), end: pos };
}

/**
 * Extracts balanced XML elements matching `tagName` (exact tag name, e.g. `w:p`, `w:tbl`, `m:oMath`).
 */
function extractBalancedElements(xml: string, tagName: string): string[] {
  const results: string[] = [];
  const openToken = `<${tagName}`;
  let cursor = 0;

  while (cursor < xml.length) {
    const start = xml.indexOf(openToken, cursor);
    if (start < 0) break;
    const found = extractBalancedElementAt(xml, start, tagName);
    if (!found) {
      cursor = start + openToken.length;
      continue;
    }
    results.push(found.element);
    cursor = found.end;
  }

  return results;
}

function getInnerXml(element: string, tagName: string): string {
  const firstGt = element.indexOf('>');
  if (firstGt < 0 || element[firstGt - 1] === '/') return '';
  const closeToken = `</${tagName}>`;
  const lastClose = element.lastIndexOf(closeToken);
  if (lastClose <= firstGt) return '';
  return element.slice(firstGt + 1, lastClose);
}

const textTagRegexCache = new Map<string, RegExp>();

function extractFirstChildInner(xml: string, tagName: string): string {
  const openToken = `<${tagName}`;
  let cursor = 0;
  while (cursor < xml.length) {
    const start = xml.indexOf(openToken, cursor);
    if (start < 0) return '';
    const found = extractBalancedElementAt(xml, start, tagName);
    if (found) return getInnerXml(found.element, tagName);
    cursor = start + openToken.length;
  }
  return '';
}

function extractAllTextTags(xml: string, tagName: string): string {
  let re = textTagRegexCache.get(tagName);
  if (!re) {
    const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    re = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, 'g');
    textTagRegexCache.set(tagName, re);
  }
  re.lastIndex = 0;
  const parts: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    parts.push(decodeXmlEntities(m[1] ?? ''));
  }
  return parts.join('');
}

const STICKY_M_TAG_RE = /<(m:[a-zA-Z0-9]+)/y;
const STICKY_P_CHILD_RE = /<(w:r|w:hyperlink|m:oMathPara|m:oMath)\b/y;
const STICKY_BODY_CHILD_RE = /<(w:p|w:tbl|w:sdt)\b/y;

/**
 * Converts an Office Math Markup Language (OMML) fragment into readable inline text
 * AND clean MathML so Chromium/Electron can visually render fractions, roots, superscripts, etc.
 */
const MAX_OMML_DEPTH = 64;
const XLSX_MAX_PARSED_ROWS = 5_000;
const XLSX_MAX_PAGES = 100;

export function ommlToTextAndMathMl(ommlXml: string): { text: string; mathml: string } {
  const inner = ommlXml.includes('<m:oMath') ? extractFirstChildInner(ommlXml, 'm:oMath') || ommlXml : ommlXml;

  const convertNode = (frag: string, depth = 0): { text: string; ml: string } => {
    if (depth > MAX_OMML_DEPTH) {
      return { text: '', ml: '' };
    }
    let textOut = '';
    let mlOut = '';
    let idx = 0;

    while (idx < frag.length) {
      const nextM = frag.indexOf('<m:', idx);
      if (nextM < 0) break;

      STICKY_M_TAG_RE.lastIndex = nextM;
      const nameMatch = STICKY_M_TAG_RE.exec(frag);
      if (!nameMatch) {
        idx = nextM + 3;
        continue;
      }
      const tag = nameMatch[1]!;
      const found = extractBalancedElementAt(frag, nextM, tag);
      if (!found) {
        idx = nextM + tag.length + 1;
        continue;
      }
      const rawEl = found.element;
      idx = found.end;

      if (tag === 'm:r') {
        const t = extractAllTextTags(rawEl, 'm:t');
        if (t) {
          textOut += t;
          const escaped = escapeHtml(t);
          if (/^\d+(\.\d+)?$/.test(t.trim())) {
            mlOut += `<mn>${escaped}</mn>`;
          } else if (/^[+\-*/=<>≤≥≠±×÷∑∫∂∇∞(),[\]{}|^_]+$/.test(t.trim())) {
            mlOut += `<mo>${escaped}</mo>`;
          } else {
            mlOut += `<mi>${escaped}</mi>`;
          }
        }
      } else if (tag === 'm:f') {
        const num = convertNode(extractFirstChildInner(rawEl, 'm:num'), depth + 1);
        const den = convertNode(extractFirstChildInner(rawEl, 'm:den'), depth + 1);
        textOut += `(${num.text})/(${den.text})`;
        mlOut += `<mfrac><mrow>${num.ml}</mrow><mrow>${den.ml}</mrow></mfrac>`;
      } else if (tag === 'm:sSup') {
        const base = convertNode(extractFirstChildInner(rawEl, 'm:e'), depth + 1);
        const sup = convertNode(extractFirstChildInner(rawEl, 'm:sup'), depth + 1);
        textOut += `${base.text}^(${sup.text})`;
        mlOut += `<msup><mrow>${base.ml}</mrow><mrow>${sup.ml}</mrow></msup>`;
      } else if (tag === 'm:sSub') {
        const base = convertNode(extractFirstChildInner(rawEl, 'm:e'), depth + 1);
        const sub = convertNode(extractFirstChildInner(rawEl, 'm:sub'), depth + 1);
        textOut += `${base.text}_(${sub.text})`;
        mlOut += `<msub><mrow>${base.ml}</mrow><mrow>${sub.ml}</mrow></msub>`;
      } else if (tag === 'm:sSubSup') {
        const base = convertNode(extractFirstChildInner(rawEl, 'm:e'), depth + 1);
        const sub = convertNode(extractFirstChildInner(rawEl, 'm:sub'), depth + 1);
        const sup = convertNode(extractFirstChildInner(rawEl, 'm:sup'), depth + 1);
        textOut += `${base.text}_(${sub.text})^(${sup.text})`;
        mlOut += `<msubsup><mrow>${base.ml}</mrow><mrow>${sub.ml}</mrow><mrow>${sup.ml}</mrow></msubsup>`;
      } else if (tag === 'm:rad') {
        const deg = convertNode(extractFirstChildInner(rawEl, 'm:deg'), depth + 1);
        const base = convertNode(extractFirstChildInner(rawEl, 'm:e'), depth + 1);
        textOut += deg.text ? `root(${deg.text}, ${base.text})` : `√(${base.text})`;
        mlOut += deg.ml
          ? `<mroot><mrow>${base.ml}</mrow><mrow>${deg.ml}</mrow></mroot>`
          : `<msqrt><mrow>${base.ml}</mrow></msqrt>`;
      } else if (tag === 'm:nary') {
        const chrMatch = /<m:chr\s+[^>]*m:val="([^"]+)"/.exec(rawEl);
        const sym = decodeXmlEntities(chrMatch?.[1] ?? '∫');
        const sub = convertNode(extractFirstChildInner(rawEl, 'm:sub'), depth + 1);
        const sup = convertNode(extractFirstChildInner(rawEl, 'm:sup'), depth + 1);
        const body = convertNode(extractFirstChildInner(rawEl, 'm:e'), depth + 1);
        textOut += `${sym}${sub.text ? `_(${sub.text})` : ''}${sup.text ? `^(${sup.text})` : ''} ${body.text}`;
        mlOut += `<munderover><mo>${escapeHtml(sym)}</mo><mrow>${sub.ml}</mrow><mrow>${sup.ml}</mrow></munderover><mrow>${body.ml}</mrow>`;
      } else if (tag === 'm:d') {
        const beg = decodeXmlEntities(/<m:begChr\s+[^>]*m:val="([^"]+)"/.exec(rawEl)?.[1] ?? '(');
        const end = decodeXmlEntities(/<m:endChr\s+[^>]*m:val="([^"]+)"/.exec(rawEl)?.[1] ?? ')');
        const innerEs = extractBalancedElements(getInnerXml(rawEl, 'm:d'), 'm:e');
        const parts = innerEs.map((e) => convertNode(getInnerXml(e, 'm:e'), depth + 1));
        textOut += `${beg}${parts.map((p) => p.text).join(', ')}${end}`;
        mlOut += `<mrow><mo>${escapeHtml(beg)}</mo>${parts.map((p) => `<mrow>${p.ml}</mrow>`).join('<mo>,</mo>')}<mo>${escapeHtml(end)}</mo></mrow>`;
      } else if (tag === 'm:m') {
        const rows = extractBalancedElements(rawEl, 'm:mr');
        const rowTexts: string[] = [];
        const rowMls: string[] = [];
        for (const r of rows) {
          const cells = extractBalancedElements(getInnerXml(r, 'm:mr'), 'm:e');
          const conv = cells.map((c) => convertNode(getInnerXml(c, 'm:e'), depth + 1));
          rowTexts.push(conv.map((c) => c.text).join(', '));
          rowMls.push(`<mtr>${conv.map((c) => `<mtd>${c.ml}</mtd>`).join('')}</mtr>`);
        }
        textOut += `[${rowTexts.join('; ')}]`;
        mlOut += `<mtable>${rowMls.join('')}</mtable>`;
      } else if (tag === 'm:oMath' || tag === 'm:e' || tag === 'm:box' || tag === 'm:acc' || tag === 'm:bar') {
        const nested = convertNode(getInnerXml(rawEl, tag), depth + 1);
        textOut += nested.text;
        mlOut += nested.ml;
      } else {
        const fallbackText = extractAllTextTags(rawEl, 'm:t');
        if (fallbackText) {
          textOut += fallbackText;
          mlOut += `<mtext>${escapeHtml(fallbackText)}</mtext>`;
        }
      }
    }

    return { text: textOut, ml: mlOut };
  };

  const res = convertNode(inner);
  const cleanText = res.text.replace(/\s+/g, ' ').trim();
  const mathml = `<math xmlns="http://www.w3.org/1998/Math/MathML" display="inline">${res.ml || `<mtext>${escapeHtml(cleanText)}</mtext>`}</math>`;
  return { text: cleanText, mathml };
}

function parseRelationships(relsXml: string | null): Map<string, { target: string; type: string }> {
  const map = new Map<string, { target: string; type: string }>();
  if (!relsXml) return map;
  const re = /<Relationship\s+([^>]+)\/?>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(relsXml)) !== null) {
    const attrs = m[1] ?? '';
    const id = /\bId="([^"]+)"/.exec(attrs)?.[1];
    const target = /\bTarget="([^"]+)"/.exec(attrs)?.[1];
    const type = /\bType="([^"]+)"/.exec(attrs)?.[1] ?? '';
    if (id && target) {
      map.set(id, { target, type });
    }
  }
  return map;
}

function resolveOoxmlRelPath(baseDir: string, target: string): string {
  if (target.startsWith('/')) return target.replace(/^\/+/, '');
  const stack = baseDir ? baseDir.split('/').filter(Boolean) : [];
  for (const seg of target.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return stack.join('/');
}

function extractImageFromArchive(archive: ZipArchive, entryPath: string): ExtractedMediaImage | null {
  const dot = entryPath.lastIndexOf('.');
  const ext = dot >= 0 ? entryPath.slice(dot + 1).toLowerCase() : '';
  const mimeType = MEDIA_MIME_BY_EXT[ext];
  if (!mimeType) return null;
  const buf = readZipEntryBuffer(archive, entryPath);
  if (!buf || buf.length === 0 || buf.length > MAX_MEDIA_IMAGE_BYTES) return null;
  const name = entryPath.split('/').pop() ?? entryPath;
  return {
    name,
    mimeType,
    dataUrl: `data:${mimeType};base64,${buf.toString('base64')}`,
  };
}

function wrapStaticPageHtml(title: string, bodyHtml: string): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 36px 44px;
    background: #ffffff;
    color: #1a1d1f;
    font-family: "Noto Serif SC", "Source Han Serif SC", "PingFang SC", Georgia, serif;
    font-size: 14px;
    line-height: 1.65;
    width: 900px;
  }
  h1, h2, h3, h4 { font-family: "Noto Sans SC", "PingFang SC", sans-serif; margin: 14px 0 8px; line-height: 1.35; }
  h1 { font-size: 21px; border-bottom: 1px solid #e5e7eb; padding-bottom: 6px; }
  h2 { font-size: 17px; }
  h3 { font-size: 15px; }
  p { margin: 6px 0; }
  ul { margin: 6px 0 6px 22px; padding: 0; }
  table { border-collapse: collapse; width: 100%; margin: 12px 0; font-size: 12.5px; }
  th, td { border: 1px solid #cbd5e1; padding: 6px 8px; text-align: left; vertical-align: top; }
  th { background: #f1f5f9; font-weight: 600; }
  .math-block { margin: 10px 0; padding: 8px 12px; background: #f8fafc; border-radius: 6px; text-align: center; font-size: 16px; }
  .doc-img { display: block; max-width: 100%; max-height: 460px; margin: 12px auto; border: 1px solid #e2e8f0; border-radius: 4px; }
  .page-header { font-family: monospace; font-size: 11px; color: #64748b; margin-bottom: 14px; border-bottom: 1px solid #f1f5f9; padding-bottom: 6px; }
</style>
</head>
<body>
  <div class="page-header">${escapeHtml(title)}</div>
  ${bodyHtml}
</body>
</html>`;
}

interface DocxBlock {
  text: string;
  html: string;
  reasons: Set<DocumentComplexityReason>;
  images: ExtractedMediaImage[];
  pageBreakBefore: boolean;
  pageBreakAfter: boolean;
  headingTitle?: string;
}

function parseDocxParagraph(
  pXml: string,
  archive: ZipArchive,
  rels: Map<string, { target: string; type: string }>
): DocxBlock {
  const reasons = new Set<DocumentComplexityReason>();
  const images: ExtractedMediaImage[] = [];

  const pageBreakBefore =
    /<w:pageBreakBefore(?:\s|\/|>)/.test(pXml) ||
    /<w:lastRenderedPageBreak\s*\/>/.test(pXml);
  const pageBreakAfter = /<w:br\s+[^>]*w:type="page"/.test(pXml);

  // Detect heading level
  let headingLevel = 0;
  const styleMatch = /<w:pStyle\s+[^>]*w:val="([^"]+)"/.exec(pXml);
  if (styleMatch) {
    const val = styleMatch[1]!;
    const hNum = /^(?:Heading|标题|Title)\s*(\d)?$/i.exec(val);
    if (hNum) {
      headingLevel = hNum[1] ? Math.min(6, Math.max(1, Number(hNum[1]))) : 1;
    }
  }
  if (!headingLevel) {
    const outlineMatch = /<w:outlineLvl\s+[^>]*w:val="(\d+)"/.exec(pXml);
    if (outlineMatch) {
      const lvl = Number(outlineMatch[1]);
      if (lvl >= 0 && lvl <= 5) headingLevel = lvl + 1;
    }
  }
  const isListItem = /<w:numPr\b/.test(pXml);

  // Detect charts, SmartArt, OLE embedded objects, vector drawings
  if (/<c:chart\b/.test(pXml) || /<dgm:relIds\b/.test(pXml)) {
    reasons.add('diagrams');
  }
  if (/<w:object\b/.test(pXml) || /<o:OLEObject\b/.test(pXml)) {
    reasons.add('embedded_objects');
  }

  // Extract referenced embedded images
  const embedRe = /\b(?:r:embed|r:id|r:link)="([^"]+)"/g;
  let em: RegExpExecArray | null;
  const seenEmbedIds = new Set<string>();
  while ((em = embedRe.exec(pXml)) !== null) {
    const rid = em[1]!;
    if (seenEmbedIds.has(rid)) continue;
    seenEmbedIds.add(rid);
    const rel = rels.get(rid);
    if (!rel) continue;
    if (rel.type.includes('/image') || /media\//i.test(rel.target)) {
      reasons.add('images');
      const fullPath = resolveOoxmlRelPath('word', rel.target);
      const img = extractImageFromArchive(archive, fullPath);
      if (img) images.push(img);
    } else if (rel.type.includes('/chart') || rel.type.includes('/diagram')) {
      reasons.add('diagrams');
    }
  }
  if (/<a:blip\b|<v:imagedata\b/.test(pXml)) {
    reasons.add('images');
  }

  // Extract OMML math equations + plain text in order
  let textParts = '';
  let htmlParts = '';

  const mathBlocks = extractBalancedElements(pXml, 'm:oMath');
  if (mathBlocks.length > 0) {
    reasons.add('math');
  }

  // Walk direct child tokens of paragraph (`w:r`, `m:oMath`, `m:oMathPara`, `w:hyperlink`)
  const pInner = getInnerXml(pXml, 'w:p');
  let cursor = 0;
  while (cursor < pInner.length) {
    const nextLt = pInner.indexOf('<', cursor);
    if (nextLt < 0) break;
    STICKY_P_CHILD_RE.lastIndex = nextLt;
    const tagMatch = STICKY_P_CHILD_RE.exec(pInner);
    if (!tagMatch) {
      cursor = nextLt + 1;
      continue;
    }
    const tag = tagMatch[1]!;
    const found = extractBalancedElementAt(pInner, nextLt, tag);
    if (!found) {
      cursor = nextLt + tag.length + 1;
      continue;
    }
    const el = found.element;
    cursor = found.end;

    if (tag === 'm:oMathPara' || tag === 'm:oMath') {
      const { text, mathml } = ommlToTextAndMathMl(el);
      if (text) {
        textParts += ` [公式: ${text}] `;
        htmlParts +=
          tag === 'm:oMathPara' ? `<div class="math-block">${mathml}</div>` : ` ${mathml} `;
      }
    } else {
      // Handle `w:t`, `w:tab`, `w:br` inside run or hyperlink
      const tokenRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\s*\/>|<w:br(?:\s[^>]*)?\/>/g;
      let tm: RegExpExecArray | null;
      while ((tm = tokenRe.exec(el)) !== null) {
        if (tm[1] !== undefined) {
          const t = decodeXmlEntities(tm[1]);
          textParts += t;
          htmlParts += escapeHtml(t);
        } else if (tm[0].startsWith('<w:tab')) {
          textParts += '\t';
          htmlParts += '&emsp;';
        } else if (!/w:type="page"/.test(tm[0])) {
          textParts += '\n';
          htmlParts += '<br/>';
        }
      }
    }
  }

  const cleanText = textParts.replace(/[ \t]+\n/g, '\n').trim();
  const imgMarkers = images.map((img) => `[图片: ${img.name}]`).join(' ');
  const combinedText = [cleanText, imgMarkers].filter(Boolean).join(' ').trim();

  let formattedText = combinedText;
  if (headingLevel > 0 && combinedText) {
    formattedText = `${'#'.repeat(headingLevel)} ${combinedText}`;
  } else if (isListItem && combinedText) {
    formattedText = `- ${combinedText}`;
  }

  const imgHtml = images
    .map((img) => `<img class="doc-img" src="${img.dataUrl}" alt="${escapeHtml(img.name)}" />`)
    .join('');

  let html = '';
  if (headingLevel > 0 && htmlParts) {
    html = `<h${headingLevel}>${htmlParts}</h${headingLevel}>${imgHtml}`;
  } else if (isListItem && htmlParts) {
    html = `<ul><li>${htmlParts}</li></ul>${imgHtml}`;
  } else if (htmlParts || imgHtml) {
    html = `${htmlParts ? `<p>${htmlParts}</p>` : ''}${imgHtml}`;
  }

  return {
    text: formattedText,
    html,
    reasons,
    images,
    pageBreakBefore,
    pageBreakAfter,
    headingTitle: headingLevel > 0 && headingLevel <= 2 && cleanText ? cleanText : undefined,
  };
}

function parseDocxTable(
  tblXml: string,
  archive: ZipArchive,
  rels: Map<string, { target: string; type: string }>
): DocxBlock {
  const reasons = new Set<DocumentComplexityReason>();
  const images: ExtractedMediaImage[] = [];

  const hasMergedCells = /<w:gridSpan\b|<w:vMerge\b/.test(tblXml);
  const rows = extractBalancedElements(getInnerXml(tblXml, 'w:tbl'), 'w:tr');
  const grid: string[][] = [];
  const htmlRows: string[] = [];
  let maxCols = 0;

  for (let rIdx = 0; rIdx < rows.length; rIdx++) {
    const cells = extractBalancedElements(getInnerXml(rows[rIdx]!, 'w:tr'), 'w:tc');
    maxCols = Math.max(maxCols, cells.length);
    const rowVals: string[] = [];
    const htmlCells: string[] = [];

    for (const cell of cells) {
      const cellInner = getInnerXml(cell, 'w:tc');
      if (/<w:tbl\b/.test(cellInner)) reasons.add('tables');
      const paras = extractBalancedElements(cellInner, 'w:p').map((p) =>
        parseDocxParagraph(p, archive, rels)
      );
      for (const p of paras) {
        for (const r of p.reasons) reasons.add(r);
        images.push(...p.images);
      }
      const cellText = paras
        .map((p) => p.text)
        .filter(Boolean)
        .join(' / ')
        .replace(/\|/g, '\\|');
      const cellHtml = paras
        .map((p) => p.html)
        .filter(Boolean)
        .join('');
      rowVals.push(cellText);
      const tag = rIdx === 0 ? 'th' : 'td';
      htmlCells.push(`<${tag}>${cellHtml || '&nbsp;'}</${tag}>`);
    }

    if (rowVals.some((v) => v.length > 0)) {
      grid.push(rowVals);
      htmlRows.push(`<tr>${htmlCells.join('')}</tr>`);
    }
  }

  if (hasMergedCells || maxCols > 5) {
    reasons.add('tables');
  }

  let md = '';
  if (grid.length > 0 && maxCols > 0) {
    const padRow = (r: string[]) => {
      const padded = [...r];
      while (padded.length < maxCols) padded.push('');
      return `| ${padded.join(' | ')} |`;
    };
    const lines = [
      padRow(grid[0]!),
      `| ${Array.from({ length: maxCols }, () => '---').join(' | ')} |`,
      ...grid.slice(1).map(padRow),
    ];
    md = lines.join('\n');
  }

  return {
    text: md,
    html: htmlRows.length > 0 ? `<table>${htmlRows.join('')}</table>` : '',
    reasons,
    images,
    pageBreakBefore: false,
    pageBreakAfter: false,
  };
}

/**
 * Parses a validated DOCX archive into paginated text, complexity annotations,
 * embedded images, and static MathML-capable HTML previews.
 */
export function parseDocxArchive(archive: ZipArchive, fileName: string): ParsedDocumentResult {
  const docXml = readZipEntryText(archive, 'word/document.xml') ?? '';
  const relsXml = readZipEntryText(archive, 'word/_rels/document.xml.rels');
  const rels = parseRelationships(relsXml);

  const bodyInner = extractFirstChildInner(docXml, 'w:body') || docXml;
  const blocks: DocxBlock[] = [];

  // Walk top-level children of <w:body> in document order: <w:p>, <w:tbl>, <w:sdt>
  let cursor = 0;
  while (cursor < bodyInner.length) {
    const nextLt = bodyInner.indexOf('<', cursor);
    if (nextLt < 0) break;
    STICKY_BODY_CHILD_RE.lastIndex = nextLt;
    const tagMatch = STICKY_BODY_CHILD_RE.exec(bodyInner);
    if (!tagMatch) {
      cursor = nextLt + 1;
      continue;
    }
    const tag = tagMatch[1]!;
    const found = extractBalancedElementAt(bodyInner, nextLt, tag);
    if (!found) {
      cursor = nextLt + tag.length + 1;
      continue;
    }
    const el = found.element;
    cursor = found.end;

    if (tag === 'w:p') {
      const b = parseDocxParagraph(el, archive, rels);
      if (b.text || b.images.length > 0 || b.pageBreakBefore || b.pageBreakAfter) {
        blocks.push(b);
      }
    } else if (tag === 'w:tbl') {
      const b = parseDocxTable(el, archive, rels);
      if (b.text || b.images.length > 0) blocks.push(b);
    } else if (tag === 'w:sdt') {
      // Unwrap structured document tag (TOC / cover / callout boxes)
      const innerParas = extractBalancedElements(el, 'w:p');
      for (const p of innerParas) {
        const b = parseDocxParagraph(p, archive, rels);
        if (b.text || b.images.length > 0) blocks.push(b);
      }
    }
  }

  // Append footnotes if present
  const footnotesXml = readZipEntryText(archive, 'word/footnotes.xml');
  if (footnotesXml) {
    const fnTexts: string[] = [];
    for (const fn of extractBalancedElements(footnotesXml, 'w:footnote')) {
      if (/w:type="(?:separator|continuationSeparator)"/.test(fn)) continue;
      const t = extractAllTextTags(fn, 'w:t').trim();
      if (t) fnTexts.push(t);
    }
    if (fnTexts.length > 0) {
      blocks.push({
        text: `### 脚注\n${fnTexts.map((t, i) => `${i + 1}. ${t}`).join('\n')}`,
        html: `<h3>脚注</h3><p>${fnTexts.map((t, i) => `${i + 1}. ${escapeHtml(t)}`).join('<br/>')}</p>`,
        reasons: new Set(),
        images: [],
        pageBreakBefore: false,
        pageBreakAfter: false,
      });
    }
  }

  // Check for document-level charts/diagrams/media even if referenced indirectly
  const allEntries = listZipEntries(archive);
  const hasAnyCharts = allEntries.some((e) => e.startsWith('word/charts/') || e.startsWith('word/diagrams/'));

  // Group blocks into pages (respecting explicit breaks + virtual char chunking)
  const pages: ParsedDocumentPage[] = [];
  let curTexts: string[] = [];
  let curHtmls: string[] = [];
  let curReasons = new Set<DocumentComplexityReason>();
  let curImages: ExtractedMediaImage[] = [];
  let curChars = 0;
  let curTitle: string | undefined;

  const flushPage = () => {
    if (curTexts.length === 0 && curImages.length === 0 && pages.length > 0) return;
    const pageNumber = pages.length + 1;
    const text = curTexts.join('\n\n').trim();
    if (pageNumber === 1 && hasAnyCharts) curReasons.add('diagrams');
    const reasonsArr = Array.from(curReasons);
    const hasComplexLayout = reasonsArr.length > 0;
    pages.push({
      pageNumber,
      title: curTitle,
      text,
      charCount: text.length,
      hasComplexLayout,
      complexityReasons: reasonsArr,
      preview: makePagePreview(text),
      renderHtml: wrapStaticPageHtml(
        `${fileName} · 第 ${pageNumber} 页${curTitle ? ` · ${curTitle}` : ''}`,
        curHtmls.join('\n')
      ),
      embeddedImages: curImages.length > 0 ? curImages : undefined,
    });
    curTexts = [];
    curHtmls = [];
    curReasons = new Set();
    curImages = [];
    curChars = 0;
    curTitle = undefined;
  };

  for (const block of blocks) {
    if (block.pageBreakBefore && (curTexts.length > 0 || curImages.length > 0)) {
      flushPage();
    }
    if (
      curChars >= DOCX_VIRTUAL_PAGE_CHAR_TARGET &&
      (curTexts.length > 0 || curImages.length > 0)
    ) {
      flushPage();
    }
    if (!curTitle && block.headingTitle) {
      curTitle = block.headingTitle;
    }
    if (block.text) {
      curTexts.push(block.text);
      curChars += block.text.length;
    }
    if (block.html) curHtmls.push(block.html);
    for (const r of block.reasons) curReasons.add(r);
    for (const img of block.images) {
      if (curImages.length < 4) curImages.push(img);
    }
    if (block.pageBreakAfter) {
      flushPage();
    }
  }

  if (curTexts.length > 0 || curImages.length > 0 || pages.length === 0) {
    flushPage();
  }

  const totalChars = pages.reduce((sum, p) => sum + p.charCount, 0);
  return {
    format: 'docx',
    pageCount: pages.length,
    totalChars,
    pages,
    canRenderPageImages: true,
  };
}

/**
 * Parses a validated PPTX archive (1 slide = 1 page) including speaker notes,
 * tables, OMML equations, embedded images, and charts.
 */
export function parsePptxArchive(archive: ZipArchive, fileName: string): ParsedDocumentResult {
  const slideEntries = listZipEntries(archive)
    .filter((e) => /^ppt\/slides\/slide(\d+)\.xml$/.test(e))
    .sort((a, b) => {
      const na = Number(/slide(\d+)\.xml$/.exec(a)?.[1] ?? 0);
      const nb = Number(/slide(\d+)\.xml$/.exec(b)?.[1] ?? 0);
      return na - nb;
    });

  const pages: ParsedDocumentPage[] = [];

  for (let i = 0; i < slideEntries.length; i++) {
    const entry = slideEntries[i]!;
    const slideNum = i + 1;
    const slideXml = readZipEntryText(archive, entry) ?? '';
    const relsPath = entry.replace('ppt/slides/', 'ppt/slides/_rels/') + '.rels';
    const rels = parseRelationships(readZipEntryText(archive, relsPath));

    const reasons = new Set<DocumentComplexityReason>();
    const images: ExtractedMediaImage[] = [];

    if (/<c:chart\b|<dgm:relIds\b/.test(slideXml)) reasons.add('diagrams');
    if (/<a:tbl\b/.test(slideXml)) reasons.add('tables');
    if (/<p:oleObj\b/.test(slideXml)) reasons.add('embedded_objects');

    const embedRe = /\b(?:r:embed|r:id)="([^"]+)"/g;
    let em: RegExpExecArray | null;
    const seen = new Set<string>();
    while ((em = embedRe.exec(slideXml)) !== null) {
      const rid = em[1]!;
      if (seen.has(rid)) continue;
      seen.add(rid);
      const rel = rels.get(rid);
      if (!rel) continue;
      if (rel.type.includes('/image') || /media\//i.test(rel.target)) {
        reasons.add('images');
        const fullPath = resolveOoxmlRelPath('ppt/slides', rel.target);
        const img = extractImageFromArchive(archive, fullPath);
        if (img && images.length < 4) images.push(img);
      } else if (rel.type.includes('/chart') || rel.type.includes('/diagram')) {
        reasons.add('diagrams');
      }
    }
    if (/<a:blip\b/.test(slideXml)) reasons.add('images');

    const paraTexts: string[] = [];
    const htmlBlocks: string[] = [];
    const mathEls = extractBalancedElements(slideXml, 'm:oMath');
    if (mathEls.length > 0) reasons.add('math');

    const paras = extractBalancedElements(slideXml, 'a:p');
    for (const p of paras) {
      const t = extractAllTextTags(p, 'a:t').trim();
      const mathInP = extractBalancedElements(p, 'm:oMath');
      let line = t;
      let htmlLine = escapeHtml(t);
      for (const mEl of mathInP) {
        const { text, mathml } = ommlToTextAndMathMl(mEl);
        if (text) {
          line = line ? `${line} [公式: ${text}]` : `[公式: ${text}]`;
          htmlLine += ` ${mathml}`;
        }
      }
      if (line) {
        paraTexts.push(line);
        htmlBlocks.push(paraTexts.length === 1 ? `<h2>${htmlLine}</h2>` : `<p>${htmlLine}</p>`);
      }
    }

    // Speaker notes if referenced
    for (const rel of rels.values()) {
      if (rel.type.includes('notesSlide')) {
        const notesPath = resolveOoxmlRelPath('ppt/slides', rel.target);
        const notesXml = readZipEntryText(archive, notesPath);
        if (notesXml) {
          const noteText = extractAllTextTags(notesXml, 'a:t').trim();
          if (noteText) {
            paraTexts.push(`> 演讲者备注：${noteText}`);
            htmlBlocks.push(`<p><em>演讲者备注：${escapeHtml(noteText)}</em></p>`);
          }
        }
      }
    }

    for (const img of images) {
      htmlBlocks.push(`<img class="doc-img" src="${img.dataUrl}" alt="${escapeHtml(img.name)}" />`);
    }

    const title = paraTexts[0]?.slice(0, 60);
    const text = paraTexts.join('\n').trim();
    const reasonsArr = Array.from(reasons);

    pages.push({
      pageNumber: slideNum,
      title: title ? `幻灯片 ${slideNum}：${title}` : `幻灯片 ${slideNum}`,
      text: text || (images.length > 0 ? `[幻灯片含 ${images.length} 张图片]` : '（空白幻灯片）'),
      charCount: text.length,
      hasComplexLayout: reasonsArr.length > 0,
      complexityReasons: reasonsArr,
      preview: makePagePreview(text || (images.length > 0 ? `含 ${images.length} 张图片` : '')),
      renderHtml: wrapStaticPageHtml(`${fileName} · 幻灯片 ${slideNum}`, htmlBlocks.join('\n')),
      embeddedImages: images.length > 0 ? images : undefined,
    });
  }

  if (pages.length === 0) {
    pages.push({
      pageNumber: 1,
      title: '幻灯片 1',
      text: '（未提取到幻灯片文本）',
      charCount: 0,
      hasComplexLayout: false,
      complexityReasons: [],
      preview: '（空演示文稿）',
    });
  }

  return {
    format: 'pptx',
    pageCount: pages.length,
    totalChars: pages.reduce((sum, p) => sum + p.charCount, 0),
    pages,
    canRenderPageImages: true,
  };
}

function colLettersToIndex(letters: string): number {
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, idx - 1);
}

/**
 * Parses a validated XLSX workbook into sheet-paginated Markdown tables (capped per page
 * so massive spreadsheets never overwhelm model context).
 */
export function parseXlsxArchive(archive: ZipArchive, fileName: string): ParsedDocumentResult {
  // 1. Parse sharedStrings.xml
  const sharedStrings: string[] = [];
  const ssXml = readZipEntryText(archive, 'xl/sharedStrings.xml');
  if (ssXml) {
    for (const si of extractBalancedElements(ssXml, 'si')) {
      sharedStrings.push(extractAllTextTags(si, 't'));
    }
  }

  // 2. Map sheet names & paths from workbook.xml + workbook.xml.rels
  const wbXml = readZipEntryText(archive, 'xl/workbook.xml') ?? '';
  const wbRels = parseRelationships(readZipEntryText(archive, 'xl/_rels/workbook.xml.rels'));

  const sheetSpecs: Array<{ name: string; path: string }> = [];
  const sheetRe = /<sheet\s+([^>]+)\/?>/g;
  let sm: RegExpExecArray | null;
  while ((sm = sheetRe.exec(wbXml)) !== null) {
    const attrs = sm[1] ?? '';
    const name = decodeXmlEntities(/\bname="([^"]+)"/.exec(attrs)?.[1] ?? `Sheet${sheetSpecs.length + 1}`);
    const rid = /\br:id="([^"]+)"/.exec(attrs)?.[1];
    const rel = rid ? wbRels.get(rid) : undefined;
    if (rel) {
      sheetSpecs.push({ name, path: resolveOoxmlRelPath('xl', rel.target) });
    }
  }

  if (sheetSpecs.length === 0) {
    const fallbackSheets = listZipEntries(archive)
      .filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/.test(e))
      .sort();
    fallbackSheets.forEach((p, idx) => sheetSpecs.push({ name: `Sheet${idx + 1}`, path: p }));
  }

  const allEntries = listZipEntries(archive);
  const hasWorkbookCharts = allEntries.some((e) => e.startsWith('xl/charts/'));
  const pages: ParsedDocumentPage[] = [];

  for (const spec of sheetSpecs) {
    const sheetXml = readZipEntryText(archive, spec.path);
    if (!sheetXml) continue;

    const sheetReasons = new Set<DocumentComplexityReason>();
    if (/<drawing\b/.test(sheetXml) || hasWorkbookCharts) {
      sheetReasons.add('diagrams');
    }

    const parsedRows: string[][] = [];
    let maxCols = 0;

    for (const rowEl of extractBalancedElements(sheetXml, 'row')) {
      if (parsedRows.length >= XLSX_MAX_PARSED_ROWS) break;
      const cells = extractBalancedElements(getInnerXml(rowEl, 'row'), 'c');
      const rowValues: string[] = [];

      for (const cell of cells) {
        const headGt = cell.indexOf('>');
        const headTag = headGt > 0 ? cell.slice(0, headGt) : cell;
        const ref = /\br="([A-Z]+)\d+"/.exec(headTag)?.[1];
        const cellType = /\bt="([^"]+)"/.exec(headTag)?.[1] ?? '';
        const colIdx = ref ? colLettersToIndex(ref) : rowValues.length;
        if (colIdx >= XLSX_MAX_COLS) continue;

        let val = '';
        if (cellType === 's') {
          const vMatch = /<v>(\d+)<\/v>/.exec(cell);
          const sIdx = vMatch ? Number(vMatch[1]) : -1;
          val = sIdx >= 0 && sIdx < sharedStrings.length ? sharedStrings[sIdx]! : '';
        } else if (cellType === 'inlineStr') {
          val = extractAllTextTags(cell, 't');
        } else if (cellType === 'b') {
          val = /<v>1<\/v>/.test(cell) ? 'TRUE' : 'FALSE';
        } else {
          const vMatch = /<v>([\s\S]*?)<\/v>/.exec(cell);
          val = vMatch ? decodeXmlEntities(vMatch[1]!) : '';
        }

        while (rowValues.length < colIdx) rowValues.push('');
        rowValues[colIdx] = val.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim();
        maxCols = Math.max(maxCols, colIdx + 1);
      }

      if (rowValues.some((v) => v.length > 0)) {
        parsedRows.push(rowValues);
      }
    }

    const totalChunks = Math.max(1, Math.ceil(parsedRows.length / XLSX_ROWS_PER_PAGE));
    for (let c = 0; c < totalChunks; c++) {
      if (pages.length >= XLSX_MAX_PAGES) break;
      const startRow = c * XLSX_ROWS_PER_PAGE;
      const chunk = parsedRows.slice(startRow, startRow + XLSX_ROWS_PER_PAGE);
      const pageNumber = pages.length + 1;
      const chunkTitle =
        totalChunks > 1
          ? `${spec.name}（第 ${startRow + 1}-${startRow + chunk.length} 行）`
          : spec.name;

      let md = `### 工作表：${chunkTitle}\n`;
      if (chunk.length > 0 && maxCols > 0) {
        const cols = Math.min(maxCols, XLSX_MAX_COLS);
        const fmt = (r: string[]) => {
          const cells = Array.from({ length: cols }, (_, k) => r[k] ?? '');
          return `| ${cells.join(' | ')} |`;
        };
        const header = c === 0 ? chunk[0]! : parsedRows[0]!;
        const body = c === 0 ? chunk.slice(1) : chunk;
        md += [
          fmt(header),
          `| ${Array.from({ length: cols }, () => '---').join(' | ')} |`,
          ...body.map(fmt),
        ].join('\n');
      } else {
        md += '（空工作表）';
      }

      const reasonsArr = Array.from(sheetReasons);
      pages.push({
        pageNumber,
        title: chunkTitle,
        text: md,
        charCount: md.length,
        hasComplexLayout: reasonsArr.length > 0,
        complexityReasons: reasonsArr,
        preview: makePagePreview(`${chunkTitle} · ${chunk.length} 行`),
      });
    }
  }

  if (pages.length === 0) {
    pages.push({
      pageNumber: 1,
      title: '工作簿',
      text: '（未提取到工作表数据）',
      charCount: 0,
      hasComplexLayout: false,
      complexityReasons: [],
      preview: '（空工作簿）',
    });
  }

  return {
    format: 'xlsx',
    pageCount: pages.length,
    totalChars: pages.reduce((sum, p) => sum + p.charCount, 0),
    pages,
    canRenderPageImages: false,
  };
}
