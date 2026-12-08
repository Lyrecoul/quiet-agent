export const INLINE_MATH_PREFIX = '\uE000KATEX:';
export const INLINE_MATH_SUFFIX = '\uE001';
export const DISPLAY_MATH_LANG = '__katex_display__';

function wrapInlineCodeSentinel(tex: string): string {
  const payload = `${INLINE_MATH_PREFIX}${tex}${INLINE_MATH_SUFFIX}`;
  // Choose a backtick fence longer than any consecutive backticks in payload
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

function wrapDisplayFence(tex: string): string {
  const clean = tex.trim();
  return `\n\n\`\`\`${DISPLAY_MATH_LANG}\n${clean}\n\`\`\`\n\n`;
}

function isEscaped(src: string, idx: number): boolean {
  let backslashes = 0;
  let i = idx - 1;
  while (i >= 0 && src[i] === '\\') {
    backslashes++;
    i--;
  }
  return backslashes % 2 === 1;
}

/**
 * Finds the closing single `$` for an inline math expression starting at `openIdx`,
 * following strict currency-safe rules (no leading/trailing whitespace inside `$...$`,
 * no newline, and closing `$` cannot be followed by a digit like `$10-$20`).
 */
function findInlineDollarClose(src: string, openIdx: number): number {
  const nextChar = src[openIdx + 1];
  if (!nextChar || nextChar === '$' || nextChar === '\n' || /\s/.test(nextChar)) {
    return -1;
  }
  // Avoid triggering when preceded by a digit (e.g. `100$`)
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
      // Must not be preceded by whitespace, and must not be followed by a digit (currency range)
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

const FENCE_OPEN_RE = /([ \t]{0,3})(`{3,}|~{3,})([^\n]*)/y;

function isClosingFenceLine(
  src: string,
  lineStart: number,
  lineEnd: number,
  fenceChar: string,
  fenceLen: number
): boolean {
  let idx = lineStart;
  let indent = 0;
  while (idx < lineEnd && (src[idx] === ' ' || src[idx] === '\t')) {
    indent++;
    if (indent > 3) return false;
    idx++;
  }
  let count = 0;
  while (idx < lineEnd && src[idx] === fenceChar) {
    count++;
    idx++;
  }
  if (count < fenceLen) return false;
  while (idx < lineEnd) {
    if (src[idx] !== ' ' && src[idx] !== '\t') return false;
    idx++;
  }
  return true;
}

/**
 * Transforms LaTeX math delimiters (`$$...$$`, `\[...\]`, `$...$`, `\(...\)`) into
 * ReactMarkdown-safe sentinels while leaving fenced code blocks and inline code spans
 * 100% untouched.
 */
export function preprocessMathMarkdown(markdown: string): string {
  if (!markdown || (!markdown.includes('$') && !markdown.includes('\\(') && !markdown.includes('\\['))) {
    return markdown;
  }

  let out = '';
  let i = 0;
  const len = markdown.length;

  while (i < len) {
    // 1. Preserve fenced code blocks (` ``` ` or `~~~`) at line start verbatim
    const atLineStart = i === 0 || markdown[i - 1] === '\n';
    if (atLineStart) {
      FENCE_OPEN_RE.lastIndex = i;
      const fenceMatch = FENCE_OPEN_RE.exec(markdown);
      if (fenceMatch) {
        const fenceChars = fenceMatch[2]!;
        const fenceChar = fenceChars[0]!;
        const fenceLen = fenceChars.length;
        const headerEnd = i + fenceMatch[0].length;
        // Scan until matching closing fence
        let scan = headerEnd;
        let closeEnd = len;
        while (scan < len) {
          const nl = markdown.indexOf('\n', scan);
          const lineStart = nl === -1 ? len : nl + 1;
          if (lineStart >= len) break;
          const nextNl = markdown.indexOf('\n', lineStart);
          const lineEnd = nextNl === -1 ? len : nextNl;
          if (isClosingFenceLine(markdown, lineStart, lineEnd, fenceChar, fenceLen)) {
            closeEnd = lineEnd;
            break;
          }
          scan = lineEnd;
        }
        out += markdown.slice(i, closeEnd);
        i = closeEnd;
        continue;
      }
    }

    // 2. Preserve inline code spans (`` `...` ``) verbatim
    if (markdown[i] === '`') {
      let ticks = 0;
      while (i + ticks < len && markdown[i + ticks] === '`') ticks++;
      const delimiter = '`'.repeat(ticks);
      const closeIdx = markdown.indexOf(delimiter, i + ticks);
      if (closeIdx !== -1) {
        out += markdown.slice(i, closeIdx + ticks);
        i = closeIdx + ticks;
        continue;
      }
      out += delimiter;
      i += ticks;
      continue;
    }

    // 3. Display math: `$$ ... $$`
    if (markdown[i] === '$' && markdown[i + 1] === '$' && !isEscaped(markdown, i)) {
      let searchFrom = i + 2;
      let closeIdx = -1;
      while (searchFrom < len) {
        const found = markdown.indexOf('$$', searchFrom);
        if (found === -1) break;
        if (!isEscaped(markdown, found)) {
          closeIdx = found;
          break;
        }
        searchFrom = found + 2;
      }
      if (closeIdx !== -1) {
        const tex = markdown.slice(i + 2, closeIdx);
        if (tex.trim()) {
          out += wrapDisplayFence(tex);
          i = closeIdx + 2;
          continue;
        }
      }
    }

    // 4. Display math: `\[ ... \]`
    if (markdown[i] === '\\' && markdown[i + 1] === '[' && !isEscaped(markdown, i)) {
      let searchFrom = i + 2;
      let closeIdx = -1;
      while (searchFrom < len) {
        const found = markdown.indexOf('\\]', searchFrom);
        if (found === -1) break;
        if (!isEscaped(markdown, found)) {
          closeIdx = found;
          break;
        }
        searchFrom = found + 2;
      }
      if (closeIdx !== -1) {
        const tex = markdown.slice(i + 2, closeIdx);
        if (tex.trim()) {
          out += wrapDisplayFence(tex);
          i = closeIdx + 2;
          continue;
        }
      }
    }

    // 5. Inline math: `\( ... \)`
    if (markdown[i] === '\\' && markdown[i + 1] === '(' && !isEscaped(markdown, i)) {
      let searchFrom = i + 2;
      let closeIdx = -1;
      while (searchFrom < len) {
        const found = markdown.indexOf('\\)', searchFrom);
        if (found === -1) break;
        if (!isEscaped(markdown, found)) {
          closeIdx = found;
          break;
        }
        searchFrom = found + 2;
      }
      if (closeIdx !== -1) {
        const tex = markdown.slice(i + 2, closeIdx).trim();
        if (tex && !tex.includes('\n')) {
          out += wrapInlineCodeSentinel(tex);
          i = closeIdx + 2;
          continue;
        }
      }
    }

    // 6. Inline math: `$ ... $` (currency-safe)
    if (markdown[i] === '$' && markdown[i + 1] !== '$' && !isEscaped(markdown, i)) {
      const closeIdx = findInlineDollarClose(markdown, i);
      if (closeIdx !== -1) {
        const tex = markdown.slice(i + 1, closeIdx);
        out += wrapInlineCodeSentinel(tex);
        i = closeIdx + 1;
        continue;
      }
    }

    out += markdown[i]!;
    i++;
  }

  return out;
}

/**
 * Checks whether a streaming Markdown prefix currently ends inside an unclosed display math block
 * (`$$` or `\[`), returning a safely closed copy so block rendering stays stable mid-stream.
 */
export function closeUnclosedStreamingMath(src: string): {
  text: string;
  hasUnclosedMath: boolean;
} {
  let inCodeFence = false;
  let inDollarBlock = false;
  let inBracketBlock = false;

  const lines = src.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;

    // Count unescaped `$$` on this line
    let pos = 0;
    while (pos < line.length) {
      const idx = line.indexOf('$$', pos);
      if (idx === -1) break;
      if (!isEscaped(line, idx)) {
        inDollarBlock = !inDollarBlock;
      }
      pos = idx + 2;
    }

    // Track `\[` / `\]` balance on this line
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
  }

  if (inDollarBlock) {
    return { text: `${src}\n$$`, hasUnclosedMath: true };
  }
  if (inBracketBlock) {
    return { text: `${src}\n\\]`, hasUnclosedMath: true };
  }
  return { text: src, hasUnclosedMath: false };
}
