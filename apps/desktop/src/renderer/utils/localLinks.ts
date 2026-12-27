export interface ParsedLocalFileLink {
  /** Decoded file path (without `file://` or `#L...` / `:line` suffix). */
  filePath: string;
  /** Optional 1-based start line extracted from `#L12` or `:12`. */
  startLine?: number;
  /** Optional 1-based end line extracted from `#L12-L24` or `:12-24`. */
  endLine?: number;
  /** Formatted line range tag such as `L12` or `L12-L24`. */
  lineLabel?: string;
}

const EXTERNAL_SCHEME_RE = /^(https?:|mailto:|tel:|data:|blob:|javascript:)/i;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Parses an href from Markdown links and returns structured info when it refers to a
 * local file path (`file:///...`, `/abs/...`, `C:\...`, `./rel/...`, `src/foo.ts#L10-L20`).
 * Returns `null` for web URLs (`http(s)://`, `mailto:`, etc.) or pure `#anchor` fragments.
 */
export function parseLocalFileHref(rawHref: string): ParsedLocalFileLink | null {
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed.startsWith('#')) {
    return null;
  }

  let working = trimmed;
  let isFileUri = false;
  let isVirtualLocalUri = false;

  if (/^file:\/\//i.test(working)) {
    isFileUri = true;
    working = working.replace(/^file:\/\//i, '');
    // Reject non-local UNC/authority paths (e.g. file://evil.host/share/x or file:////host/share)
    if (/^\/{2,}/.test(working) || (/^[^/\\]+[/\\]/.test(working) && !/^localhost\//i.test(working) && !WINDOWS_DRIVE_RE.test(working))) {
      return null;
    }
    // Strip optional `localhost` authority: `file://localhost/home/...` -> `/home/...`
    if (/^localhost\//i.test(working)) {
      working = working.slice('localhost'.length);
    }
    // Windows `file:///C:/path` -> `C:/path`
    if (/^\/[a-zA-Z]:[\\/]/.test(working)) {
      working = working.slice(1);
    }
  } else if (/^(?:sandbox|workspace):/i.test(working)) {
    isVirtualLocalUri = true;
    working = working.replace(/^(?:sandbox|workspace):(?:\/\/(?:localhost)?)?/i, '');
    if (/^\/[a-zA-Z]:[\\/]/.test(working)) {
      working = working.slice(1);
    }
  } else if (EXTERNAL_SCHEME_RE.test(working)) {
    return null;
  }

  let startLine: number | undefined;
  let endLine: number | undefined;

  // 1. Extract `#L12` or `#L12-L25` or `#12` fragment
  const hashIdx = working.indexOf('#');
  if (hashIdx >= 0) {
    const fragment = working.slice(hashIdx + 1).trim();
    working = working.slice(0, hashIdx);
    const fragMatch = /^L?(\d+)(?:-L?(\d+))?$/i.exec(fragment);
    if (fragMatch) {
      startLine = Number(fragMatch[1]);
      if (fragMatch[2]) endLine = Number(fragMatch[2]);
    }
  }

  // Strip query string if any
  const queryIdx = working.indexOf('?');
  if (queryIdx >= 0) {
    working = working.slice(0, queryIdx);
  }

  // 2. Extract trailing `:12` or `:12-25` or `:12:5` (preserving Windows `C:\...` drive colon)
  const colonMatch = /:(\d+)(?:-(\d+))?(?::\d+)?$/.exec(working);
  if (colonMatch && colonMatch.index > (WINDOWS_DRIVE_RE.test(working) ? 2 : 0)) {
    if (startLine === undefined) {
      startLine = Number(colonMatch[1]);
      if (colonMatch[2]) endLine = Number(colonMatch[2]);
    }
    working = working.slice(0, colonMatch.index);
  }

  let decoded = safeDecodeURIComponent(working).trim();
  if (!decoded) return null;
  if (/^(\\\\|\/\/)/.test(decoded)) return null;

  if (
    isVirtualLocalUri &&
    decoded.startsWith('/') &&
    !/^\/(?:home|Users|tmp|var|opt|etc|Volumes|root)\//i.test(decoded)
  ) {
    decoded = decoded.replace(/^\/+/, '');
  }

  const looksLocal =
    isFileUri ||
    isVirtualLocalUri ||
    decoded.startsWith('/') ||
    decoded.startsWith('./') ||
    decoded.startsWith('../') ||
    decoded.startsWith('~/') ||
    WINDOWS_DRIVE_RE.test(decoded) ||
    /^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_. -]+)+(?:\.[a-zA-Z0-9]{1,12})?$/.test(decoded) ||
    /^[a-zA-Z0-9_.-]+\.[a-zA-Z0-9]{1,12}$/.test(decoded) ||
    (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(decoded) &&
      /^[^\r\n\t<>:"|?*]+\.[a-zA-Z0-9]{1,12}$/.test(decoded));

  if (!looksLocal) {
    return null;
  }

  const lineLabel =
    startLine !== undefined
      ? endLine !== undefined && endLine !== startLine
        ? `L${startLine}-L${endLine}`
        : `L${startLine}`
      : undefined;

  return {
    filePath: decoded,
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    ...(lineLabel ? { lineLabel } : {}),
  };
}
