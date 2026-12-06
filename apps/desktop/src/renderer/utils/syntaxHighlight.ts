export type SyntaxTokenKind =
  | 'plain'
  | 'comment'
  | 'keyword'
  | 'string'
  | 'number'
  | 'fn'
  | 'type'
  | 'attr'
  | 'operator'
  | 'punct'
  | 'add'
  | 'del';

export interface SyntaxToken {
  kind: SyntaxTokenKind;
  text: string;
}

type LangFamily =
  | 'js'
  | 'python'
  | 'shell'
  | 'json'
  | 'css'
  | 'html'
  | 'rust'
  | 'go'
  | 'c'
  | 'sql'
  | 'yaml'
  | 'diff'
  | 'plain';

function normalizeLang(lang: string): LangFamily {
  const l = lang.trim().toLowerCase();
  if (['ts', 'tsx', 'typescript', 'js', 'jsx', 'javascript', 'mjs', 'cjs'].includes(l)) return 'js';
  if (['py', 'python', 'py3'].includes(l)) return 'python';
  if (['sh', 'bash', 'zsh', 'shell', 'console', 'fish', 'dockerfile', 'docker'].includes(l)) return 'shell';
  if (['json', 'jsonc', 'json5'].includes(l)) return 'json';
  if (['css', 'scss', 'sass', 'less'].includes(l)) return 'css';
  if (['html', 'htm', 'xml', 'svg', 'vue', 'svelte'].includes(l)) return 'html';
  if (['rs', 'rust'].includes(l)) return 'rust';
  if (['go', 'golang'].includes(l)) return 'go';
  if (['c', 'h', 'cpp', 'cc', 'cxx', 'hpp', 'java', 'kt', 'kotlin', 'swift', 'cs', 'csharp'].includes(l)) return 'c';
  if (['sql', 'postgres', 'postgresql', 'mysql', 'sqlite'].includes(l)) return 'sql';
  if (['yaml', 'yml', 'toml', 'ini', 'env'].includes(l)) return 'yaml';
  if (['diff', 'patch'].includes(l)) return 'diff';
  return 'plain';
}

const KEYWORDS: Record<Exclude<LangFamily, 'json' | 'css' | 'html' | 'yaml' | 'diff' | 'plain'>, Set<string>> = {
  js: new Set([
    'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
    'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally',
    'for', 'from', 'function', 'get', 'if', 'implements', 'import', 'in', 'instanceof',
    'interface', 'let', 'new', 'null', 'of', 'package', 'private', 'protected', 'public',
    'readonly', 'return', 'set', 'static', 'super', 'switch', 'this', 'throw', 'true',
    'try', 'type', 'typeof', 'undefined', 'var', 'void', 'while', 'with', 'yield', 'as',
    'satisfies', 'keyof', 'infer', 'never', 'unknown', 'any', 'declare', 'namespace',
  ]),
  python: new Set([
    'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del',
    'elif', 'else', 'except', 'False', 'finally', 'for', 'from', 'global', 'if', 'import',
    'in', 'is', 'lambda', 'match', 'case', 'None', 'nonlocal', 'not', 'or', 'pass', 'raise',
    'return', 'True', 'try', 'while', 'with', 'yield', 'self', 'cls',
  ]),
  shell: new Set([
    'if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'while', 'until',
    'case', 'esac', 'function', 'return', 'exit', 'export', 'local', 'readonly', 'unset',
    'set', 'shift', 'source', 'exec', 'eval', 'true', 'false', 'sudo', 'cd', 'echo', 'printf',
    'test', 'trap', 'wait', 'FROM', 'RUN', 'CMD', 'COPY', 'ADD', 'WORKDIR', 'ENV', 'EXPOSE',
    'ENTRYPOINT', 'ARG', 'USER', 'LABEL',
  ]),
  rust: new Set([
    'as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'dyn', 'else', 'enum',
    'extern', 'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod',
    'move', 'mut', 'pub', 'ref', 'return', 'self', 'Self', 'static', 'struct', 'super',
    'trait', 'true', 'type', 'unsafe', 'use', 'where', 'while', 'Some', 'None', 'Ok', 'Err',
  ]),
  go: new Set([
    'break', 'case', 'chan', 'const', 'continue', 'default', 'defer', 'else', 'fallthrough',
    'for', 'func', 'go', 'goto', 'if', 'import', 'interface', 'map', 'package', 'range',
    'return', 'select', 'struct', 'switch', 'type', 'var', 'true', 'false', 'nil', 'iota',
  ]),
  c: new Set([
    'auto', 'bool', 'break', 'case', 'catch', 'char', 'class', 'const', 'constexpr',
    'continue', 'default', 'delete', 'do', 'double', 'else', 'enum', 'explicit', 'extern',
    'false', 'final', 'float', 'for', 'friend', 'goto', 'if', 'import', 'inline', 'int',
    'interface', 'let', 'long', 'namespace', 'new', 'noexcept', 'null', 'nullptr', 'operator',
    'override', 'package', 'private', 'protected', 'public', 'return', 'short', 'signed',
    'sizeof', 'static', 'struct', 'super', 'switch', 'template', 'this', 'throw', 'true',
    'try', 'typedef', 'typename', 'union', 'unsigned', 'using', 'val', 'var', 'virtual',
    'void', 'volatile', 'while', 'fun', 'func', 'guard',
  ]),
  sql: new Set([
    'SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE',
    'CREATE', 'ALTER', 'DROP', 'TABLE', 'INDEX', 'VIEW', 'JOIN', 'LEFT', 'RIGHT', 'INNER',
    'OUTER', 'FULL', 'ON', 'AS', 'AND', 'OR', 'NOT', 'NULL', 'IS', 'IN', 'EXISTS', 'BETWEEN',
    'LIKE', 'ORDER', 'BY', 'GROUP', 'HAVING', 'LIMIT', 'OFFSET', 'DISTINCT', 'UNION', 'ALL',
    'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'PRIMARY', 'KEY', 'FOREIGN', 'REFERENCES',
    'DEFAULT', 'UNIQUE', 'CONSTRAINT', 'ASC', 'DESC', 'TRUE', 'FALSE', 'WITH', 'RETURNING',
  ]),
};

