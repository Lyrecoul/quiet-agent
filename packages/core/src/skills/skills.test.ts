import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildSkillsPromptSection,
  extractLeadingSkillInvocations,
  parseGitHubSkillUrl,
  parseSkillMarkdown,
  serializeSkillMarkdown,
} from './parser.js';
import { LocalSkillsManager, type SkillFetchImpl } from './manager.js';
import { LocalWorkspaceToolExecutor } from '../tools/executor.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Skills parser & prompt composer', () => {
  it('parses YAML frontmatter, tags, and markdown body cleanly', () => {
    const raw = `---
name: "Release Guard"
description: "Pre-release verification checklist"
version: "1.2.0"
tags: [release, qa, "ci"]
---

# Steps
1. Run tests
2. Verify changelog
`;
    const parsed = parseSkillMarkdown(raw, 'release-guard');
    expect(parsed.name).toBe('Release Guard');
    expect(parsed.description).toBe('Pre-release verification checklist');
    expect(parsed.version).toBe('1.2.0');
    expect(parsed.tags).toEqual(['release', 'qa', 'ci']);
    expect(parsed.instructions).toContain('Run tests');
  });

  it('round-trips serialized SKILL.md cleanly', () => {
    const raw = serializeSkillMarkdown(
      {
        name: 'SQL Tuning',
        description: 'Optimize slow SQL queries',
        version: '1.0.0',
        tags: ['sql', 'perf'],
      },
      'Inspect EXPLAIN ANALYZE first.'
    );
    const parsed = parseSkillMarkdown(raw, 'sql-tuning');
    expect(parsed.name).toBe('SQL Tuning');
    expect(parsed.description).toBe('Optimize slow SQL queries');
    expect(parsed.tags).toEqual(['sql', 'perf']);
    expect(parsed.instructions).toBe('Inspect EXPLAIN ANALYZE first.');
  });

  it('extracts leading /skill invocations without matching built-in commands', () => {
    const res1 = extractLeadingSkillInvocations('/code-review 请审查这部分逻辑', [
      'code-review',
      'tech-spec',
    ]);
    expect(res1.slugs).toEqual(['code-review']);
    expect(res1.strippedPrompt).toBe('请审查这部分逻辑');

    const res2 = extractLeadingSkillInvocations('/plan 先给一个计划', ['code-review']);
    expect(res2.slugs).toEqual([]);
    expect(res2.strippedPrompt).toBe('/plan 先给一个计划');
  });

  it('parses GitHub tree, blob, and repository URLs', () => {
    expect(
      parseGitHubSkillUrl('https://github.com/acme/agent-skills/tree/main/skills/code-review')
    ).toEqual({
      owner: 'acme',
      repo: 'agent-skills',
      branch: 'main',
      subpath: 'skills/code-review',
      isBlob: false,
    });
    expect(
      parseGitHubSkillUrl('https://github.com/acme/agent-skills/blob/dev/SKILL.md')
    ).toEqual({
      owner: 'acme',
      repo: 'agent-skills',
      branch: 'dev',
      subpath: 'SKILL.md',
      isBlob: true,
    });
  });
});

