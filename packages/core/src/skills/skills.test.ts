import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_SKILLS_SETTINGS, normalizeSkillsSettings, type SkillsSettings } from './types.js';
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
      homeDir: makeTempDir('qa-skills-home-'),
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
      homeDir: makeTempDir('qa-skills-home-'),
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
      homeDir: makeTempDir('qa-skills-home-'),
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

  it('normalizes SkillsSettings with safe defaults and deduplicated custom directories', () => {
    expect(normalizeSkillsSettings(undefined)).toEqual(DEFAULT_SKILLS_SETTINGS);
    expect(
      normalizeSkillsSettings({
        discoverUserGlobalDirs: false,
        customScanDirs: [
          { path: '  ~/my-skills  ', enabled: true },
          { path: '', enabled: true },
          { path: '~/my-skills', enabled: false },
          { path: '/opt/shared-skills', enabled: false },
        ],
      })
    ).toEqual({
      discoverUserGlobalDirs: false,
      discoverThirdPartyAgentDirs: true,
      customScanDirs: [
        { path: '~/my-skills', enabled: true },
        { path: '/opt/shared-skills', enabled: false },
      ],
    });
  });

  it('auto-discovers ~/.agents/skills, ~/.claude/skills, ~/.codex/skills, workspace .claude/skills, and customScanDirs', async () => {
    const dataRoot = makeTempDir('qa-skills-global-data-');
    const homeRoot = makeTempDir('qa-skills-global-home-');
    const wsRoot = makeTempDir('qa-skills-global-ws-');
    const customSingleRoot = makeTempDir('qa-skills-custom-single-');

    mkdirSync(join(homeRoot, '.agents', 'skills', 'grilling'), { recursive: true });
    writeFileSync(
      join(homeRoot, '.agents', 'skills', 'grilling', 'SKILL.md'),
      '---\nname: "grilling"\ndescription: "Grill the user relentlessly"\n---\n\nAsk questions in rounds.',
      'utf-8'
    );
    mkdirSync(join(homeRoot, '.agents', 'skills', 'grill-me'), { recursive: true });
    writeFileSync(
      join(homeRoot, '.agents', 'skills', 'grill-me', 'SKILL.md'),
      '---\nname: "grill-me"\ndescription: "Trigger grilling"\n---\n\nCall the Skill tool with "grilling".',
      'utf-8'
    );
    mkdirSync(join(homeRoot, '.claude', 'skills', 'claude-helper'), { recursive: true });
    writeFileSync(
      join(homeRoot, '.claude', 'skills', 'claude-helper', 'SKILL.md'),
      '---\nname: "Claude Helper"\ndescription: "From .claude"\n---\n\nClaude instructions.',
      'utf-8'
    );
    mkdirSync(join(homeRoot, '.codex', 'skills', 'codex-helper'), { recursive: true });
    writeFileSync(
      join(homeRoot, '.codex', 'skills', 'codex-helper', 'SKILL.md'),
      '---\nname: "Codex Helper"\ndescription: "From .codex"\n---\n\nCodex instructions.',
      'utf-8'
    );
    mkdirSync(join(wsRoot, '.claude', 'skills', 'ws-claude-rule'), { recursive: true });
    writeFileSync(
      join(wsRoot, '.claude', 'skills', 'ws-claude-rule', 'SKILL.md'),
      '---\nname: "WS Claude Rule"\ndescription: "Workspace claude rule"\n---\n\nFollow workspace rules.',
      'utf-8'
    );
    mkdirSync(join(homeRoot, 'extra-skills', 'home-tilde-skill'), { recursive: true });
    writeFileSync(
      join(homeRoot, 'extra-skills', 'home-tilde-skill', 'SKILL.md'),
      '---\nname: "Tilde Skill"\ndescription: "Expanded from ~"\n---\n\nTilde body.',
      'utf-8'
    );
    writeFileSync(
      join(customSingleRoot, 'SKILL.md'),
      '---\nname: "Single Custom Skill"\ndescription: "Direct skill dir"\n---\n\nSingle custom body.',
      'utf-8'
    );

    let discoverySettings: SkillsSettings = {
      discoverUserGlobalDirs: true,
      discoverThirdPartyAgentDirs: true,
      customScanDirs: [
        { path: '~/extra-skills', enabled: true },
        { path: customSingleRoot, enabled: true },
      ],
    };

    const mgr = new LocalSkillsManager({
      managedDir: join(dataRoot, 'skills'),
      statePath: join(dataRoot, 'skills-state.json'),
      homeDir: homeRoot,
      getDiscoverySettings: () => discoverySettings,
    });

    const initial = mgr.listSkills(wsRoot);
    expect(initial.map((s) => s.slug)).toEqual(
      expect.arrayContaining([
        'grilling',
        'grill-me',
        'claude-helper',
        'codex-helper',
        'ws-claude-rule',
        'home-tilde-skill',
      ])
    );
    const grillingRec = initial.find((s) => s.slug === 'grilling');
    expect(grillingRec?.scope).toBe('user');
    expect(grillingRec?.sourceType).toBe('user');
    expect(grillingRec?.sourceLabel).toBe('~/.agents/skills');
    expect(grillingRec?.readOnly).toBe(true);

    // Cross-skill invocation: grill-me -> use_skill("/grilling")
    const crossRead = mgr.readSkillForTool({ slug: '/grilling', workspaceRoot: wsRoot });
    expect(crossRead.isError).toBe(false);
    expect(crossRead.outputText).toContain('Ask questions in rounds.');

    // User-scope skills support config persistence, while markdown edit/remove/update stay read-only
    const configured = mgr.setSkillConfig(grillingRec!.id, { enabled: false, activationMode: 'always' }, wsRoot);
    expect(configured?.enabled).toBe(false);
    expect(configured?.activationMode).toBe('always');

    const disabledRead = mgr.readSkillForTool({ slug: 'grilling', workspaceRoot: wsRoot });
    expect(disabledRead.isError).toBe(true);
    expect(disabledRead.outputText).toContain('禁用');

    expect(mgr.saveSkillMarkdown(grillingRec!.id, '# edited').ok).toBe(false);
    expect(mgr.removeSkill(grillingRec!.id).ok).toBe(false);
    expect((await mgr.updateSkill(grillingRec!.id)).status).toBe('skipped');

    // Toggle third-party dirs off
    discoverySettings = {
      ...discoverySettings,
      discoverThirdPartyAgentDirs: false,
    };
    const withoutThirdParty = mgr.listSkills(wsRoot);
    expect(withoutThirdParty.some((s) => s.slug === 'grilling')).toBe(true);
    expect(withoutThirdParty.some((s) => s.slug === 'claude-helper')).toBe(false);
    expect(withoutThirdParty.some((s) => s.slug === 'codex-helper')).toBe(false);
    expect(withoutThirdParty.some((s) => s.slug === 'ws-claude-rule')).toBe(true);

    // Toggle global user dirs off
    discoverySettings = {
      ...discoverySettings,
      discoverUserGlobalDirs: false,
    };
    const withoutGlobal = mgr.listSkills(wsRoot);
    expect(withoutGlobal.some((s) => s.slug === 'grilling')).toBe(false);
    expect(withoutGlobal.some((s) => s.slug === 'home-tilde-skill')).toBe(true);

    // Scan root diagnostics
    const roots = mgr.listScanRoots(wsRoot);
    const agentsRoot = roots.find((r) => r.kind === 'user_agents');
    expect(agentsRoot?.enabled).toBe(false);
    expect(agentsRoot?.exists).toBe(true);
    expect(agentsRoot?.skillCount).toBe(2);
  });

  it('follows symlinked skill directories while rejecting escaping symlinks inside a skill', () => {
    const dataRoot = makeTempDir('qa-skills-symroot-data-');
    const homeRoot = makeTempDir('qa-skills-symroot-home-');
    const storeRoot = makeTempDir('qa-skills-symroot-store-');

    const agentsDir = join(homeRoot, '.agents', 'skills');
    const claudeDir = join(homeRoot, '.claude', 'skills');
    mkdirSync(agentsDir, { recursive: true });
    mkdirSync(claudeDir, { recursive: true });

    const realSkillDir = join(storeRoot, 'shared-skill');
    mkdirSync(join(realSkillDir, 'references'), { recursive: true });
    writeFileSync(
      join(realSkillDir, 'SKILL.md'),
      '---\nname: "Shared Skill"\ndescription: "Via symlink"\n---\n\nSymlinked skill body.',
      'utf-8'
    );
    writeFileSync(join(realSkillDir, 'references', 'guide.md'), 'Guide content', 'utf-8');

    let symlinkSupported = false;
    try {
      symlinkSync(realSkillDir, join(agentsDir, 'shared-skill'), 'dir');
      // Same real directory linked into ~/.claude/skills should not duplicate
      symlinkSync(realSkillDir, join(claudeDir, 'shared-skill'), 'dir');
      // Broken symlink directory should be safely ignored
      symlinkSync(join(storeRoot, 'does-not-exist'), join(agentsDir, 'broken-skill'), 'dir');
      // Escaping symlink inside the real skill directory should remain blocked
      symlinkSync(join(storeRoot, 'outside.txt'), join(realSkillDir, 'escape.md'));
      writeFileSync(join(storeRoot, 'outside.txt'), 'SECRET', 'utf-8');
      symlinkSupported = true;
    } catch (err) {
      if (process.platform !== 'win32' || (err as NodeJS.ErrnoException)?.code !== 'EPERM') {
        throw err;
      }
    }

    if (!symlinkSupported) return;

    const mgr = new LocalSkillsManager({
      managedDir: join(dataRoot, 'skills'),
      statePath: join(dataRoot, 'skills-state.json'),
      homeDir: homeRoot,
    });

    const listed = mgr.listSkills();
    const matches = listed.filter((s) => s.slug === 'shared-skill');
    expect(matches).toHaveLength(1);
    expect(matches[0]?.companionFiles).toEqual(['references/guide.md']);

    const readBody = mgr.readSkillForTool({ slug: 'shared-skill' });
    expect(readBody.isError).toBe(false);
    expect(readBody.outputText).toContain('Symlinked skill body.');

    const readGuide = mgr.readSkillForTool({ slug: 'shared-skill', file: 'references/guide.md' });
    expect(readGuide.isError).toBe(false);
    expect(readGuide.outputText).toBe('Guide content');

    const escapeAttempt = mgr.readSkillForTool({ slug: 'shared-skill', file: 'escape.md' });
    expect(escapeAttempt.isError).toBe(true);
    expect(escapeAttempt.outputText).toMatch(/越界|符号链接/);
  });

  it('enforces scope priority workspace > managed > user without duplicate slugs', async () => {
    const dataRoot = makeTempDir('qa-skills-prio-data-');
    const homeRoot = makeTempDir('qa-skills-prio-home-');
    const wsRoot = makeTempDir('qa-skills-prio-ws-');

    mkdirSync(join(homeRoot, '.agents', 'skills', 'code-style'), { recursive: true });
    writeFileSync(
      join(homeRoot, '.agents', 'skills', 'code-style', 'SKILL.md'),
      '---\nname: "User Style"\ndescription: "From user"\n---\n\nUser body',
      'utf-8'
    );
    mkdirSync(join(wsRoot, '.agents', 'skills', 'code-style'), { recursive: true });
    writeFileSync(
      join(wsRoot, '.agents', 'skills', 'code-style', 'SKILL.md'),
      '---\nname: "Workspace Style"\ndescription: "From workspace"\n---\n\nWorkspace body',
      'utf-8'
    );

    const mgr = new LocalSkillsManager({
      managedDir: join(dataRoot, 'skills'),
      statePath: join(dataRoot, 'skills-state.json'),
      homeDir: homeRoot,
    });

    const manualRes = await mgr.installSkill({
      kind: 'manual',
      slug: 'code-style',
      name: 'Managed Style',
      description: 'From managed',
      instructions: 'Managed body',
    });
    expect(manualRes.ok).toBe(true);

    // Without workspaceRoot: managed shadows user
    const globalList = mgr.listSkills();
    expect(globalList.filter((s) => s.slug === 'code-style')).toHaveLength(1);
    expect(globalList.find((s) => s.slug === 'code-style')?.scope).toBe('managed');

    // With workspaceRoot: workspace shadows both managed and user
    const wsList = mgr.listSkills(wsRoot);
    expect(wsList.filter((s) => s.slug === 'code-style')).toHaveLength(1);
    expect(wsList.find((s) => s.slug === 'code-style')?.scope).toBe('workspace');

    // Removing managed without workspace falls back to user
    expect(mgr.removeSkill(manualRes.skill!.id).ok).toBe(true);
    const fallbackList = mgr.listSkills();
    expect(fallbackList.find((s) => s.slug === 'code-style')?.scope).toBe('user');
  });

  it('batch-imports multiple skill subdirectories from a parent folder', async () => {
    const dataRoot = makeTempDir('qa-skills-batch-data-');
    const packDir = makeTempDir('qa-skills-batch-src-');

    mkdirSync(join(packDir, 'alpha-skill'), { recursive: true });
    writeFileSync(
      join(packDir, 'alpha-skill', 'SKILL.md'),
      '---\nname: "Alpha"\ndescription: "First"\n---\n\nAlpha body',
      'utf-8'
    );
    mkdirSync(join(packDir, 'beta-skill'), { recursive: true });
    writeFileSync(
      join(packDir, 'beta-skill', 'SKILL.md'),
      '---\nname: "Beta"\ndescription: "Second"\n---\n\nBeta body',
      'utf-8'
    );

    const mgr = new LocalSkillsManager({
      managedDir: join(dataRoot, 'skills'),
      statePath: join(dataRoot, 'skills-state.json'),
      homeDir: makeTempDir('qa-skills-home-'),
    });

    const res = await mgr.installSkill({ kind: 'local', localPath: packDir });
    expect(res.ok).toBe(true);
    expect(res.installedCount).toBe(2);
    expect(res.skills?.map((s) => s.slug).sort()).toEqual(['alpha-skill', 'beta-skill']);
    expect(mgr.listSkills().map((s) => s.slug).sort()).toEqual(['alpha-skill', 'beta-skill']);
  });
});
