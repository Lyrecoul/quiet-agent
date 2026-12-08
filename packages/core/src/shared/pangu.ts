/**
 * High-performance Pangu CJK/Latin/Number automatic spacing engine.
 *
 * Design goals:
 * - Zero-allocation O(N) integer char-code pre-check: strings that are pure CJK,
 *   pure Latin/digits, or already spaced return immediately without executing any RegExp.
 * - Linear-time non-backtracking regexes only run on strings that actually have an
 *   unspaced CJK <-> half-width boundary.
 * - Idempotent (`panguSpacing(panguSpacing(s)) === panguSpacing(s)`), preserves
 *   leading/trailing whitespace, never breaks full-width punctuation, hashtags,
 *   or compact CJK/CJK slashes like `新建/重命名`.
 */

const CJK_CLASS =
  '\u2e80-\u2eff\u2f00-\u2fdf\u3040-\u309f\u30a0-\u30ff\u3100-\u312f\u3200-\u32ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff';

const ANS_CORE_CLASS = 'A-Za-z0-9\u00c0-\u024f\u0370-\u03ff';

// 1. Paired straight double quotes & backticks next to CJK (never adds space inside quotes)
const RE_CJK_OPEN_DQUOTE = new RegExp(`([${CJK_CLASS}])("[^"\\n]+")`, 'g');
const RE_CLOSE_DQUOTE_CJK = new RegExp(`("[^"\\n]+")([${CJK_CLASS}])`, 'g');
const RE_CJK_OPEN_TICK = new RegExp(`([${CJK_CLASS}])(\`[^\`\\n]+\`)`, 'g');
const RE_CLOSE_TICK_CJK = new RegExp(`(\`[^\`\\n]+\`)([${CJK_CLASS}])`, 'g');

// 2. Half-width brackets outside CJK (never adds space inside brackets)
const RE_CJK_OPEN_BRACKET = new RegExp(`([${CJK_CLASS}])([(\\[{<])`, 'g');
const RE_CLOSE_BRACKET_CJK = new RegExp(`([)\\]}>])([${CJK_CLASS}])`, 'g');

// 3. Binary operators (+, =, &, |) between two CJK characters (keeps `/` and `-` compact)
const RE_CJK_OP_CJK = new RegExp(`([${CJK_CLASS}])([+=&|])([${CJK_CLASS}])`, 'g');

// 4. Alphanumeric with trailing +/# (e.g. C++开发, C#语言, A+评级)
const RE_ANS_PLUS_HASH_CJK = new RegExp(`([A-Za-z0-9][+#]+)([${CJK_CLASS}])`, 'g');

// 5. Core CJK <-> ANS & prefix/suffix symbols
const RE_CJK_TO_ANS = new RegExp(
  `([${CJK_CLASS}])([${ANS_CORE_CLASS}$€£¥~@#\u2318\u2325\u21e7\u2303])`,
  'g'
);
const RE_ANS_TO_CJK = new RegExp(
  `([${ANS_CORE_CLASS}%°℃℉])([${CJK_CLASS}])`,
  'g'
);

/**
 * Returns true if UTF-16 code unit `c` is a CJK ideograph / kana / bopomofo character.
 * Full-width punctuation (e.g. `，。！？（）「」`) intentionally returns false.
 */
export function isCjkCharCode(c: number): boolean {
  if (c < 0x2e80) return false;
  // Most common Hanzi block checked first for branch prediction
  if (c >= 0x4e00 && c <= 0x9fff) return true;
  if (c >= 0x3400 && c <= 0x4dbf) return true;
  if (c >= 0x3040 && c <= 0x30ff) return true;
  if (c >= 0x2e80 && c <= 0x2eff) return true;
  if (c >= 0x2f00 && c <= 0x2fdf) return true;
  if (c >= 0x3100 && c <= 0x312f) return true;
  if (c >= 0x3200 && c <= 0x32ff) return true;
  if (c >= 0xf900 && c <= 0xfaff) return true;
  return false;
}

/**
 * Fast predicate for non-CJK characters that can participate in a Pangu boundary.
 * Used only for the O(N) pre-check and cross-node inline boundary checks.
 */
