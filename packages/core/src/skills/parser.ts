import type { SkillRecord } from './types.js';

export interface ParsedSkillDocument {
  name: string;
  description: string;
  version?: string;
  author?: string;
  tags: string[];
  instructions: string;
  rawMarkdown: string;
}

export interface ParsedGitHubUrl {
  owner: string;
  repo: string;
  branch?: string;
  subpath: string;
  isBlob: boolean;
}

/**
 * Normalizes any raw string into a clean lowercase slug safe for folder names and `/slug` commands.
 */
export function sanitizeSkillSlug(raw: string, fallback = 'custom-skill'): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/\.md$/i, '')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 64);

  if (!cleaned || !/^[a-z0-9]/.test(cleaned)) {
    return fallback;
  }
  return cleaned;
}

function unquoteYamlValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed.trim();
    } catch {
      // Fallback to simple unquote
    }
    return trimmed.slice(1, -1).trim();
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'").trim();
  }
  return trimmed;
}

function parseInlineYamlList(raw: string): string[] {
  const trimmed = raw.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.map((item) => String(item).trim()).filter(Boolean);
      }
    } catch {
      // Fallback to token split for unquoted or single-quoted YAML inline lists
    }
  }
  const inner = trimmed.replace(/^\[/, '').replace(/\]$/, '');
  if (!inner.trim()) return [];
  const items: string[] = [];
  let current = '';
  let quoteChar: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quoteChar === '"') {
      current += ch;
      escaped = true;
      continue;
    }
    if ((ch === '"' || ch === "'") && (!quoteChar || quoteChar === ch)) {
      quoteChar = quoteChar === ch ? null : ch;
      current += ch;
      continue;
    }
    if (ch === ',' && !quoteChar) {
      const val = unquoteYamlValue(current);
      if (val) items.push(val);
      current = '';
      continue;
    }
    current += ch;
  }
  const tail = unquoteYamlValue(current);
  if (tail) items.push(tail);
  return items;
}

/**
 * Parses a standard Agent Skill `SKILL.md` file with YAML frontmatter and Markdown body.
 * Zero external YAML parser dependency; supports scalar fields, folded/literal blocks, and inline/block tag lists.
 */
export function parseSkillMarkdown(rawMarkdown: string, fallbackSlug = 'skill'): ParsedSkillDocument {
  const normalized = rawMarkdown.replace(/\r\n/g, '\n');
  let body = normalized.trim();
  const meta: Record<string, string> = {};
  const tags: string[] = [];

  const fmMatch = /^---\s*\n([\s\S]*?)\n---\s*(?:\n|$)/.exec(normalized);
  if (fmMatch) {
    const fmBlock = fmMatch[1] ?? '';
    body = normalized.slice(fmMatch[0].length).trim();

    const lines = fmBlock.split('\n');
    let currentKey: string | null = null;
    let inListForTags = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;

      if (inListForTags && /^\s*-\s+(.+)$/.test(line)) {
        const itemMatch = /^\s*-\s+(.+)$/.exec(line);
        if (itemMatch?.[1]) {
          tags.push(unquoteYamlValue(itemMatch[1]));
        }
        continue;
      }

      // Indented continuation of multi-line description/value
      if (currentKey && /^\s{2,}\S/.test(line) && !/^\s*-\s+/.test(line)) {
        meta[currentKey] = meta[currentKey]
          ? `${meta[currentKey]} ${trimmed}`
          : trimmed;
        continue;
      }

      const kvMatch = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line);
      if (kvMatch) {
        const key = kvMatch[1]!.toLowerCase();
        const val = kvMatch[2]!.trim();
        currentKey = key;
        inListForTags = false;

        if (key === 'tags' || key === 'keywords') {
          if (val.startsWith('[') && val.endsWith(']')) {
            tags.push(...parseInlineYamlList(val));
          } else if (!val) {
            inListForTags = true;
          } else {
            tags.push(...val.split(',').map((t) => unquoteYamlValue(t)).filter(Boolean));
          }
        } else if (val === '>' || val === '|' || val === '>-' || val === '|-') {
          meta[key] = '';
        } else {
          meta[key] = unquoteYamlValue(val);
        }
      }
    }
  }

  // Fallback name from first Markdown H1 heading or slug
  let name = meta.name?.trim() || '';
  if (!name) {
    const h1 = /^#\s+(.+)$/m.exec(body);
    name = h1?.[1]?.trim() || fallbackSlug;
  }

  // Fallback description from first non-heading paragraph
  let description = meta.description?.trim() || '';
  if (!description) {
    const firstPara = body
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .find((p) => p && !p.startsWith('#') && !p.startsWith('```'));
    description = firstPara
      ? firstPara.replace(/\s+/g, ' ').slice(0, 160)
      : `自定义技能 ${name}`;
  }

  const dedupedTags = Array.from(new Set(tags.map((t) => t.trim()).filter(Boolean))).slice(0, 12);

  return {
    name,
    description,
    version: meta.version?.trim() || undefined,
    author: meta.author?.trim() || undefined,
    tags: dedupedTags,
    instructions: body,
    rawMarkdown: normalized,
  };
}

