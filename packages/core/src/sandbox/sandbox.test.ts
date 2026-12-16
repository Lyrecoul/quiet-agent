import { describe, expect, it } from 'vitest';
import {
  buildBwrapArgs,
  buildCommandSpawnSpec,
  buildSandboxPromptGuidance,
  buildSanitizedEnv,
  buildSeatbeltProfile,
  isLikelySandboxRestrictionError,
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
});