function isPanguCandidateNonCjkCode(c: number): boolean {
  // Fast ASCII path
  if (c <= 0x7e) {
    // 0-9, A-Z, a-z
    if ((c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)) {
      return true;
    }
    // Punctuation/symbols that participate in Pangu rules:
    // " # $ % & ( ) + < = > @ [ ] ` { | } ~
    switch (c) {
      case 0x22: // "
      case 0x23: // #
      case 0x24: // $
      case 0x25: // %
      case 0x26: // &
      case 0x28: // (
      case 0x29: // )
      case 0x2b: // +
      case 0x3c: // <
      case 0x3d: // =
      case 0x3e: // >
      case 0x40: // @
      case 0x5b: // [
      case 0x5d: // ]
      case 0x60: // `
      case 0x7b: // {
      case 0x7c: // |
      case 0x7d: // }
      case 0x7e: // ~
        return true;
      default:
        return false;
    }
  }
  // Latin-1 Supplement / Extended letters & Greek
  if ((c >= 0x00c0 && c <= 0x024f) || (c >= 0x0370 && c <= 0x03ff)) return true;
  // Currency, degree/temperature, macOS shortcut symbols
  switch (c) {
    case 0x00a3: // £
    case 0x00a5: // ¥
    case 0x00b0: // °
    case 0x20ac: // €
    case 0x2103: // ℃
    case 0x2109: // ℉
    case 0x21e7: // ⇧
    case 0x2303: // ⌃
    case 0x2318: // ⌘
    case 0x2325: // ⌥
      return true;
    default:
      return false;
  }
}

function isBoundaryRightStartCode(c: number): boolean {
  if (c <= 0x7e) {
    if ((c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)) {
      return true;
    }
    return c === 0x24 || c === 0x7e || c === 0x40 || c === 0x23; // $ ~ @ #
  }
  if ((c >= 0x00c0 && c <= 0x024f) || (c >= 0x0370 && c <= 0x03ff)) return true;
  return (
    c === 0x00a3 ||
    c === 0x00a5 ||
    c === 0x20ac ||
    c === 0x2318 ||
    c === 0x2325 ||
    c === 0x21e7 ||
    c === 0x2303
  );
}

function isBoundaryLeftEndCode(c: number): boolean {
  if (c <= 0x7e) {
    if ((c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)) {
      return true;
    }
    return c === 0x25 || c === 0x2b || c === 0x23; // % + #
  }
  if ((c >= 0x00c0 && c <= 0x024f) || (c >= 0x0370 && c <= 0x03ff)) return true;
  return c === 0x00b0 || c === 0x2103 || c === 0x2109;
}

/**
 * O(N) zero-allocation check indicating whether `text` contains at least one
 * unspaced CJK <-> half-width candidate boundary.
 */
export function needsPanguSpacing(text: string): boolean {
  const len = text.length;
  if (len < 2) return false;

  let prevKind = 0; // 0 = neutral/space, 1 = CJK, 2 = non-CJK candidate
  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i);
    let kind = 0;
    if (c >= 0x2e80) {
      if (isCjkCharCode(c)) kind = 1;
    } else if (isPanguCandidateNonCjkCode(c)) {
      kind = 2;
    }

    if ((prevKind === 1 && kind === 2) || (prevKind === 2 && kind === 1)) {
      return true;
    }
    prevKind = kind;
  }

  return false;
}

/**
 * O(1) boundary check between two adjacent inline DOM nodes (e.g. `"使用"` + `<code>React</code>`).
 * Returns true if a single space should be inserted between `leftLastCode` and `rightFirstCode`.
 */
export function needsPanguBoundarySpace(leftLastCode: number, rightFirstCode: number): boolean {
  if (isCjkCharCode(leftLastCode) && isBoundaryRightStartCode(rightFirstCode)) {
    return true;
  }
  if (isBoundaryLeftEndCode(leftLastCode) && isCjkCharCode(rightFirstCode)) {
    return true;
  }
  return false;
}

/**
 * Inserts Pangu spacing between CJK characters and half-width Latin letters, digits,
 * and qualifying symbols. Preserves leading/trailing whitespace and returns the
 * original string reference untouched whenever no change is needed.
 */
export function panguSpacing(text: string): string {
  if (!needsPanguSpacing(text)) {
    return text;
  }

  let out = text;

  // Fast-guard optional rule groups with cheap indexOf checks
  if (out.indexOf('"') !== -1) {
    out = out.replace(RE_CJK_OPEN_DQUOTE, '$1 $2').replace(RE_CLOSE_DQUOTE_CJK, '$1 $2');
  }
  if (out.indexOf('`') !== -1) {
    out = out.replace(RE_CJK_OPEN_TICK, '$1 $2').replace(RE_CLOSE_TICK_CJK, '$1 $2');
  }

  out = out
    .replace(RE_CJK_OPEN_BRACKET, '$1 $2')
    .replace(RE_CLOSE_BRACKET_CJK, '$1 $2')
    .replace(RE_CJK_OP_CJK, '$1 $2 $3')
    .replace(RE_ANS_PLUS_HASH_CJK, '$1 $2')
    .replace(RE_CJK_TO_ANS, '$1 $2')
    .replace(RE_ANS_TO_CJK, '$1 $2');

  return out;
}
