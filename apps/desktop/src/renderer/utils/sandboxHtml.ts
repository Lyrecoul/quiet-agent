export const STRICT_OFFLINE_IFRAME_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:;";

/**
 * Safely wraps untrusted HTML in a full document with a strict offline CSP `<meta>` tag
 * injected as the very first child of `<head>` using DOMParser (never unanchored regexes).
 * Strips `<base>`, `<meta http-equiv="refresh">`, and any existing CSP meta tags.
 */
export function buildSandboxedHtmlDocument(
  rawHtml: string,
  options?: {
    headStyles?: string;
    bodyEndScript?: string;
    lang?: string;
  }
): string {
  const parser = new DOMParser();
  const doc = parser.parseFromString(rawHtml.trim(), 'text/html');

  // Remove tags that can hijack base URL, auto-navigate, or weaken/conflict with CSP
  for (const el of Array.from(doc.querySelectorAll('base'))) {
    el.remove();
  }
  for (const meta of Array.from(doc.querySelectorAll('meta[http-equiv]'))) {
    const equiv = (meta.getAttribute('http-equiv') ?? '').trim().toLowerCase();
    if (equiv === 'content-security-policy' || equiv === 'refresh') {
      meta.remove();
    }
  }

  // Ensure charset and strict CSP sit at the very top of <head>
  const head = doc.head ?? doc.createElement('head');
  if (!doc.head) {
    doc.documentElement.insertBefore(head, doc.documentElement.firstChild);
  }
  if (!doc.documentElement.getAttribute('lang') && options?.lang) {
    doc.documentElement.setAttribute('lang', options.lang);
  }

  const cspMeta = doc.createElement('meta');
  cspMeta.setAttribute('http-equiv', 'Content-Security-Policy');
  cspMeta.setAttribute('content', STRICT_OFFLINE_IFRAME_CSP);

  const charsetMeta = doc.createElement('meta');
  charsetMeta.setAttribute('charset', 'UTF-8');

  if (options?.headStyles) {
    const styleEl = doc.createElement('style');
    styleEl.id = 'qa-theme-vars';
    styleEl.textContent = options.headStyles;
    head.appendChild(styleEl);
  }

  head.insertBefore(cspMeta, head.firstChild);
  head.insertBefore(charsetMeta, head.firstChild);

  if (options?.bodyEndScript) {
    const body = doc.body ?? doc.createElement('body');
    if (!doc.body) {
      doc.documentElement.appendChild(body);
    }
    const scriptEl = doc.createElement('script');
    scriptEl.textContent = options.bodyEndScript;
    body.appendChild(scriptEl);
  }

  return `<!doctype html>\n${doc.documentElement.outerHTML}`;
}