const BUILTIN_TYPES = new Set([
  'string', 'number', 'boolean', 'object', 'symbol', 'bigint', 'void', 'Promise', 'Record',
  'Partial', 'Required', 'Readonly', 'Pick', 'Omit', 'Map', 'Set', 'Array', 'Date', 'Error',
  'RegExp', 'Buffer', 'Uint8Array', 'ReactNode', 'JSX',
  'i8', 'i16', 'i32', 'i64', 'i128', 'isize', 'u8', 'u16', 'u32', 'u64', 'u128', 'usize',
  'f32', 'f64', 'str', 'String', 'Vec', 'Option', 'Result', 'Box', 'Arc', 'Rc',
  'int', 'int8', 'int16', 'int32', 'int64', 'uint', 'uint8', 'uint16', 'uint32', 'uint64',
  'float32', 'float64', 'byte', 'rune', 'error', 'any',
  'dict', 'list', 'tuple', 'set', 'bytes', 'float', 'bool',
]);

function pushToken(out: SyntaxToken[], kind: SyntaxTokenKind, text: string): void {
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last.kind === kind) {
    last.text += text;
  } else {
    out.push({ kind, text });
  }
}

function readQuotedString(line: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < line.length) {
    if (line[i] === '\\' && quote !== '`') {
      i += 2;
      continue;
    }
    if (line[i] === '\\' && quote === '`') {
      i += 2;
      continue;
    }
    if (line[i] === quote) {
      return i + 1;
    }
    i++;
  }
  return line.length;
}

function tokenizeDiffLine(line: string): SyntaxToken[] {
  if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) {
    return [{ kind: 'keyword', text: line }];
  }
  if (line.startsWith('+')) {
    return [{ kind: 'add', text: line }];
  }
  if (line.startsWith('-')) {
    return [{ kind: 'del', text: line }];
  }
  return [{ kind: 'plain', text: line }];
}

function tokenizeJsonLine(line: string): SyntaxToken[] {
  const out: SyntaxToken[] = [];
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === '/' && line[i + 1] === '/') {
      pushToken(out, 'comment', line.slice(i));
      break;
    }
    if (ch === '"') {
      const end = readQuotedString(line, i, '"');
      const rest = line.slice(end).trimStart();
      const kind: SyntaxTokenKind = rest.startsWith(':') ? 'attr' : 'string';
      pushToken(out, kind, line.slice(i, end));
      i = end;
      continue;
    }
    const numMatch = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(line.slice(i));
    if (numMatch) {
      pushToken(out, 'number', numMatch[0]);
      i += numMatch[0].length;
      continue;
    }
    const kwMatch = /^(true|false|null)\b/.exec(line.slice(i));
    if (kwMatch) {
      pushToken(out, 'keyword', kwMatch[0]);
      i += kwMatch[0].length;
      continue;
    }
    if ('{}[],:'.includes(ch)) {
      pushToken(out, 'punct', ch);
      i++;
      continue;
    }
    pushToken(out, 'plain', ch);
    i++;
  }
  return out;
}

