export interface LineDiffResult {
  addedLines: number;
  removedLines: number;
  diff: string;
  truncated: boolean;
}

type DiffOp =
  | { type: 'equal'; text: string; oldLine: number; newLine: number }
  | { type: 'delete'; text: string; oldLine: number }
  | { type: 'insert'; text: string; newLine: number };

const DEFAULT_CONTEXT_LINES = 3;
const DEFAULT_MAX_DIFF_CHARS = 16_000;
const MAX_LCS_CELLS = 250_000;

function splitNormalizedLines(raw: string): string[] {
  if (!raw) return [];
  const normalized = raw.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

/**
 * Computes line-level additions, removals, and a unified diff string between `before` and `after`.
 * Strips common prefix/suffix lines first and uses exact LCS for bounded middle regions,
 * falling back to a single replacement hunk when very large edits exceed `MAX_LCS_CELLS`.
 */
export function computeLineDiff(
  before: string,
  after: string,
  filePath: string,
  options?: { contextLines?: number; maxDiffChars?: number }
): LineDiffResult {
  const contextLines = Math.max(0, options?.contextLines ?? DEFAULT_CONTEXT_LINES);
  const maxDiffChars = Math.max(512, options?.maxDiffChars ?? DEFAULT_MAX_DIFF_CHARS);

  const oldLines = splitNormalizedLines(before);
  const newLines = splitNormalizedLines(after);

  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midOld = oldLines.slice(prefix, oldLines.length - suffix);
  const midNew = newLines.slice(prefix, newLines.length - suffix);

  if (midOld.length === 0 && midNew.length === 0) {
    return {
      addedLines: 0,
      removedLines: 0,
      diff: '',
      truncated: false,
    };
  }

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ type: 'equal', text: oldLines[i]!, oldLine: i + 1, newLine: i + 1 });
  }

  const m = midOld.length;
  const n = midNew.length;

  if (m * n <= MAX_LCS_CELLS) {
    // Classic DP LCS table over Int32Array for compact, GC-free line diffing
    const cols = n + 1;
    const dp = new Int32Array((m + 1) * cols);
    for (let i = m - 1; i >= 0; i--) {
      const rowOffset = i * cols;
      const nextRowOffset = (i + 1) * cols;
      for (let j = n - 1; j >= 0; j--) {
        if (midOld[i] === midNew[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1]! + 1;
        } else {
          const down = dp[nextRowOffset + j]!;
          const right = dp[rowOffset + j + 1]!;
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midOld[i] === midNew[j]) {
        ops.push({
          type: 'equal',
          text: midOld[i]!,
          oldLine: prefix + i + 1,
          newLine: prefix + j + 1,
        });
        i++;
        j++;
      } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!) {
        ops.push({ type: 'delete', text: midOld[i]!, oldLine: prefix + i + 1 });
        i++;
      } else {
        ops.push({ type: 'insert', text: midNew[j]!, newLine: prefix + j + 1 });
        j++;
      }
    }
    while (i < m) {
      ops.push({ type: 'delete', text: midOld[i]!, oldLine: prefix + i + 1 });
      i++;
    }
    while (j < n) {
      ops.push({ type: 'insert', text: midNew[j]!, newLine: prefix + j + 1 });
      j++;
    }
  } else {
    for (let i = 0; i < m; i++) {
      ops.push({ type: 'delete', text: midOld[i]!, oldLine: prefix + i + 1 });
    }
    for (let j = 0; j < n; j++) {
      ops.push({ type: 'insert', text: midNew[j]!, newLine: prefix + j + 1 });
    }
  }

  for (let s = 0; s < suffix; s++) {
    const oldIdx = oldLines.length - suffix + s;
    const newIdx = newLines.length - suffix + s;
    ops.push({
      type: 'equal',
      text: oldLines[oldIdx]!,
      oldLine: oldIdx + 1,
      newLine: newIdx + 1,
    });
  }

  let addedLines = 0;
  let removedLines = 0;
  const changeIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx++) {
    const op = ops[idx]!;
    if (op.type === 'insert') {
      addedLines++;
      changeIndices.push(idx);
    } else if (op.type === 'delete') {
      removedLines++;
      changeIndices.push(idx);
    }
  }

  // Group nearby changes into unified diff hunks with surrounding context
  const hunks: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const prev = hunks[hunks.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      hunks.push({ start, end });
    }
  }

  const cleanPath = filePath.replace(/\\/g, '/');
  const linesOut: string[] = [`--- a/${cleanPath}`, `+++ b/${cleanPath}`];

  for (const hunk of hunks) {
    let oldCount = 0;
    let newCount = 0;
    let oldStart = 0;
    let newStart = 0;
    const body: string[] = [];

    for (let idx = hunk.start; idx <= hunk.end; idx++) {
      const op = ops[idx]!;
      if (op.type === 'equal') {
        if (oldStart === 0) oldStart = op.oldLine;
        if (newStart === 0) newStart = op.newLine;
        oldCount++;
        newCount++;
        body.push(` ${op.text}`);
      } else if (op.type === 'delete') {
        if (oldStart === 0) oldStart = op.oldLine;
        oldCount++;
        body.push(`-${op.text}`);
      } else {
        if (newStart === 0) newStart = op.newLine;
        newCount++;
        body.push(`+${op.text}`);
      }
    }

    if (oldStart === 0) oldStart = 0;
    if (newStart === 0) newStart = 0;
    linesOut.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    linesOut.push(...body);
  }

  let diff = linesOut.join('\n');
  let truncated = false;
  if (diff.length > maxDiffChars) {
    const suffixNote = '\n... (diff truncated)';
    diff = diff.slice(0, Math.max(0, maxDiffChars - suffixNote.length)) + suffixNote;
    truncated = true;
  }

  return {
    addedLines,
    removedLines,
    diff,
    truncated,
  };
}