export function serializeSkillMarkdown(
  meta: {
    name: string;
    description: string;
    version?: string;
    author?: string;
    tags?: string[];
  },
  instructions: string
): string {
  const quote = (val: string) => JSON.stringify(val.trim());
  const fmLines = [
    '---',
    `name: ${quote(meta.name)}`,
    `description: ${quote(meta.description)}`,
  ];
  if (meta.version?.trim()) {
    fmLines.push(`version: ${quote(meta.version)}`);
  }
  if (meta.author?.trim()) {
    fmLines.push(`author: ${quote(meta.author)}`);
  }
  const cleanTags = (meta.tags ?? []).map((t) => t.trim()).filter(Boolean);
  if (cleanTags.length > 0) {
    fmLines.push(`tags: [${cleanTags.map((t) => quote(t)).join(', ')}]`);
  }
  fmLines.push('---', '', instructions.trim(), '');
  return fmLines.join('\n');
}

/**
 * Parses common GitHub repository, tree, or blob URLs into structured coordinates.
 * Examples:
 * - `https://github.com/owner/repo`
 * - `https://github.com/owner/repo/tree/main/skills/code-review`
 * - `https://github.com/owner/repo/blob/main/skills/code-review/SKILL.md`
 */
export function parseGitHubSkillUrl(rawUrl: string): ParsedGitHubUrl | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.hostname !== 'github.com' && parsed.hostname !== 'www.github.com') {
      return null;
    }
    const segs = parsed.pathname.split('/').filter(Boolean);
    if (segs.length < 2) return null;
    const owner = segs[0]!;
    const repo = segs[1]!.replace(/\.git$/i, '');

    if (segs.length >= 4 && (segs[2] === 'tree' || segs[2] === 'blob')) {
      const isBlob = segs[2] === 'blob';
      const branch = segs[3]!;
      const subpath = segs.slice(4).join('/');
      return { owner, repo, branch, subpath, isBlob };
    }

    return { owner, repo, subpath: '', isBlob: false };
  } catch {
    return null;
  }
}

/**
 * Detects leading `/<skill-slug>` invocations in a user prompt (e.g. `/code-review 请审查这个 PR`).
 * Only matches slugs present in `availableSlugs`, leaving built-in commands like `/plan` untouched.
 */
export function extractLeadingSkillInvocations(
  prompt: string,
  availableSlugs: readonly string[]
): { slugs: string[]; strippedPrompt: string } {
  if (!prompt || availableSlugs.length === 0) {
    return { slugs: [], strippedPrompt: prompt };
  }

  const slugSet = new Set(availableSlugs.map((s) => s.toLowerCase()));
  const matched: string[] = [];
  let remaining = prompt.trimStart();

  while (true) {
    const m = /^\/([a-zA-Z0-9_-]+)(?=\s|$)/.exec(remaining);
    if (!m) break;
    const candidate = m[1]!.toLowerCase();
    if (!slugSet.has(candidate)) break;
    if (!matched.includes(candidate)) {
      matched.push(candidate);
    }
    remaining = remaining.slice(m[0].length).trimStart();
  }

  return {
    slugs: matched,
    strippedPrompt: matched.length > 0 ? remaining : prompt,
  };
}

/**
 * Builds the dynamic Skills section appended to the Agent system prompt.
 * - Skills with `activationMode === 'always'` or explicitly invoked via `/<slug>` get their full
 *   instructions injected directly under `<active_skills>`.
 * - Remaining enabled skills are exposed via progressive disclosure under `<available_skills>`,
 *   instructing the Agent to call `use_skill` when relevant.
 */
export function buildSkillsPromptSection(params: {
  skills: readonly SkillRecord[];
  explicitlyInvokedSlugs?: readonly string[];
}): string | undefined {
  const enabledSkills = params.skills.filter((s) => s.enabled);
  if (enabledSkills.length === 0) return undefined;

  const invokedSet = new Set((params.explicitlyInvokedSlugs ?? []).map((s) => s.toLowerCase()));
  const activeNow: SkillRecord[] = [];
  const onDemand: SkillRecord[] = [];

  for (const skill of enabledSkills) {
    if (skill.activationMode === 'always' || invokedSet.has(skill.slug.toLowerCase())) {
      activeNow.push(skill);
    } else {
      onDemand.push(skill);
    }
  }

  const sections: string[] = [];

  if (activeNow.length > 0) {
    const blocks = activeNow.map((s) => {
      const filesNote =
        s.companionFiles.length > 0
          ? `\n\n[Companion reference files available via use_skill(slug="${s.slug}", file="..."): ${s.companionFiles.slice(0, 10).join(', ')}]`
          : '';
      return `### Skill: ${s.name} (/${s.slug})\n${s.instructions.trim()}${filesNote}`;
    });
    sections.push(
      `<active_skills>\nThe following skills are active for this turn. Follow their workflows and constraints carefully:\n\n${blocks.join('\n\n---\n\n')}\n</active_skills>`
    );
  }

  if (onDemand.length > 0) {
    const lines = onDemand.map((s) =>
      s.name.toLowerCase() === s.slug.toLowerCase()
        ? `- ${s.slug}: ${s.description}`
        : `- ${s.slug} (${s.name}): ${s.description}`
    );
    sections.push(
      `<available_skills>\nThe user has enabled the following reusable skills. If a skill clearly applies to the user's request—or if an already-loaded skill instructs you to invoke another skill—call the \`use_skill\` tool with its \`slug\` before proceeding so you follow its exact workflow:\n${lines.join('\n')}\n</available_skills>`
    );
  }

  return sections.join('\n\n');
}