function tokenizeYamlLine(line: string): SyntaxToken[] {
  const out: SyntaxToken[] = [];
  const trimmed = line.trimStart();
  if (trimmed.startsWith('#')) {
    return [{ kind: 'comment', text: line }];
  }
  const sectionMatch = /^(\s*)(\[[^\]]+\])(.*)$/.exec(line);
  if (sectionMatch) {
    pushToken(out, 'plain', sectionMatch[1]!);
    pushToken(out, 'type', sectionMatch[2]!);
    if (sectionMatch[3]) pushToken(out, 'comment', sectionMatch[3]);
    return out;
  }
  const kvMatch = /^(\s*(?:-\s+)?)([A-Za-z0-9_.-]+)(\s*[:=])(.*)$/.exec(line);
  if (kvMatch) {
    pushToken(out, 'plain', kvMatch[1]!);
    pushToken(out, 'attr', kvMatch[2]!);
    pushToken(out, 'punct', kvMatch[3]!);
    const val = kvMatch[4] ?? '';
    const commentIdx = val.indexOf(' #');
    const mainVal = commentIdx >= 0 ? val.slice(0, commentIdx) : val;
    const commentVal = commentIdx >= 0 ? val.slice(commentIdx) : '';
    const tVal = mainVal.trim();
    if (/^(true|false|null|yes|no|~)$/i.test(tVal)) {
      pushToken(out, 'keyword', mainVal);
    } else if (/^-?\d+(\.\d+)?$/.test(tVal)) {
      pushToken(out, 'number', mainVal);
    } else if (tVal.startsWith('"') || tVal.startsWith("'")) {
      pushToken(out, 'string', mainVal);
    } else {
      pushToken(out, 'string', mainVal);
    }
    if (commentVal) pushToken(out, 'comment', commentVal);
    return out;
  }
  return [{ kind: 'plain', text: line }];
}

