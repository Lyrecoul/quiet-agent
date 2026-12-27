import { describe, expect, it } from 'vitest';
import {
  buildBwrapArgs,
  buildCommandSpawnSpec,
  buildSandboxPromptGuidance,
  buildSanitizedEnv,
  buildSeatbeltProfile,
  buildWinAppContainerArgs,
  collectSafeWinToolchainDirs,
  getWinSandboxBinaryCandidates,
  isLikelySandboxRestrictionError,
  parseWinSandboxProbeOutput,
} from './sandbox.js';
import type { SandboxCapabilities, SandboxPolicyConfig } from '../protocol/models.js';

describe('OS command sandbox engine', () => {
  it('strips sensitive credential and host-session socket env vars when stripSensitiveEnv is enabled', () => {
    const clean = buildSanitizedEnv(
      {
        PATH: '/usr/bin',
        HOME: '/home/dev',
        OPENAI_API_KEY: 'sk-secret',
        AWS_SECRET_ACCESS_KEY: 'aws-secret',
        GITHUB_TOKEN: 'ghp_123',
        SSH_AUTH_SOCK: '/run/user/1000/ssh-agent.socket',
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
        WAYLAND_DISPLAY: 'wayland-0',
        NODE_ENV: 'test',
      },
      true
    );

    expect(clean.PATH).toBe('/usr/bin');
    expect(clean.HOME).toBe('/home/dev');
    expect(clean.NODE_ENV).toBe('test');
    expect(clean.OPENAI_API_KEY).toBeUndefined();
    expect(clean.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(clean.GITHUB_TOKEN).toBeUndefined();
    expect(clean.SSH_AUTH_SOCK).toBeUndefined();
    expect(clean.DBUS_SESSION_BUS_ADDRESS).toBeUndefined();
    expect(clean.WAYLAND_DISPLAY).toBeUndefined();
  });

  it('builds hardened Linux bwrap args with PID/IPC isolation, /home read isolation, deduplicated toolchains, and /run/user mask', () => {
    const existing = new Set([
      '/home',
      '/run/user',
      '/var/tmp',
      '/home/tester/.bun',
      '/home/tester/.local/share/pnpm',
      '/home/tester/.local/share/pnpm/bin',
      '/home/tester/.ssh',
      '/home/tester/.config/secret',
    ]);

    const argsNoNet = buildBwrapArgs('echo hi', '/home/tester/work/repo', {
      allowNetwork: false,
      supportsNetworkIsolation: true,
      supportsPidIsolation: true,
      homeDir: '/home/tester',
      pathEnv: '/home/tester/.local/share/pnpm/bin:/home/tester/.config/secret:/usr/bin',
      checkPathExists: (p) => existing.has(p),
    });

    // Namespace & capability hardening
    expect(argsNoNet).toContain('--unshare-pid');
    expect(argsNoNet).toContain('--unshare-ipc');
    expect(argsNoNet).toContain('--unshare-uts');
    expect(argsNoNet).toContain('--unshare-net');
    expect(argsNoNet).toContain('--cap-drop');
    expect(argsNoNet).toContain('ALL');

    // Read-side isolation: /home and /run/user masked with tmpfs
    expect(argsNoNet).toContain('--tmpfs');
    expect(argsNoNet).toContain('/home');
    expect(argsNoNet).toContain('/run/user');
    expect(argsNoNet).toContain('--dir');
    expect(argsNoNet).toContain('/home/tester');

    // Safe toolchains mounted ro-bind (and nested child deduplicated!)
    expect(argsNoNet).toContain('/home/tester/.bun');
    expect(argsNoNet).toContain('/home/tester/.local/share/pnpm');
    expect(argsNoNet).not.toContain('/home/tester/.local/share/pnpm/bin');

    // Sensitive dirs in PATH MUST NOT be mounted back
    expect(argsNoNet).not.toContain('/home/tester/.ssh');
    expect(argsNoNet).not.toContain('/home/tester/.config/secret');

    // Workspace bound read-write last
    expect(argsNoNet).toContain('--bind');
    expect(argsNoNet).toContain('/home/tester/work/repo');
    expect(argsNoNet.slice(-3)).toEqual(['/bin/sh', '-c', 'echo hi']);

    const argsWithNet = buildBwrapArgs('pnpm install', '/work/repo', {
      allowNetwork: true,
      supportsNetworkIsolation: true,
      supportsPidIsolation: false,
      homeDir: '/home/tester',
      checkPathExists: () => false,
    });
    expect(argsWithNet).not.toContain('--unshare-net');
    expect(argsWithNet).not.toContain('--unshare-pid');
  });

  it('builds hardened macOS Seatbelt profile with $HOME read isolation and write/network restrictions', () => {
    const profileNoNet = buildSeatbeltProfile('/Users/dev/project', false, '/Users/dev');
    expect(profileNoNet).toContain('(deny file-write*)');
    expect(profileNoNet).toContain('(allow file-write* (subpath "/Users/dev/project"))');
    expect(profileNoNet).toContain('(deny file-read* (subpath "/Users/dev"))');
    expect(profileNoNet).toContain('(allow file-read* (subpath "/Users/dev/project"))');
    expect(profileNoNet).toContain('(deny network*)');

    const profileWithNet = buildSeatbeltProfile('/Users/dev/project', true, '/Users/dev');
    expect(profileWithNet).not.toContain('(deny network*)');
  });

  it('selects sandbox backend or honors bypassSandbox cleanly', () => {
    const bwrapCaps: SandboxCapabilities = {
      platform: 'linux',
      backend: 'bwrap',
      available: true,
      supportsNetworkIsolation: true,
      supportsPidIsolation: true,
      supportsReadIsolation: true,
      binaryPath: '/usr/bin/bwrap',
      detail: 'ready',
    };
    const policy: SandboxPolicyConfig = {
      mode: 'workspace',
      allowNetwork: false,
      allowBypassInApproval: true,
      stripSensitiveEnv: true,
    };

    const sandboxed = buildCommandSpawnSpec({
      command: 'echo ok',
      workspaceRoot: '/work/repo',
      policy,
      capabilities: bwrapCaps,
    });
    expect(sandboxed.sandboxed).toBe(true);
    expect(sandboxed.backend).toBe('bwrap');
    expect(sandboxed.command).toBe('/usr/bin/bwrap');
    expect(sandboxed.shell).toBe(false);

    const bypassed = buildCommandSpawnSpec({
      command: 'pnpm install',
      workspaceRoot: '/work/repo',
      policy,
      bypassSandbox: true,
      capabilities: bwrapCaps,
    });
    expect(bypassed.sandboxed).toBe(false);
    expect(bypassed.backend).toBe('none');
    expect(bypassed.shell).toBe(true);

    expect(isLikelySandboxRestrictionError('touch: cannot touch /etc/x: Read-only file system')).toBe(true);
    expect(isLikelySandboxRestrictionError('curl: (6) Could not resolve host: example.com')).toBe(true);
    expect(isLikelySandboxRestrictionError('SyntaxError: unexpected token')).toBe(false);
  });

  it('orders --bind home before sensitive masks when workspaceRoot equals homeDir and sanitizes seatbelt paths', () => {
    const args = buildBwrapArgs('pwd', '/home/dev', {
      allowNetwork: false,
      supportsNetworkIsolation: true,
      homeDir: '/home/dev',
      checkPathExists: () => true,
    });

    const bindIdx = args.findIndex(
      (v, i) => v === '--bind' && args[i + 1] === '/home/dev' && args[i + 2] === '/home/dev'
    );
    const sshMaskIdx = args.findIndex(
      (v, i) => v === '--tmpfs' && args[i + 1] === '/home/dev/.ssh'
    );
    const netrcMaskIdx = args.findIndex(
      (v, i) => v === '--ro-bind' && args[i + 1] === '/dev/null' && args[i + 2] === '/home/dev/.netrc'
    );

    expect(bindIdx).toBeGreaterThanOrEqual(0);
    expect(sshMaskIdx).toBeGreaterThan(bindIdx);
    expect(netrcMaskIdx).toBeGreaterThan(bindIdx);

    const sanitizedProfile = buildSeatbeltProfile('/work/repo\n(allow default)', false, '/Users/dev\r\0');
    expect(sanitizedProfile).toContain('/work/repo(allow default)');
    expect(sanitizedProfile).not.toContain('\r');
    expect(sanitizedProfile).not.toContain('\0');

    const homeAsWorkspaceProfile = buildSeatbeltProfile('/Users/dev', false, '/Users/dev');
    expect(homeAsWorkspaceProfile).toContain('/Users/dev/.netrc');
    expect(homeAsWorkspaceProfile).toContain('/Users/dev/.git-credentials');
  });

  it('configures UTF-8 codepage and Python UTF-8 env vars on Windows host fallback and detects Windows access errors', () => {
    const winCaps: SandboxCapabilities = {
      platform: 'win32',
      backend: 'none',
      available: false,
      supportsNetworkIsolation: false,
      supportsPidIsolation: false,
      supportsReadIsolation: false,
      detail: 'win32 fallback',
    };
    const spec = buildCommandSpawnSpec({
      command: 'dir',
      workspaceRoot: 'C:\\work\\repo',
      capabilities: winCaps,
      platform: 'win32',
      baseEnv: { Path: 'C:\\Windows\\System32' },
    });

    expect(spec.sandboxed).toBe(false);
    expect(spec.backend).toBe('none');
    expect(spec.shell).toBe(true);
    expect(spec.command).toBe('chcp 65001 >nul 2>&1 & dir');
    expect(spec.env.PYTHONUTF8).toBe('1');
    expect(spec.env.PYTHONIOENCODING).toBe('utf-8');

    expect(isLikelySandboxRestrictionError('Access is denied.')).toBe(true);
    expect(isLikelySandboxRestrictionError('拒绝访问。')).toBe(true);
    expect(isLikelySandboxRestrictionError('EPERM: operation not permitted')).toBe(true);
  });

  it('builds sandbox prompt guidance accurately for active, restricted, and disabled configurations', () => {
    const activeCaps: SandboxCapabilities = {
      platform: 'linux',
      backend: 'bwrap',
      available: true,
      supportsNetworkIsolation: true,
      supportsPidIsolation: true,
      supportsReadIsolation: true,
      binaryPath: '/usr/bin/bwrap',
      detail: 'ready',
    };
    const unavailableCaps: SandboxCapabilities = {
      platform: 'linux',
      backend: 'none',
      available: false,
      supportsNetworkIsolation: false,
      supportsPidIsolation: false,
      supportsReadIsolation: false,
      detail: 'none',
    };

    const allowBypassGuidance = buildSandboxPromptGuidance(
      {
        mode: 'workspace',
        allowNetwork: false,
        allowBypassInApproval: true,
        stripSensitiveEnv: true,
      },
      activeCaps
    );
    expect(allowBypassGuidance).toContain('OS Sandbox Isolation (bwrap)');
    expect(allowBypassGuidance).toContain('outbound network is blocked');
    expect(allowBypassGuidance).toContain('bypassSandbox: true');
    expect(allowBypassGuidance).toContain('bypassReason');

    const disallowBypassGuidance = buildSandboxPromptGuidance(
      {
        mode: 'workspace',
        allowNetwork: true,
        allowBypassInApproval: false,
        stripSensitiveEnv: false,
      },
      activeCaps
    );
    expect(disallowBypassGuidance).toContain('outbound network is allowed');
    expect(disallowBypassGuidance).toContain('disabled by user security settings');
    expect(disallowBypassGuidance).toContain('do NOT set `bypassSandbox: true`');

    expect(
      buildSandboxPromptGuidance(
        {
          mode: 'off',
          allowNetwork: false,
          allowBypassInApproval: true,
          stripSensitiveEnv: true,
        },
        activeCaps
      )
    ).toBeUndefined();

    expect(
      buildSandboxPromptGuidance(
        {
          mode: 'workspace',
          allowNetwork: false,
          allowBypassInApproval: true,
          stripSensitiveEnv: true,
        },
        unavailableCaps
      )
    ).toBeUndefined();
  });

  it('collects safe Windows toolchain directories case-insensitively and excludes sensitive profile paths', () => {
    const existing = new Set([
      'c:\\users\\dev\\appdata\\local\\pnpm',
      'c:\\users\\dev\\appdata\\local\\pnpm\\bin',
      'c:\\users\\dev\\.cargo',
      'c:\\users\\dev\\custom-tools\\bin',
      'c:\\users\\dev\\.ssh',
      'c:\\users\\dev\\appdata\\roaming\\quiet agent',
      'c:\\users\\dev\\appdata\\local\\google\\chrome\\user data',
      'c:\\users\\dev\\work\\repo',
    ]);
    const pathExists = (p: string) => existing.has(p.toLowerCase());

    const dirs = collectSafeWinToolchainDirs(
      'C:\\Users\\Dev',
      'C:\\Users\\Dev\\work\\repo',
      'C:\\Users\\Dev\\AppData\\Local\\pnpm\\bin;C:\\Users\\Dev\\custom-tools\\bin;C:\\Users\\Dev\\.ssh;C:\\Users\\Dev\\AppData\\Roaming\\Quiet Agent;C:\\Users\\Dev\\AppData\\Local\\Google\\Chrome\\User Data;C:\\Users\\Dev\\work\\repo\\node_modules\\.bin',
      pathExists
    );

    const lower = dirs.map((d) => d.toLowerCase());
    expect(lower).toContain('c:\\users\\dev\\appdata\\local\\pnpm');
    expect(lower).toContain('c:\\users\\dev\\.cargo');
    expect(lower).toContain('c:\\users\\dev\\custom-tools\\bin');
    // Nested child deduplicated case-insensitively
    expect(lower).not.toContain('c:\\users\\dev\\appdata\\local\\pnpm\\bin');
    // Sensitive & workspace overlapping dirs excluded
    expect(lower).not.toContain('c:\\users\\dev\\.ssh');
    expect(lower).not.toContain('c:\\users\\dev\\appdata\\roaming\\quiet agent');
    expect(lower).not.toContain('c:\\users\\dev\\appdata\\local\\google\\chrome\\user data');
    expect(lower).not.toContain('c:\\users\\dev\\work\\repo\\node_modules\\.bin');
  });

  it('builds Windows AppContainer CLI args for normal workspaces and home-as-workspace with deny paths', () => {
    const existing = new Set([
      'c:\\users\\dev\\.cargo',
      'c:\\users\\dev\\appdata\\local\\pnpm',
      'c:\\users\\dev\\.ssh',
      'c:\\users\\dev\\.netrc',
      'c:\\users\\dev\\appdata\\roaming\\quiet agent',
    ]);
    const checkPathExists = (p: string) => existing.has(p.toLowerCase());

    const normalArgs = buildWinAppContainerArgs('pnpm test', 'C:\\Users\\Dev\\project', {
      allowNetwork: false,
      homeDir: 'C:\\Users\\Dev',
      pathEnv: 'C:\\Users\\Dev\\AppData\\Local\\pnpm;C:\\Windows\\System32',
      checkPathExists,
    });

    expect(normalArgs[0]).toBe('--workspace');
    expect(normalArgs[1]).toBe('C:\\Users\\Dev\\project');
    expect(normalArgs).not.toContain('--allow-network');
    expect(normalArgs).not.toContain('--preserve-home');
    expect(normalArgs).toContain('--ro-dir');
    expect(normalArgs).toContain('C:\\Users\\Dev\\.cargo');
    expect(normalArgs.slice(-2)).toEqual(['--', 'pnpm test']);

    const netArgs = buildWinAppContainerArgs('npm install', 'C:\\Users\\Dev\\project', {
      allowNetwork: true,
      homeDir: 'C:\\Users\\Dev',
      checkPathExists: () => false,
    });
    expect(netArgs).toContain('--allow-network');

    const homeAsWorkspaceArgs = buildWinAppContainerArgs('dir', 'c:\\users\\dev', {
      allowNetwork: false,
      homeDir: 'C:\\Users\\Dev',
      checkPathExists,
    });
    expect(homeAsWorkspaceArgs).toContain('--preserve-home');
    expect(homeAsWorkspaceArgs).toContain('--deny-path');
    expect(homeAsWorkspaceArgs).toContain('C:\\Users\\Dev\\.ssh');
    expect(homeAsWorkspaceArgs).toContain('C:\\Users\\Dev\\.netrc');
    expect(homeAsWorkspaceArgs).toContain('C:\\Users\\Dev\\AppData\\Roaming\\Quiet Agent');
  });

  it('wraps commands in quiet-sandbox-win.exe with toolchain env preservation and falls back cleanly on bypass', () => {
    const appContainerCaps: SandboxCapabilities = {
      platform: 'win32',
      backend: 'appcontainer',
      available: true,
      supportsNetworkIsolation: true,
      supportsPidIsolation: true,
      supportsReadIsolation: true,
      binaryPath: 'C:\\Program Files\\Quiet Agent\\resources\\sandbox\\quiet-sandbox-win.exe',
      version: 'quiet-sandbox-win 0.1.0',
      detail: 'ready',
    };
    const policy: SandboxPolicyConfig = {
      mode: 'workspace',
      allowNetwork: false,
      allowBypassInApproval: true,
      stripSensitiveEnv: true,
    };

    const existing = new Set([
      'c:\\users\\dev\\.cargo',
      'c:\\users\\dev\\appdata\\local\\pnpm',
    ]);

    const sandboxed = buildCommandSpawnSpec({
      command: 'cargo test',
      workspaceRoot: 'C:\\Users\\Dev\\repo',
      policy,
      capabilities: appContainerCaps,
      platform: 'win32',
      homeDir: 'C:\\Users\\Dev',
      checkPathExists: (p) => existing.has(p.toLowerCase()),
      baseEnv: {
        Path: 'C:\\Windows\\System32',
        OPENAI_API_KEY: 'sk-secret',
      },
    });

    expect(sandboxed.sandboxed).toBe(true);
    expect(sandboxed.backend).toBe('appcontainer');
    expect(sandboxed.shell).toBe(false);
    expect(sandboxed.command).toBe(appContainerCaps.binaryPath);
    expect(sandboxed.args).toContain('--workspace');
    expect(sandboxed.args).toContain('C:\\Users\\Dev\\repo');
    expect(sandboxed.args.slice(-2)).toEqual(['--', 'cargo test']);
    expect(sandboxed.env.OPENAI_API_KEY).toBeUndefined();
    expect(sandboxed.env.PYTHONUTF8).toBe('1');
    expect(sandboxed.env.PYTHONIOENCODING).toBe('utf-8');
    expect(sandboxed.env.GIT_CEILING_DIRECTORIES).toBe('C:\\Users\\Dev');
    expect(sandboxed.env.CARGO_HOME).toBe('C:\\Users\\Dev\\.cargo');
    expect(sandboxed.env.PNPM_HOME).toBe('C:\\Users\\Dev\\AppData\\Local\\pnpm');

    const bypassed = buildCommandSpawnSpec({
      command: 'cargo fetch',
      workspaceRoot: 'C:\\Users\\Dev\\repo',
      policy,
      bypassSandbox: true,
      capabilities: appContainerCaps,
      platform: 'win32',
      baseEnv: { Path: 'C:\\Windows\\System32', OPENAI_API_KEY: 'sk-keep' },
    });

    expect(bypassed.sandboxed).toBe(false);
    expect(bypassed.backend).toBe('none');
    expect(bypassed.shell).toBe(true);
    expect(bypassed.command).toBe('chcp 65001 >nul 2>&1 & cargo fetch');
    expect(bypassed.env.OPENAI_API_KEY).toBe('sk-keep');
  });

  it('parses Windows sandbox probe output, resolves binary candidates, detects Winsock errors, and builds AppContainer prompt guidance', () => {
    expect(
      parseWinSandboxProbeOutput(
        'ok\nbackend=appcontainer\nnetwork_isolation=1\njob_isolation=1\nread_isolation=1\nnamed_cap=1\n'
      )
    ).toEqual({
      ok: true,
      networkIsolation: true,
      jobIsolation: true,
      readIsolation: true,
      namedCap: true,
    });

    const candidates = getWinSandboxBinaryCandidates({
      env: { QUIET_AGENT_WIN_SANDBOX_BIN: 'D:\\custom\\quiet-sandbox-win.exe' },
      resourcesPath: 'C:\\Program Files\\Quiet Agent\\resources',
      arch: 'arm64',
      moduleDir: 'C:\\repo\\quiet-agent\\apps\\desktop\\out\\main',
      cwd: 'C:\\repo\\quiet-agent',
    });
    expect(candidates[0]).toBe('D:\\custom\\quiet-sandbox-win.exe');
    expect(candidates[1]).toBe('C:\\Program Files\\Quiet Agent\\resources\\sandbox\\quiet-sandbox-win.exe');
    expect(candidates).toContain(
      'C:\\repo\\quiet-agent\\packages\\core\\native\\win-sandbox\\bin\\win32-arm64\\quiet-sandbox-win.exe'
    );
    expect(candidates).toContain(
      'C:\\repo\\quiet-agent\\packages\\core\\native\\win-sandbox\\bin\\win32-x64\\quiet-sandbox-win.exe'
    );
    expect(candidates).not.toContain('quiet-sandbox-win.exe');

    const bwrapParentHome = buildBwrapArgs('echo hi', '/home', {
      allowNetwork: false,
      supportsNetworkIsolation: true,
      supportsPidIsolation: true,
      homeDir: '/home/tester',
      checkPathExists: (p) =>
        p === '/home' || p === '/root' || p === '/home/tester/.ssh' || p === '/home/tester/.npmrc',
    });
    expect(bwrapParentHome).toContain('/root');
    const bindIdx = bwrapParentHome.indexOf('--bind');
    const sshIdx = bwrapParentHome.indexOf('/home/tester/.ssh');
    expect(bindIdx).toBeGreaterThan(-1);
    expect(sshIdx).toBeGreaterThan(bindIdx);

    const seatbeltParentHome = buildSeatbeltProfile('/Users', false, '/Users/dev');
    const allowIdx = seatbeltParentHome.indexOf('(allow file-read* (subpath "/Users"))');
    const denySshIdx = seatbeltParentHome.indexOf('(deny file-read* (subpath "/Users/dev/.ssh"))');
    expect(allowIdx).toBeGreaterThan(-1);
    expect(denySshIdx).toBeGreaterThan(allowIdx);

    expect(isLikelySandboxRestrictionError('WSAEACCES: socket forbidden by its access permissions')).toBe(true);
    expect(isLikelySandboxRestrictionError('以一种访问权限不允许的方式做了一个访问套接字的尝试')).toBe(true);
    expect(isLikelySandboxRestrictionError('UnauthorizedAccessException: 拒绝了对路径的访问')).toBe(true);

    const appContainerGuidance = buildSandboxPromptGuidance(
      {
        mode: 'workspace',
        allowNetwork: false,
        allowBypassInApproval: true,
        stripSensitiveEnv: true,
      },
      {
        platform: 'win32',
        backend: 'appcontainer',
        available: true,
        supportsNetworkIsolation: true,
        supportsPidIsolation: true,
        supportsReadIsolation: true,
        binaryPath: 'C:\\sandbox\\quiet-sandbox-win.exe',
        detail: 'ready',
      }
    );
    expect(appContainerGuidance).toContain('OS Sandbox Isolation (appcontainer)');
    expect(appContainerGuidance).toContain('Windows AppContainer + Job Object sandbox');
    expect(appContainerGuidance).toContain('ephemeral sandbox temp directory');
    expect(appContainerGuidance).toContain('outbound network is blocked');
    expect(appContainerGuidance).toContain('bypassSandbox: true');
  });
});