describe('LocalSkillsManager lifecycle (install, update, workspace discovery, use_skill)', () => {
  it('installs from template, manual creation, local directory, and updates when local source changes', async () => {
    const dataRoot = makeTempDir('qa-skills-data-');
    const sourceDir = makeTempDir('qa-skills-src-');
    const localSkillDir = join(sourceDir, 'api-audit');
    mkdirSync(join(localSkillDir, 'references'), { recursive: true });
    writeFileSync(
      join(localSkillDir, 'SKILL.md'),
      `---\nname: "API Audit"\ndescription: "Check REST API contracts"\nversion: "1.0.0"\n---\n\nCheck status codes.`,
      'utf-8'
    );
    writeFileSync(join(localSkillDir, 'references', 'checklist.md'), 'Always validate 4xx/5xx.', 'utf-8');

    const mgr = new LocalSkillsManager({
      managedDir: join(dataRoot, 'skills'),
      statePath: join(dataRoot, 'skills-state.json'),
    });

    // 1. Built-in template install
    const tplRes = await mgr.installSkill({ kind: 'template', templateId: 'builtin:code-review' });
    expect(tplRes.ok).toBe(true);
    expect(tplRes.skill?.slug).toBe('code-review');

    // 2. Local directory import with companion files
    const localRes = await mgr.installSkill({ kind: 'local', localPath: localSkillDir });
    expect(localRes.ok).toBe(true);
    expect(localRes.skill?.slug).toBe('api-audit');
    expect(localRes.skill?.companionFiles).toEqual(['references/checklist.md']);

    // 3. Up-to-date check
    const noChange = await mgr.updateSkill(localRes.skill!.id);
    expect(noChange.status).toBe('up_to_date');

    // 4. Modify local source and update
    writeFileSync(
      join(localSkillDir, 'SKILL.md'),
      `---\nname: "API Audit"\ndescription: "Check REST API contracts"\nversion: "1.1.0"\n---\n\nCheck status codes and pagination.`,
      'utf-8'
    );
    const updated = await mgr.updateSkill(localRes.skill!.id);
    expect(updated.status).toBe('updated');
    expect(updated.skill?.version).toBe('1.1.0');
    expect(updated.skill?.instructions).toContain('pagination');

    // 5. Execute use_skill tool via LocalWorkspaceToolExecutor (works without workspaceRoot)
    const executor = new LocalWorkspaceToolExecutor();
    const readMain = await executor.execute(
      'use_skill',
      { slug: 'api-audit' },
      {
        conversationId: 'conv_1',
        signal: new AbortController().signal,
        skills: { manager: mgr },
      }
    );
    expect(readMain.isError).toBe(false);
    expect(readMain.outputText).toContain('pagination');

    const readCompanion = await executor.execute(
      'use_skill',
      { slug: 'api-audit', file: 'references/checklist.md' },
      {
        conversationId: 'conv_1',
        signal: new AbortController().signal,
        skills: { manager: mgr },
      }
    );
    expect(readCompanion.isError).toBe(false);
    expect(readCompanion.outputText).toContain('4xx/5xx');

    // 6. Reject directory traversal on companion files
    const escapeAttempt = await executor.execute(
      'use_skill',
      { slug: 'api-audit', file: '../skills-state.json' },
      {
        conversationId: 'conv_1',
        signal: new AbortController().signal,
        skills: { manager: mgr },
      }
    );
    expect(escapeAttempt.isError).toBe(true);
    expect(escapeAttempt.outputText).toContain('路径越界');

    // 7. Prompt section distinguishes always/invoked vs on-demand
    mgr.setSkillConfig(tplRes.skill!.id, { activationMode: 'always' });
    const promptSection = buildSkillsPromptSection({
      skills: mgr.listSkills(),
      explicitlyInvokedSlugs: [],
    });
    expect(promptSection).toContain('<active_skills>');
    expect(promptSection).toContain('代码审查专家');
    expect(promptSection).toContain('<available_skills>');
    expect(promptSection).toContain('api-audit');
  });

  it('installs and updates remote URL skills via fetch and discovers workspace skills', async () => {
    const dataRoot = makeTempDir('qa-skills-remote-');
    const workspaceRoot = makeTempDir('qa-skills-ws-');
    mkdirSync(join(workspaceRoot, '.agents', 'skills', 'repo-conventions'), { recursive: true });
    writeFileSync(
      join(workspaceRoot, '.agents', 'skills', 'repo-conventions', 'SKILL.md'),
      `---\nname: "Repo Conventions"\ndescription: "Workspace local rules"\n---\n\nAlways run pnpm typecheck.`,
      'utf-8'
    );

    let remoteVersion = '1.0.0';
    const mockFetch: SkillFetchImpl = async () =>
      new Response(
        `---\nname: "Remote Skill"\ndescription: "Fetched from URL"\nversion: "${remoteVersion}"\n---\n\nRemote body ${remoteVersion}`,
        { status: 200 }
      );

    const mgr = new LocalSkillsManager({
      managedDir: join(dataRoot, 'skills'),
      statePath: join(dataRoot, 'skills-state.json'),
      fetchImpl: mockFetch,
    });

    const installRes = await mgr.installSkill({
      kind: 'url',
      url: 'https://example.com/skills/remote-helper/SKILL.md',
    });
    expect(installRes.ok).toBe(true);
    expect(installRes.skill?.slug).toBe('remote-helper');

    remoteVersion = '2.0.0';
    const allRes = await mgr.updateAllSkills();
    expect(allRes.checkedCount).toBe(1);
    expect(allRes.updatedCount).toBe(1);

    const listed = mgr.listSkills(workspaceRoot);
    expect(listed.some((s) => s.slug === 'remote-helper' && s.version === '2.0.0')).toBe(true);
    expect(listed.some((s) => s.slug === 'repo-conventions' && s.scope === 'workspace' && s.readOnly)).toBe(true);

    const removed = mgr.removeSkill(installRes.skill!.id);
    expect(removed.ok).toBe(true);
  });

  it('round-trips YAML special characters and rejects dangling symlinks escaping skill directory', async () => {
    const serialized = serializeSkillMarkdown(
      {
        name: 'Quote "Guard" \\ Backslash',
        description: 'Checks "alpha, beta", \\n escapes, and colons: ok',
        version: '1.0.0',
        tags: ['lint,fast', 'quote"tag', 'path\\sep'],
      },
      'Checklist body'
    );
    const parsed = parseSkillMarkdown(serialized, 'quote-guard');
    expect(parsed.name).toBe('Quote "Guard" \\ Backslash');
    expect(parsed.description).toBe('Checks "alpha, beta", \\n escapes, and colons: ok');
    expect(parsed.tags).toEqual(['lint,fast', 'quote"tag', 'path\\sep']);

    const dataRoot = makeTempDir('quiet-skill-sym-data-');
    const wsRoot = makeTempDir('quiet-skill-sym-ws-');
    const skillDir = join(wsRoot, '.quiet-agent', 'skills', 'sym-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: "Sym Skill"\ndescription: "Symlink test"\n---\nBody',
      'utf-8'
    );
    let symlinkCreated = false;
    try {
      symlinkSync(join(wsRoot, '../../nonexistent-secret.txt'), join(skillDir, 'escape-ref.md'));
      symlinkCreated = true;
    } catch (err) {
      if (process.platform !== 'win32' || (err as NodeJS.ErrnoException)?.code !== 'EPERM') {
        throw err;
      }
    }

    const mgr = new LocalSkillsManager({
      managedDir: join(dataRoot, 'skills'),
      statePath: join(dataRoot, 'skills-state.json'),
    });
    if (symlinkCreated) {
      const res = mgr.readSkillForTool({
        slug: 'sym-skill',
        file: 'escape-ref.md',
        workspaceRoot: wsRoot,
      });
      expect(res.isError).toBe(true);
      expect(res.outputText).toMatch(/越界|符号链接/);
    }

    const winDriveRes1 = mgr.readSkillForTool({
      slug: 'sym-skill',
      file: 'C:/Windows/win.ini',
      workspaceRoot: wsRoot,
    });
    expect(winDriveRes1.isError).toBe(true);

    const winDriveRes2 = mgr.readSkillForTool({
      slug: 'sym-skill',
      file: 'C:\\Windows\\win.ini',
      workspaceRoot: wsRoot,
    });
    expect(winDriveRes2.isError).toBe(true);
  });
});