function tokenizeCssLine(line: string, state: { inBlockComment: boolean }): SyntaxToken[] {
  const out: SyntaxToken[] = [];
  let i = 0;
  while (i < line.length) {
    if (state.inBlockComment) {
      const end = line.indexOf('*/', i);
      if (end === -1) {
        pushToken(out, 'comment', line.slice(i));
        return out;
      }
      pushToken(out, 'comment', line.slice(i, end + 2));
      state.inBlockComment = false;
      i = end + 2;
      continue;
    }
    if (line[i] === '/' && line[i + 1] === '*') {
      state.inBlockComment = true;
      const end = line.indexOf('*/', i + 2);
      if (end === -1) {
        pushToken(out, 'comment', line.slice(i));
        return out;
      }
      pushToken(out, 'comment', line.slice(i, end + 2));
      state.inBlockComment = false;
      i = end + 2;
      continue;
    }
    if (line[i] === '/' && line[i + 1] === '/') {
      pushToken(out, 'comment', line.slice(i));
      break;
    }
    if (line[i] === '"' || line[i] === "'") {
      const end = readQuotedString(line, i, line[i]!);
      pushToken(out, 'string', line.slice(i, end));
      i = end;
      continue;
    }
    const atRule = /^@[a-zA-Z-]+/.exec(line.slice(i));
    if (atRule) {
      pushToken(out, 'keyword', atRule[0]);
      i += atRule[0].length;
      continue;
    }
    const customProp = /^--[a-zA-Z0-9_-]+/.exec(line.slice(i));
    if (customProp) {
      pushToken(out, 'attr', customProp[0]);
      i += customProp[0].length;
      continue;
    }
    const hexColor = /^#[0-9a-fA-F]{3,8}\b/.exec(line.slice(i));
    if (hexColor) {
      pushToken(out, 'number', hexColor[0]);
      i += hexColor[0].length;
      continue;
    }
    const numUnit = /^-?\d+(?:\.\d+)?(?:px|rem|em|vh|vw|%|ms|s|deg|fr)?\b/.exec(line.slice(i));
    if (numUnit) {
      pushToken(out, 'number', numUnit[0]);
      i += numUnit[0].length;
      continue;
    }
    const propMatch = /^([a-zA-Z-]+)(\s*:)/.exec(line.slice(i));
    if (propMatch && !line.slice(0, i).includes(':')) {
      pushToken(out, 'attr', propMatch[1]!);
      pushToken(out, 'punct', propMatch[2]!);
      i += propMatch[0].length;
      continue;
    }
    const fnMatch = /^([a-zA-Z_-]+)(?=\()/.exec(line.slice(i));
    if (fnMatch) {
      pushToken(out, 'fn', fnMatch[1]!);
      i += fnMatch[1]!.length;
      continue;
    }
    const selMatch = /^[.#][a-zA-Z_-][a-zA-Z0-9_-]*/.exec(line.slice(i));
    if (selMatch) {
      pushToken(out, 'type', selMatch[0]);
      i += selMatch[0].length;
      continue;
    }
    if ('{};(),:'.includes(line[i]!)) {
      pushToken(out, 'punct', line[i]!);
      i++;
      continue;
    }
    pushToken(out, 'plain', line[i]!);
    i++;
  }
  return out;
}

function tokenizeHtmlLine(line: string, state: { inBlockComment: boolean }): SyntaxToken[] {
  const out: SyntaxToken[] = [];
  let i = 0;
  while (i < line.length) {
    if (state.inBlockComment) {
      const end = line.indexOf('-->', i);
      if (end === -1) {
        pushToken(out, 'comment', line.slice(i));
        return out;
      }
      pushToken(out, 'comment', line.slice(i, end + 3));
      state.inBlockComment = false;
      i = end + 3;
      continue;
    }
    if (line.startsWith('<!--', i)) {
      const end = line.indexOf('-->', i + 4);
      if (end === -1) {
        state.inBlockComment = true;
        pushToken(out, 'comment', line.slice(i));
        return out;
      }
      pushToken(out, 'comment', line.slice(i, end + 3));
      i = end + 3;
      continue;
    }
    const tagMatch = /^(<\/?)([A-Za-z][A-Za-z0-9:_-]*)/.exec(line.slice(i));
    if (tagMatch) {
      pushToken(out, 'punct', tagMatch[1]!);
      pushToken(out, 'keyword', tagMatch[2]!);
      i += tagMatch[0].length;
      continue;
    }
    if (line.startsWith('/>', i) || line[i] === '>') {
      const tok = line.startsWith('/>', i) ? '/>' : '>';
      pushToken(out, 'punct', tok);
      i += tok.length;
      continue;
    }
    if (line[i] === '"' || line[i] === "'") {
      const end = readQuotedString(line, i, line[i]!);
      pushToken(out, 'string', line.slice(i, end));
      i = end;
      continue;
    }
    const attrMatch = /^([A-Za-z_:@][A-Za-z0-9_.:-]*)(=)/.exec(line.slice(i));
    if (attrMatch) {
      pushToken(out, 'attr', attrMatch[1]!);
      pushToken(out, 'punct', attrMatch[2]!);
      i += attrMatch[0].length;
      continue;
    }
    pushToken(out, 'plain', line[i]!);
    i++;
  }
  return out;
}

function tokenizeShellLine(line: string): SyntaxToken[] {
  const out: SyntaxToken[] = [];
  let i = 0;
  let expectCommand = true;

  while (i < line.length) {
    const ch = line[i]!;

    // Whitespace
    if (/\s/.test(ch)) {
      let j = i;
      while (j < line.length && /\s/.test(line[j]!)) j++;
      pushToken(out, 'plain', line.slice(i, j));
      i = j;
      continue;
    }

    // Comment (`#` at start or preceded by whitespace)
    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]!))) {
      pushToken(out, 'comment', line.slice(i));
      break;
    }

    // Quoted strings
    if (ch === '"' || ch === "'" || ch === '`') {
      const end = readQuotedString(line, i, ch);
      pushToken(out, 'string', line.slice(i, end));
      expectCommand = false;
      i = end;
      continue;
    }

    // Shell variables: $VAR, ${VAR}, $(...)
    const varMatch = /^\$(?:\{[^}]+\}|[A-Za-z_][A-Za-z0-9_]*|[0-9?*@#$-])/.exec(line.slice(i));
    if (varMatch) {
      pushToken(out, 'attr', varMatch[0]);
      expectCommand = false;
      i += varMatch[0].length;
      continue;
    }

    // Shell operators / pipes / redirects / line continuation
    const opMatch = /^(&&|\|\||;;|2>&1|>>|<<|\||;|&|>|<|\\$)/.exec(line.slice(i));
    if (opMatch) {
      pushToken(out, 'operator', opMatch[0]);
      if (['&&', '||', '|', ';'].includes(opMatch[0])) {
        expectCommand = true;
      }
      i += opMatch[0].length;
      continue;
    }

    // CLI flags (--unshare-all, -rf)
    const flagMatch = /^--?[A-Za-z0-9][A-Za-z0-9_-]*/.exec(line.slice(i));
    if (flagMatch && !expectCommand) {
      pushToken(out, 'attr', flagMatch[0]);
      i += flagMatch[0].length;
      continue;
    }

    // Word / identifier / path
    const wordMatch = /^[^\s"'`|;&<>\\]+/.exec(line.slice(i));
    if (wordMatch) {
      const word = wordMatch[0];
      if (KEYWORDS.shell.has(word)) {
        pushToken(out, 'keyword', word);
        expectCommand = word === 'then' || word === 'do' || word === 'else' || word === 'sudo';
      } else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
        const eqIdx = word.indexOf('=');
        pushToken(out, 'attr', word.slice(0, eqIdx));
        pushToken(out, 'operator', '=');
        pushToken(out, 'string', word.slice(eqIdx + 1));
      } else if (expectCommand) {
        pushToken(out, 'fn', word);
        expectCommand = false;
      } else if (/^-?\d+(\.\d+)?$/.test(word)) {
        pushToken(out, 'number', word);
      } else {
        pushToken(out, 'plain', word);
      }
      i += word.length;
      continue;
    }

    pushToken(out, 'plain', ch);
    i++;
  }
  return out;
}

