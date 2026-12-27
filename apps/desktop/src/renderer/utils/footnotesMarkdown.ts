export const INLINE_FOOTNOTE_PREFIX = '\uE000FN:';
export const INLINE_FOOTNOTE_SUFFIX = '\uE001';

export interface FootnoteItem {
  id: string;
  index: number;
  content: string;
  plainPreview: string;
}

export interface ExtractedFootnotesResult {
  body: string;
  items: FootnoteItem[];
  byId: Record<string, FootnoteItem>;
}

const FN_DEF_START_RE = /^[ \t]{0,3}\[\^([^\s\]]+)\]:(?:[ \t]+(.*)|[ \t]*)$/;
const FN_CONTINUATION_RE = /^(?: {2,4}|\t)(.*)$/;
const NUMERIC_FN_ID_RE = /^\d{1,3}$/;
const FENCE_OPEN_LINE_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;
const FENCE_OPEN_Y_RE = /([ \t]{0,3})(`{3,}|~{3,})([^\n]*)/y;

function isEscaped(src: string, idx: number): boolean {
  let backslashes = 0;
  let i = idx - 1;
  while (i >= 0 && src[i] === '\\') {
    backslashes++;
    i--;
  }
  return backslashes % 2 === 1;
}

function isClosingFenceLine(
  line: string,
  fenceChar: string,
  fenceLen: number
): boolean {
  let idx = 0;
  let indent = 0;
  const len = line.length;
  while (idx < len && (line[idx] === ' ' || line[idx] === '\t')) {
    indent++;
    if (indent > 3) return false;
    idx++;
  }
  let count = 0;
  while (idx < len && line[idx] === fenceChar) {
    count++;
    idx++;
  }
  if (count < fenceLen) return false;
  while (idx < len) {
    if (line[idx] !== ' ' && line[idx] !== '\t') return false;
    idx++;
  }
  return true;
}

function findInlineDollarClose(src: string, openIdx: number): number {
  const nextChar = src[openIdx + 1];
  if (!nextChar || nextChar === '$' || nextChar === '\n' || /\s/.test(nextChar)) {
    return -1;
  }
  if (openIdx > 0 && /\d/.test(src[openIdx - 1]!)) {
    return -1;
  }
  let i = openIdx + 1;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === '\n') return -1;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '$') {
      const prevChar = src[i - 1]!;
      const afterChar = src[i + 1];
      if (!/\s/.test(prevChar) && !(afterChar && /\d/.test(afterChar))) {
        return i;
      }
      return -1;
    }
    i++;
  }
  return -1;
}

function wrapInlineFootnoteSentinel(id: string): string {
  const payload = `${INLINE_FOOTNOTE_PREFIX}${id}${INLINE_FOOTNOTE_SUFFIX}`;
  let maxTicks = 0;
  const matches = payload.match(/`+/g);
  if (matches) {
    for (const m of matches) {
      if (m.length > maxTicks) maxTicks = m.length;
    }
  }
  const fence = '`'.repeat(maxTicks + 1);
  const pad = payload.startsWith('`') || payload.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${payload}${pad}${fence}`;
}

function toPlainPreview(markdown: string): string {
  const plain = markdown
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (plain.length <= 140) return plain;
  return `${plain.slice(0, 139).trimEnd()}…`;
}

/**
 * Extracts GFM footnote definitions (`[^id]: ...`) and rewrites footnote references (`[^id]`)
 * into ReactMarkdown-safe inline code sentinels BEFORE block splitting so isolated memoized
 * blocks can render clickable superscript citations with jump-to-note and back-links.
 *
 * - Leaves fenced code blocks, inline code spans, and math (`$$...$$`, `\[...\]`, `$...$`, `\(...\)`)
 *   100% untouched.
 * - Rewrites any `[^id]` with a matching definition, OR short numeric `[^1]`–`[^999]` citations
 *   (so streaming citations render cleanly before trailing definitions arrive).
 * - Never rewrites regex character classes like `[^a-z]` unless explicitly defined.
 */
const EMPTY_FOOTNOTE_ITEMS: FootnoteItem[] = [];
const EMPTY_FOOTNOTE_BY_ID: Record<string, FootnoteItem> = {};

export function extractMarkdownFootnotes(markdown: string): ExtractedFootnotesResult {
  if (!markdown || !markdown.includes('[^')) {
    return { body: markdown, items: EMPTY_FOOTNOTE_ITEMS, byId: EMPTY_FOOTNOTE_BY_ID };
  }

  // Pass 1: Extract footnote definitions (respecting fenced code & display math blocks)
  const lines = markdown.split('\n');
  const bodyLines: string[] = [];
  const definitions = new Map<string, string>();

  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let inDollarBlock = false;
  let inBracketBlock = false;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    if (inFence) {
      bodyLines.push(line);
      if (isClosingFenceLine(line, fenceChar, fenceLen)) {
        inFence = false;
      }
      i++;
      continue;
    }

    const fenceMatch = FENCE_OPEN_LINE_RE.exec(line);
    if (fenceMatch && !inDollarBlock && !inBracketBlock) {
      const chars = fenceMatch[1]!;
      inFence = true;
      fenceChar = chars[0]!;
      fenceLen = chars.length;
      bodyLines.push(line);
      i++;
      continue;
    }

    // Track display math blocks so `[^id]:` inside math is never treated as a footnote
    let dPos = 0;
    while (dPos < line.length) {
      const idx = line.indexOf('$$', dPos);
      if (idx === -1) break;
      if (!isEscaped(line, idx)) {
        inDollarBlock = !inDollarBlock;
      }
      dPos = idx + 2;
    }
    if (!inDollarBlock) {
      let bPos = 0;
      while (bPos < line.length) {
        const openIdx = line.indexOf('\\[', bPos);
        const closeIdx = line.indexOf('\\]', bPos);
        if (openIdx === -1 && closeIdx === -1) break;
        if (openIdx !== -1 && (closeIdx === -1 || openIdx < closeIdx)) {
          if (!isEscaped(line, openIdx)) inBracketBlock = true;
          bPos = openIdx + 2;
        } else {
          if (!isEscaped(line, closeIdx)) inBracketBlock = false;
          bPos = closeIdx + 2;
        }
      }
    }

    if (!inDollarBlock && !inBracketBlock) {
      const defMatch = FN_DEF_START_RE.exec(line);
      if (defMatch) {
        const id = defMatch[1]!;
        const defParts: string[] = [];
        const firstRest = (defMatch[2] ?? '').trimEnd();
        if (firstRest.length > 0) {
          defParts.push(firstRest);
        }

        i++;
        let pendingBlanks: string[] = [];
        while (i < lines.length) {
          const nextLine = lines[i]!;
          if (/^[ \t]*$/.test(nextLine)) {
            pendingBlanks.push('');
            i++;
            continue;
          }
          const contMatch = FN_CONTINUATION_RE.exec(nextLine);
          if (contMatch) {
            if (pendingBlanks.length > 0 && defParts.length > 0) {
              defParts.push(...pendingBlanks);
            }
            pendingBlanks = [];
            defParts.push(contMatch[1]!);
            i++;
            continue;
          }
          // Non-indented line terminates this definition; push buffered blanks back to body
          if (pendingBlanks.length > 0) {
            bodyLines.push(...pendingBlanks);
            pendingBlanks = [];
          }
          break;
        }

        const content = defParts.join('\n').trim();
        const prev = definitions.get(id);
        if (prev === undefined || (prev.length === 0 && content.length > 0)) {
          definitions.set(id, content);
        }
        continue;
      }
    }

    bodyLines.push(line);
    i++;
  }

  let bodyWithoutDefs = bodyLines.join('\n');
  if (definitions.size > 0) {
    bodyWithoutDefs = bodyWithoutDefs.replace(/\n{3,}/g, '\n\n').trimEnd();
  }

  // Pass 2: Rewrite valid footnote references in bodyWithoutDefs to sentinels
  const referencedOrder: string[] = [];
  const referencedSet = new Set<string>();
  const len = bodyWithoutDefs.length;
  let out = '';
  let pos = 0;

  while (pos < len) {
    // 1. Preserve fenced code blocks
    const atLineStart = pos === 0 || bodyWithoutDefs[pos - 1] === '\n';
    if (atLineStart) {
      FENCE_OPEN_Y_RE.lastIndex = pos;
      const fm = FENCE_OPEN_Y_RE.exec(bodyWithoutDefs);
      if (fm) {
        const chars = fm[2]!;
        const fChar = chars[0]!;
        const fLen = chars.length;
        let scan = pos + fm[0].length;
        let closeEnd = len;
        while (scan < len) {
          const nl = bodyWithoutDefs.indexOf('\n', scan);
          const ls = nl === -1 ? len : nl + 1;
          if (ls >= len) break;
          const nextNl = bodyWithoutDefs.indexOf('\n', ls);
          const le = nextNl === -1 ? len : nextNl;
          if (isClosingFenceLine(bodyWithoutDefs.slice(ls, le), fChar, fLen)) {
            closeEnd = le;
            break;
          }
          scan = le;
        }
        out += bodyWithoutDefs.slice(pos, closeEnd);
        pos = closeEnd;
        continue;
      }
    }

    // 2. Preserve inline code spans
    if (bodyWithoutDefs[pos] === '`') {
      let ticks = 0;
      while (pos + ticks < len && bodyWithoutDefs[pos + ticks] === '`') ticks++;
      const delimiter = '`'.repeat(ticks);
      const closeIdx = bodyWithoutDefs.indexOf(delimiter, pos + ticks);
      if (closeIdx !== -1) {
        out += bodyWithoutDefs.slice(pos, closeIdx + ticks);
        pos = closeIdx + ticks;
        continue;
      }
      out += delimiter;
      pos += ticks;
      continue;
    }

    // 3. Preserve display math: `$$ ... $$`
    if (bodyWithoutDefs[pos] === '$' && bodyWithoutDefs[pos + 1] === '$' && !isEscaped(bodyWithoutDefs, pos)) {
      let searchFrom = pos + 2;
      let closeIdx = -1;
      while (searchFrom < len) {
        const found = bodyWithoutDefs.indexOf('$$', searchFrom);
        if (found === -1) break;
        if (!isEscaped(bodyWithoutDefs, found)) {
          closeIdx = found;
          break;
        }
        searchFrom = found + 2;
      }
      if (closeIdx !== -1) {
        out += bodyWithoutDefs.slice(pos, closeIdx + 2);
        pos = closeIdx + 2;
        continue;
      }
    }

    // 4. Preserve display math: `\[ ... \]`
    if (bodyWithoutDefs[pos] === '\\' && bodyWithoutDefs[pos + 1] === '[' && !isEscaped(bodyWithoutDefs, pos)) {
      let searchFrom = pos + 2;
      let closeIdx = -1;
      while (searchFrom < len) {
        const found = bodyWithoutDefs.indexOf('\\]', searchFrom);
        if (found === -1) break;
        if (!isEscaped(bodyWithoutDefs, found)) {
          closeIdx = found;
          break;
        }
        searchFrom = found + 2;
      }
      if (closeIdx !== -1) {
        out += bodyWithoutDefs.slice(pos, closeIdx + 2);
        pos = closeIdx + 2;
        continue;
      }
    }

    // 5. Preserve inline math: `\( ... \)`
    if (bodyWithoutDefs[pos] === '\\' && bodyWithoutDefs[pos + 1] === '(' && !isEscaped(bodyWithoutDefs, pos)) {
      let searchFrom = pos + 2;
      let closeIdx = -1;
      while (searchFrom < len) {
        const found = bodyWithoutDefs.indexOf('\\)', searchFrom);
        if (found === -1) break;
        if (!isEscaped(bodyWithoutDefs, found)) {
          closeIdx = found;
          break;
        }
        searchFrom = found + 2;
      }
      if (closeIdx !== -1) {
        out += bodyWithoutDefs.slice(pos, closeIdx + 2);
        pos = closeIdx + 2;
        continue;
      }
    }

    // 6. Preserve inline math: `$ ... $`
    if (bodyWithoutDefs[pos] === '$' && bodyWithoutDefs[pos + 1] !== '$' && !isEscaped(bodyWithoutDefs, pos)) {
      const closeIdx = findInlineDollarClose(bodyWithoutDefs, pos);
      if (closeIdx !== -1) {
        out += bodyWithoutDefs.slice(pos, closeIdx + 1);
        pos = closeIdx + 1;
        continue;
      }
    }

    // 7. Footnote reference: `[^id]` (not followed by `(` or `:`)
    if (
      bodyWithoutDefs[pos] === '[' &&
      bodyWithoutDefs[pos + 1] === '^' &&
      !isEscaped(bodyWithoutDefs, pos)
    ) {
      let end = pos + 2;
      let validId = true;
      while (end < len && bodyWithoutDefs[end] !== ']') {
        const ch = bodyWithoutDefs[end]!;
        if (ch === '[' || ch === '\n' || /\s/.test(ch)) {
          validId = false;
          break;
        }
        end++;
      }
      if (validId && end > pos + 2 && end < len && bodyWithoutDefs[end] === ']') {
        const afterChar = bodyWithoutDefs[end + 1];
        if (afterChar !== '(' && afterChar !== ':') {
          const id = bodyWithoutDefs.slice(pos + 2, end);
          if (definitions.has(id) || NUMERIC_FN_ID_RE.test(id)) {
            if (!referencedSet.has(id)) {
              referencedSet.add(id);
              referencedOrder.push(id);
            }
            out += wrapInlineFootnoteSentinel(id);
            pos = end + 1;
            continue;
          }
        }
      }
    }

    out += bodyWithoutDefs[pos]!;
    pos++;
  }

  // Build ordered footnote items: referenced definitions first, then any unreferenced definitions
  const orderedIds: string[] = [];
  const addedIds = new Set<string>();
  for (const id of referencedOrder) {
    if (definitions.has(id) && !addedIds.has(id)) {
      addedIds.add(id);
      orderedIds.push(id);
    }
  }
  for (const id of definitions.keys()) {
    if (!addedIds.has(id)) {
      addedIds.add(id);
      orderedIds.push(id);
    }
  }

  const items: FootnoteItem[] = [];
  const byId: Record<string, FootnoteItem> = {};
  for (let idx = 0; idx < orderedIds.length; idx++) {
    const id = orderedIds[idx]!;
    const content = definitions.get(id) ?? '';
    const item: FootnoteItem = {
      id,
      index: idx + 1,
      content,
      plainPreview: toPlainPreview(content),
    };
    items.push(item);
    byId[id] = item;
  }

  return {
    body: out,
    items,
    byId,
  };
}