function tokenizeGeneralCodeLine(
  line: string,
  family: 'js' | 'python' | 'rust' | 'go' | 'c' | 'sql',
  state: { inBlockComment: boolean; tripleQuote: string | null }
): SyntaxToken[] {
  const out: SyntaxToken[] = [];
  const kwSet = KEYWORDS[family];
  const supportsSlashComment = family !== 'python' && family !== 'sql';
  const supportsHashComment = family === 'python';
  const supportsDashComment = family === 'sql';
  let i = 0;

  while (i < line.length) {
    // Active multi-line block comment (`/* ... */`)
    if (state.inBlockComment) {
      const end = line.indexOf('*/', i);
      if (end === -1) {
        pushToken(out, 'comment', line.slice(i));
        return out;
      }
      pushToken(out, 'comment', line.slice(i, end + 2));
      state.inBlockComment = false;
      i = end + 2;
      continue;
    }

    // Active Python triple-quoted string
    if (state.tripleQuote) {
      const end = line.indexOf(state.tripleQuote, i);
      if (end === -1) {
        pushToken(out, 'string', line.slice(i));
        return out;
      }
      pushToken(out, 'string', line.slice(i, end + 3));
      state.tripleQuote = null;
      i = end + 3;
      continue;
    }

    const ch = line[i]!;

    // Single-line comments
    if (supportsSlashComment && ch === '/' && line[i + 1] === '/') {
      pushToken(out, 'comment', line.slice(i));
      break;
    }
    if (supportsHashComment && ch === '#') {
      pushToken(out, 'comment', line.slice(i));
      break;
    }
    if (supportsDashComment && ch === '-' && line[i + 1] === '-') {
      pushToken(out, 'comment', line.slice(i));
      break;
    }

    // Multi-line block comment start (`/* ... */`)
    if (ch === '/' && line[i + 1] === '*' && family !== 'python') {
      const end = line.indexOf('*/', i + 2);
      if (end === -1) {
        state.inBlockComment = true;
        pushToken(out, 'comment', line.slice(i));
        return out;
      }
      pushToken(out, 'comment', line.slice(i, end + 2));
      i = end + 2;
      continue;
    }

    // Python triple quotes
    if (family === 'python' && (line.startsWith('"""', i) || line.startsWith("'''", i))) {
      const delim = line.slice(i, i + 3);
      const end = line.indexOf(delim, i + 3);
      if (end === -1) {
        state.tripleQuote = delim;
        pushToken(out, 'string', line.slice(i));
        return out;
      }
      pushToken(out, 'string', line.slice(i, end + 3));
      i = end + 3;
      continue;
    }

    // Strings (`"`, `'`, `` ` ``)
    if (ch === '"' || ch === "'" || (ch === '`' && (family === 'js' || family === 'go' || family === 'sql'))) {
      const end = readQuotedString(line, i, ch);
      pushToken(out, 'string', line.slice(i, end));
      i = end;
      continue;
    }

    // Decorators / attributes (`@decorator`, `#[derive(...)]`)
    if (ch === '@' && (family === 'js' || family === 'python' || family === 'c')) {
      const decMatch = /^@[A-Za-z_][A-Za-z0-9_.]*/.exec(line.slice(i));
      if (decMatch) {
        pushToken(out, 'attr', decMatch[0]);
        i += decMatch[0].length;
        continue;
      }
    }

    // C/C++ preprocessor directives (`#include`, `#define`)
    if (family === 'c' && ch === '#') {
      const ppMatch = /^#[A-Za-z_][A-Za-z0-9_]*/.exec(line.slice(i));
      if (ppMatch) {
        pushToken(out, 'keyword', ppMatch[0]);
        i += ppMatch[0].length;
        continue;
      }
    }

    // Numeric literals (hex, binary, float, underscores)
    const numMatch = /^(?:0[xXbBoO][0-9a-fA-F_]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?)/.exec(
      line.slice(i)
    );
    if (numMatch && (i === 0 || !/[A-Za-z0-9_$]/.test(line[i - 1]!))) {
      pushToken(out, 'number', numMatch[0]);
      i += numMatch[0].length;
      continue;
    }

    // Identifiers, keywords, types, and function calls
    const idMatch = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(line.slice(i));
    if (idMatch) {
      const word = idMatch[0];
      const nextChar = line[i + word.length];
      const lookup = family === 'sql' ? word.toUpperCase() : word;

      if (kwSet.has(lookup)) {
        pushToken(out, 'keyword', word);
      } else if (BUILTIN_TYPES.has(word)) {
        pushToken(out, 'type', word);
      } else if (nextChar === '(' || (family === 'rust' && nextChar === '!')) {
        pushToken(out, 'fn', word);
      } else if (/^[A-Z][A-Za-z0-9_]*$/.test(word) && word.length > 1 && /[a-z]/.test(word)) {
        pushToken(out, 'type', word);
      } else {
        pushToken(out, 'plain', word);
      }
      i += word.length;
      continue;
    }

    // Operators & punctuation
    const opMatch = /^(=>|===|!==|==|!=|<=|>=|&&|\|\||\?\?|\.\.\.|::|->|[+\-*/%=&|^!~<>?])/.exec(
      line.slice(i)
    );
    if (opMatch) {
      pushToken(out, 'operator', opMatch[0]);
      i += opMatch[0].length;
      continue;
    }
    if ('{}[](),;:.'.includes(ch)) {
      pushToken(out, 'punct', ch);
      i++;
      continue;
    }

    pushToken(out, 'plain', ch);
    i++;
  }

  return out;
}

/**
 * Synchronously tokenizes a code block into per-line syntax tokens with zero async flash.
 * Safe to invoke on partial/streaming code blocks (gracefully handles unclosed strings/comments).
 */
export function tokenizeCodeLines(code: string, language = ''): SyntaxToken[][] {
  const family = normalizeLang(language);
  const lines = code.split('\n');

  if (family === 'plain') {
    return lines.map((line) => [{ kind: 'plain', text: line }]);
  }

  if (family === 'diff') {
    return lines.map((line) => tokenizeDiffLine(line));
  }

  if (family === 'json') {
    return lines.map((line) => tokenizeJsonLine(line));
  }

  if (family === 'yaml') {
    return lines.map((line) => tokenizeYamlLine(line));
  }

  if (family === 'shell') {
    return lines.map((line) => tokenizeShellLine(line));
  }

  const state = { inBlockComment: false, tripleQuote: null as string | null };

  if (family === 'css') {
    return lines.map((line) => tokenizeCssLine(line, state));
  }

  if (family === 'html') {
    return lines.map((line) => tokenizeHtmlLine(line, state));
  }

  return lines.map((line) => tokenizeGeneralCodeLine(line, family, state));
}
