import { execFile, spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import type { SandboxBackend, SandboxCapabilities, SandboxPolicyConfig } from '../protocol/models.js';

const execFileAsync = promisify(execFile);

const SENSITIVE_ENV_KEY_RE =
  /(API_KEY|ACCESS_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|CREDENTIAL|AUTH_HEADER|BEARER|SSH_AUTH_SOCK|SSH_AGENT_PID|GPG_AGENT_INFO|DBUS_SESSION_BUS_ADDRESS|XAUTHORITY|WAYLAND_DISPLAY|DISPLAY)/i;

const SENSITIVE_HOME_DIRS = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.config',
  '.mozilla',
  '.pki',
  '.password-store',
];

const SENSITIVE_HOME_FILES = [
  '.bash_history',
  '.zsh_history',
  '.fish_history',
  '.python_history',
  '.node_repl_history',
  '.netrc',
  '.git-credentials',
  '.npmrc',
  '.pypirc',
];

/**
 * Developer toolchain directories inside `$HOME` that are safe to mount read-only
 * when `$HOME` itself is replaced by an ephemeral tmpfs for read-side isolation.
 */
const SAFE_HOME_TOOLCHAIN_DIRS = [
  '.local/bin',
  '.local/share/pnpm',
  '.local/share/fnm',
  '.local/share/mise',
  '.local/share/uv',
  '.nvm',
  '.fnm',
  '.volta',
  '.asdf',
  '.mise',
  '.bun',
  '.cargo',
  '.rustup',
  '.pyenv',
  '.rbenv',
  '.sdkman',
  '.npm-global',
  '.pnpm-store',
  'go/bin',
];

export interface SandboxSpawnSpec {
  command: string;
  args: string[];
  cwd: string;
  shell: boolean;
  env: NodeJS.ProcessEnv;
  sandboxed: boolean;
  backend: SandboxBackend;
}

let cachedCapabilities: SandboxCapabilities | null = null;
let inFlightCapabilitiesPromise: Promise<SandboxCapabilities> | null = null;

function isSameOrChildPath(candidate: string, parent: string): boolean {
  return candidate === parent || candidate.startsWith(`${parent}/`);
}

/**
 * Strips credential-like and host-session socket environment variables when running
 * sandboxed shell commands, preventing secret leakage or host IPC/D-Bus access.
 */
export function buildSanitizedEnv(
  baseEnv: NodeJS.ProcessEnv,
  stripSensitiveEnv: boolean
): NodeJS.ProcessEnv {
  if (!stripSensitiveEnv) return { ...baseEnv };
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, val] of Object.entries(baseEnv)) {
    if (val === undefined) continue;
    if (SENSITIVE_ENV_KEY_RE.test(key)) continue;
    clean[key] = val;
  }
  return clean;
}

function collectSafeToolchainMounts(
  canonicalHome: string,
  canonicalWorkspace: string,
  pathEnv: string | undefined,
  pathExists: (p: string) => boolean
): string[] {
  const mountSet = new Set<string>();

  for (const rel of SAFE_HOME_TOOLCHAIN_DIRS) {
    const abs = posix.resolve(canonicalHome, rel);
    if (
      !isSameOrChildPath(canonicalWorkspace, abs) &&
      !isSameOrChildPath(abs, canonicalWorkspace) &&
      pathExists(abs)
    ) {
      mountSet.add(abs);
    }
  }

  // Preserve custom user PATH entries inside $HOME (excluding $HOME itself or sensitive dirs)
  if (pathEnv) {
    for (const rawEntry of pathEnv.split(':')) {
      const entry = rawEntry.trim();
      if (!entry || !entry.startsWith(`${canonicalHome}/`)) continue;
      const normalized = posix.resolve(entry);
      if (normalized === canonicalHome) continue;
      const isSensitive = SENSITIVE_HOME_DIRS.some((s) =>
        isSameOrChildPath(normalized, posix.resolve(canonicalHome, s))
      );
      if (isSensitive) continue;
      if (
        !isSameOrChildPath(canonicalWorkspace, normalized) &&
        !isSameOrChildPath(normalized, canonicalWorkspace) &&
        pathExists(normalized)
      ) {
        mountSet.add(normalized);
      }
    }
  }

  // Deduplicate nested paths (e.g., if `.local/share/pnpm` is mounted, skip `.local/share/pnpm/bin`)
  const sorted = Array.from(mountSet).sort((a, b) => a.length - b.length || a.localeCompare(b));
  const deduped: string[] = [];
  for (const dir of sorted) {
    if (!deduped.some((parent) => isSameOrChildPath(dir, parent))) {
      deduped.push(dir);
    }
  }
  return deduped;
}

/**
 * Builds hardened Linux Bubblewrap (`bwrap`) argv:
 * - Host root mounted read-only (`--ro-bind / /`) for distro compatibility
 * - **PID & IPC isolation**: `--unshare-pid`, `--unshare-ipc`, `--unshare-uts`, `--cap-drop ALL`
 *   so `ps` / `/proc` ONLY sees processes inside this sandbox
 * - **Read-side isolation**: replaces `/home` (or `$HOME`), `/root`, `/tmp`, `/var/tmp`, and `/run/user`
 *   with fresh ephemeral tmpfs so `~/.bash_history`, `~/.ssh`, `~/.config/*`, `~/Documents`, and host
 *   D-Bus / Wayland / ssh-agent sockets are completely invisible
 * - Selectively mounts known read-only developer toolchain dirs (`nvm`, `pnpm`, `bun`, `cargo`, etc.)
 *   so build/test commands keep working smoothly
 * - Mounts ONLY `workspaceRoot` read-write (`--bind <workspaceRoot> <workspaceRoot>`)
 * - Optional kernel network namespace isolation (`--unshare-net`) when `allowNetwork === false`
 */
export function buildBwrapArgs(
  shellCommand: string,
  workspaceRoot: string,
  options: {
    allowNetwork: boolean;
    supportsNetworkIsolation: boolean;
    supportsPidIsolation?: boolean;
    homeDir?: string;
    pathEnv?: string;
    checkPathExists?: (p: string) => boolean;
  }
): string[] {
  const isWinHost = process.platform === 'win32';
  const canonicalWorkspace =
    !isWinHost && existsSync(workspaceRoot)
      ? realpathSync(workspaceRoot)
      : posix.resolve(workspaceRoot);
  const rawHome = options.homeDir ?? homedir();
  const canonicalHome = rawHome
    ? !isWinHost && existsSync(rawHome)
      ? realpathSync(rawHome)
      : posix.resolve(rawHome)
    : '';
  const pathExists = options.checkPathExists ?? existsSync;

  const args: string[] = [
    '--die-with-parent',
    '--new-session',
    '--cap-drop',
    'ALL',
  ];

  // Process, IPC, and hostname namespace isolation (before mounting fresh /proc)
  if (options.supportsPidIsolation !== false) {
    args.push('--unshare-pid', '--unshare-ipc', '--unshare-uts');
  }

  if (!options.allowNetwork && options.supportsNetworkIsolation) {
    args.push('--unshare-net');
  }

  args.push(
    '--ro-bind',
    '/',
    '/',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--tmpfs',
    '/tmp'
  );

  // Mask host runtime sockets (/run/user: D-Bus, Wayland, ssh-agent, systemd user) & /var/tmp
  for (const hostDir of ['/run/user', '/var/tmp']) {
    if (!isSameOrChildPath(canonicalWorkspace, hostDir) && pathExists(hostDir)) {
      args.push('--tmpfs', hostDir);
    }
  }

  // Read-side isolation for $HOME / /home & workspace bind mount
  if (canonicalHome && canonicalWorkspace === canonicalHome) {
    // User explicitly bound their entire $HOME as workspace: bind $HOME FIRST, then overlay secret masks LAST
    // so bwrap applies the tmpfs/dev-null masks on top of the bound $HOME directory.
    args.push('--bind', canonicalWorkspace, canonicalWorkspace);
    for (const rel of SENSITIVE_HOME_DIRS) {
      const target = posix.resolve(canonicalHome, rel);
      if (pathExists(target)) {
        args.push('--tmpfs', target);
      }
    }
    for (const rel of SENSITIVE_HOME_FILES) {
      const target = posix.resolve(canonicalHome, rel);
      if (pathExists(target)) {
        args.push('--ro-bind', '/dev/null', target);
      }
    }
  } else {
    if (canonicalHome) {
      // Replace parent /home (when home is under /home) or $HOME itself with an ephemeral empty tmpfs
      const homeParent = posix.dirname(canonicalHome);
      if (homeParent === '/home' && pathExists('/home')) {
        args.push('--tmpfs', '/home');
        args.push('--dir', canonicalHome);
      } else if (pathExists(canonicalHome)) {
        args.push('--tmpfs', canonicalHome);
      }

      // Mount only safe developer toolchains inside $HOME read-only
      const toolchainMounts = collectSafeToolchainMounts(
        canonicalHome,
        canonicalWorkspace,
        options.pathEnv ?? process.env.PATH,
        pathExists
      );
      for (const mountDir of toolchainMounts) {
        args.push('--ro-bind', mountDir, mountDir);
      }
    }
    // Re-bind workspaceRoot read-write LAST (works even when workspaceRoot is inside /home or /tmp)
    args.push('--bind', canonicalWorkspace, canonicalWorkspace);
  }

  args.push('--chdir', canonicalWorkspace);
  args.push('--', '/bin/sh', '-c', shellCommand);

  return args;
}

/**
 * Builds a hardened macOS Seatbelt (`sandbox-exec -p`) profile:
 * - Denies all writes outside `workspaceRoot` and `/tmp`
 * - Denies reading `$HOME` except `workspaceRoot` and safe developer toolchain directories
 * - Optionally blocks all network sockets (`(deny network*)`)
 */
export function buildSeatbeltProfile(
  workspaceRoot: string,
  allowNetwork: boolean,
  homeDir = homedir()
): string {
  const isWinHost = process.platform === 'win32';
  const esc = (p: string) => p.replace(/[\r\n\0]/g, '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const canonicalWorkspace =
    !isWinHost && existsSync(workspaceRoot)
      ? realpathSync(workspaceRoot)
      : posix.resolve(workspaceRoot);
  const canonicalHome = homeDir
    ? !isWinHost && existsSync(homeDir)
      ? realpathSync(homeDir)
      : posix.resolve(homeDir)
    : '';

  const lines: string[] = [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    `(allow file-write* (subpath "${esc(canonicalWorkspace)}"))`,
    '(allow file-write* (subpath "/tmp") (subpath "/private/tmp") (literal "/dev/null") (literal "/dev/tty"))',
  ];

  if (canonicalHome && canonicalWorkspace !== canonicalHome) {
    // Read-side isolation for $HOME on macOS
    lines.push(`(deny file-read* (subpath "${esc(canonicalHome)}"))`);
    lines.push(`(allow file-read* (literal "${esc(canonicalHome)}"))`);
    lines.push(`(allow file-read* (subpath "${esc(canonicalWorkspace)}"))`);
    for (const rel of SAFE_HOME_TOOLCHAIN_DIRS) {
      const target = posix.join(canonicalHome, rel);
      lines.push(`(allow file-read* (subpath "${esc(target)}"))`);
    }
  } else if (canonicalHome) {
    for (const rel of SENSITIVE_HOME_DIRS) {
      lines.push(`(deny file-read* (subpath "${esc(posix.join(canonicalHome, rel))}"))`);
    }
    for (const rel of SENSITIVE_HOME_FILES) {
      lines.push(`(deny file-read* (literal "${esc(posix.join(canonicalHome, rel))}"))`);
    }
  }

  if (!allowNetwork) {
    lines.push('(deny network*)');
  }

  return lines.join('\n');
}

function findBinary(candidates: string[]): string | undefined {
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  const whichCmd = process.platform === 'win32' ? 'where' : 'which';
  const name = candidates[candidates.length - 1] ?? '';
  if (!name) return undefined;
  const res = spawnSync(whichCmd, [name], { encoding: 'utf-8', timeout: 2_000, windowsHide: true });
  if (res.status === 0 && res.stdout.trim()) {
    return res.stdout.trim().split(/\r?\n/)[0];
  }
  return undefined;
}

/**
 * Probes the host OS to determine whether real OS-level command sandboxing is usable.
 * Performs actual lightweight probes for mount, PID/IPC, and network namespaces so restricted
 * environments degrade honestly instead of failing at runtime.
 */
export function detectSandboxCapabilities(forceRefresh = false): SandboxCapabilities {
  if (cachedCapabilities && !forceRefresh) {
    return cachedCapabilities;
  }

  const platform = process.platform;

  if (platform === 'linux') {
    const bwrapPath = findBinary(['/usr/bin/bwrap', '/bin/bwrap', 'bwrap']);
    if (!bwrapPath) {
      cachedCapabilities = {
        platform,
        backend: 'none',
        available: false,
        supportsNetworkIsolation: false,
        supportsPidIsolation: false,
        supportsReadIsolation: false,
        detail: '未检测到 bubblewrap (bwrap)，仅启用工作区路径与环境变量约束',
      };
      return cachedCapabilities;
    }

    const verRes = spawnSync(bwrapPath, ['--version'], { encoding: 'utf-8', timeout: 2_000 });
    const version = verRes.stdout?.trim() || undefined;

    const probe = spawnSync(
      bwrapPath,
      [
        '--ro-bind',
        '/',
        '/',
        '--dev',
        '/dev',
        '--proc',
        '/proc',
        '--tmpfs',
        '/tmp',
        '--cap-drop',
        'ALL',
        '--',
        '/bin/sh',
        '-c',
        'echo ok',
      ],
      { encoding: 'utf-8', timeout: 3_000 }
    );

    if (probe.status !== 0 || !probe.stdout?.includes('ok')) {
      const errDetail = (probe.stderr || probe.error?.message || '').trim().split('\n')[0];
      cachedCapabilities = {
        platform,
        backend: 'none',
        available: false,
        supportsNetworkIsolation: false,
        supportsPidIsolation: false,
        supportsReadIsolation: false,
        binaryPath: bwrapPath,
        version,
        detail: errDetail
          ? `检测到 ${version ?? 'bwrap'}，但当前环境不支持命名空间隔离（${errDetail}），已降级为工作区路径约束`
          : '当前 Linux 环境无法创建 User Namespace，已降级为工作区路径约束',
      };
      return cachedCapabilities;
    }

    const pidProbe = spawnSync(
      bwrapPath,
      [
        '--ro-bind',
        '/',
        '/',
        '--dev',
        '/dev',
        '--proc',
        '/proc',
        '--tmpfs',
        '/tmp',
        '--unshare-pid',
        '--unshare-ipc',
        '--unshare-uts',
        '--',
        '/bin/sh',
        '-c',
        'echo ok',
      ],
      { encoding: 'utf-8', timeout: 3_000 }
    );
    const supportsPidIsolation = pidProbe.status === 0 && Boolean(pidProbe.stdout?.includes('ok'));

    const netProbe = spawnSync(
      bwrapPath,
      [
        '--ro-bind',
        '/',
        '/',
        '--dev',
        '/dev',
        '--proc',
        '/proc',
        '--tmpfs',
        '/tmp',
        '--unshare-net',
        '--',
        '/bin/sh',
        '-c',
        'echo ok',
      ],
      { encoding: 'utf-8', timeout: 3_000 }
    );
    const supportsNetworkIsolation = netProbe.status === 0 && Boolean(netProbe.stdout?.includes('ok'));

    const features = [
      '家目录读隔离',
      '工作区写隔离',
      supportsPidIsolation ? 'PID/IPC 隔离' : null,
      supportsNetworkIsolation ? '断网沙盒' : null,
    ].filter(Boolean);

    cachedCapabilities = {
      platform,
      backend: 'bwrap',
      available: true,
      supportsNetworkIsolation,
      supportsPidIsolation,
      supportsReadIsolation: true,
      binaryPath: bwrapPath,
      version,
      detail: `Linux ${version ?? 'bubblewrap'} 就绪 · 支持 ${features.join(' / ')}`,
    };
    return cachedCapabilities;
  }

  if (platform === 'darwin') {
    const seatbeltPath = findBinary(['/usr/bin/sandbox-exec', 'sandbox-exec']);
    if (!seatbeltPath) {
      cachedCapabilities = {
        platform,
        backend: 'none',
        available: false,
        supportsNetworkIsolation: false,
        supportsPidIsolation: false,
        supportsReadIsolation: false,
        detail: '未检测到 macOS sandbox-exec，仅启用工作区路径约束',
      };
      return cachedCapabilities;
    }

    const probe = spawnSync(seatbeltPath, ['-p', '(version 1)(allow default)', '/bin/echo', 'ok'], {
      encoding: 'utf-8',
      timeout: 3_000,
    });
    if (probe.status !== 0 || !probe.stdout?.includes('ok')) {
      cachedCapabilities = {
        platform,
        backend: 'none',
        available: false,
        supportsNetworkIsolation: false,
        supportsPidIsolation: false,
        supportsReadIsolation: false,
        binaryPath: seatbeltPath,
        detail: 'macOS Seatbelt 探针未通过，已降级为工作区路径约束',
      };
      return cachedCapabilities;
    }

    cachedCapabilities = {
      platform,
      backend: 'seatbelt',
      available: true,
      supportsNetworkIsolation: true,
      supportsPidIsolation: false,
      supportsReadIsolation: true,
      binaryPath: seatbeltPath,
      detail: 'macOS Seatbelt (sandbox-exec) 就绪 · 支持家目录读隔离 / 工作区写隔离 / 断网沙盒',
    };
    return cachedCapabilities;
  }

  cachedCapabilities = {
    platform,
    backend: 'none',
    available: false,
    supportsNetworkIsolation: false,
    supportsPidIsolation: false,
    supportsReadIsolation: false,
    detail: `当前平台 (${platform}) 暂未配置原生 OS 沙盒，仅启用工作区路径与环境变量约束`,
  };
  return cachedCapabilities;
}

async function runProbeAsync(
  bin: string,
  args: string[],
  timeout = 3_000
): Promise<{ ok: boolean; stdout: string; stderr: string; timedOut: boolean }> {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      encoding: 'utf-8',
      timeout,
      windowsHide: true,
    });
    return { ok: true, stdout: stdout ?? '', stderr: stderr ?? '', timedOut: false };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string; killed?: boolean; signal?: string };
    const timedOut = Boolean(e?.killed && e?.signal === 'SIGTERM');
    return {
      ok: false,
      stdout: typeof e?.stdout === 'string' ? e.stdout : '',
      stderr: typeof e?.stderr === 'string' ? e.stderr : e?.message ?? '',
      timedOut,
    };
  }
}

async function findBinaryAsync(candidates: string[]): Promise<string | undefined> {
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  const whichCmd = process.platform === 'win32' ? 'where' : 'which';
  const name = candidates[candidates.length - 1] ?? '';
  if (!name) return undefined;
  const res = await runProbeAsync(whichCmd, [name], 2_000);
  if (res.ok && res.stdout.trim()) {
    return res.stdout.trim().split(/\r?\n/)[0];
  }
  return undefined;
}

/**
 * Non-blocking async variant of `detectSandboxCapabilities` that runs namespace probes
 * without stalling the Electron Main event loop and parallelizes PID/network checks.
 */
export async function detectSandboxCapabilitiesAsync(options?: {
  forceRefresh?: boolean;
}): Promise<SandboxCapabilities> {
  const forceRefresh = Boolean(options?.forceRefresh);
  if (cachedCapabilities && !forceRefresh) {
    return cachedCapabilities;
  }
  if (inFlightCapabilitiesPromise && !forceRefresh) {
    return inFlightCapabilitiesPromise;
  }

  const run = (async (): Promise<SandboxCapabilities> => {
    const platform = process.platform;

    if (platform === 'linux') {
      const bwrapPath = await findBinaryAsync(['/usr/bin/bwrap', '/bin/bwrap', 'bwrap']);
      if (!bwrapPath) {
        const caps: SandboxCapabilities = {
          platform,
          backend: 'none',
          available: false,
          supportsNetworkIsolation: false,
          supportsPidIsolation: false,
          supportsReadIsolation: false,
          detail: '未检测到 bubblewrap (bwrap)，仅启用工作区路径与环境变量约束',
        };
        cachedCapabilities = caps;
        return caps;
      }

      const [verRes, probe] = await Promise.all([
        runProbeAsync(bwrapPath, ['--version'], 2_000),
        runProbeAsync(
          bwrapPath,
          [
            '--ro-bind',
            '/',
            '/',
            '--dev',
            '/dev',
            '--proc',
            '/proc',
            '--tmpfs',
            '/tmp',
            '--cap-drop',
            'ALL',
            '--',
            '/bin/sh',
            '-c',
            'echo ok',
          ],
          3_000
        ),
      ]);
      const version = verRes.stdout.trim() || undefined;

      if (!probe.ok || !probe.stdout.includes('ok')) {
        const errDetail = probe.stderr.trim().split('\n')[0];
        const caps: SandboxCapabilities = {
          platform,
          backend: 'none',
          available: false,
          supportsNetworkIsolation: false,
          supportsPidIsolation: false,
          supportsReadIsolation: false,
          binaryPath: bwrapPath,
          version,
          detail: errDetail
            ? `检测到 ${version ?? 'bwrap'}，但当前环境不支持命名空间隔离（${errDetail}），已降级为工作区路径约束`
            : '当前 Linux 环境无法创建 User Namespace，已降级为工作区路径约束',
        };
        // Avoid permanently caching transient probe timeouts
        if (!probe.timedOut) {
          cachedCapabilities = caps;
        }
        return caps;
      }

      const [pidProbe, netProbe] = await Promise.all([
        runProbeAsync(
          bwrapPath,
          [
            '--ro-bind',
            '/',
            '/',
            '--dev',
            '/dev',
            '--proc',
            '/proc',
            '--tmpfs',
            '/tmp',
            '--unshare-pid',
            '--unshare-ipc',
            '--unshare-uts',
            '--',
            '/bin/sh',
            '-c',
            'echo ok',
          ],
          3_000
        ),
        runProbeAsync(
          bwrapPath,
          [
            '--ro-bind',
            '/',
            '/',
            '--dev',
            '/dev',
            '--proc',
            '/proc',
            '--tmpfs',
            '/tmp',
            '--unshare-net',
            '--',
            '/bin/sh',
            '-c',
            'echo ok',
          ],
          3_000
        ),
      ]);

      const supportsPidIsolation = pidProbe.ok && pidProbe.stdout.includes('ok');
      const supportsNetworkIsolation = netProbe.ok && netProbe.stdout.includes('ok');
      const features = [
        '家目录读隔离',
        '工作区写隔离',
        supportsPidIsolation ? 'PID/IPC 隔离' : null,
        supportsNetworkIsolation ? '断网沙盒' : null,
      ].filter(Boolean);

      const caps: SandboxCapabilities = {
        platform,
        backend: 'bwrap',
        available: true,
        supportsNetworkIsolation,
        supportsPidIsolation,
        supportsReadIsolation: true,
        binaryPath: bwrapPath,
        version,
        detail: `Linux ${version ?? 'bubblewrap'} 就绪 · 支持 ${features.join(' / ')}`,
      };
      cachedCapabilities = caps;
      return caps;
    }

    if (platform === 'darwin') {
      const seatbeltPath = await findBinaryAsync(['/usr/bin/sandbox-exec', 'sandbox-exec']);
      if (!seatbeltPath) {
        const caps: SandboxCapabilities = {
          platform,
          backend: 'none',
          available: false,
          supportsNetworkIsolation: false,
          supportsPidIsolation: false,
          supportsReadIsolation: false,
          detail: '未检测到 macOS sandbox-exec，仅启用工作区路径约束',
        };
        cachedCapabilities = caps;
        return caps;
      }

      const probe = await runProbeAsync(
        seatbeltPath,
        ['-p', '(version 1)(allow default)', '/bin/echo', 'ok'],
        3_000
      );
      if (!probe.ok || !probe.stdout.includes('ok')) {
        const caps: SandboxCapabilities = {
          platform,
          backend: 'none',
          available: false,
          supportsNetworkIsolation: false,
          supportsPidIsolation: false,
          supportsReadIsolation: false,
          binaryPath: seatbeltPath,
          detail: 'macOS Seatbelt 探针未通过，已降级为工作区路径约束',
        };
        if (!probe.timedOut) {
          cachedCapabilities = caps;
        }
        return caps;
      }

      const caps: SandboxCapabilities = {
        platform,
        backend: 'seatbelt',
        available: true,
        supportsNetworkIsolation: true,
        supportsPidIsolation: false,
        supportsReadIsolation: true,
        binaryPath: seatbeltPath,
        detail: 'macOS Seatbelt (sandbox-exec) 就绪 · 支持家目录读隔离 / 工作区写隔离 / 断网沙盒',
      };
      cachedCapabilities = caps;
      return caps;
    }

    const caps: SandboxCapabilities = {
      platform,
      backend: 'none',
      available: false,
      supportsNetworkIsolation: false,
      supportsPidIsolation: false,
      supportsReadIsolation: false,
      detail: `当前平台 (${platform}) 暂未配置原生 OS 沙盒，仅启用工作区路径与环境变量约束`,
    };
    cachedCapabilities = caps;
    return caps;
  })().finally(() => {
    if (inFlightCapabilitiesPromise === run) {
      inFlightCapabilitiesPromise = null;
    }
  });

  inFlightCapabilitiesPromise = run;
  return run;
}

/**
 * Resolves the concrete `child_process.spawn` specification for a shell command,
 * wrapping it inside `bwrap` or `sandbox-exec` when sandbox mode is active and available.
 */
export function buildCommandSpawnSpec(input: {
  command: string;
  workspaceRoot: string;
  policy?: SandboxPolicyConfig;
  bypassSandbox?: boolean;
  capabilities?: SandboxCapabilities;
  baseEnv?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): SandboxSpawnSpec {
  const {
    command,
    workspaceRoot,
    policy,
    bypassSandbox,
    baseEnv = process.env,
    platform = process.platform,
  } = input;
  const caps = input.capabilities ?? detectSandboxCapabilities();
  const wantSandbox = policy?.mode === 'workspace' && !bypassSandbox;
  const env = buildSanitizedEnv(baseEnv, Boolean(wantSandbox && policy?.stripSensitiveEnv));

  if (wantSandbox && caps.available && caps.backend === 'bwrap' && caps.binaryPath) {
    return {
      command: caps.binaryPath,
      args: buildBwrapArgs(command, workspaceRoot, {
        allowNetwork: Boolean(policy?.allowNetwork),
        supportsNetworkIsolation: caps.supportsNetworkIsolation,
        supportsPidIsolation: caps.supportsPidIsolation,
        pathEnv: env.PATH,
      }),
      cwd: workspaceRoot,
      shell: false,
      env,
      sandboxed: true,
      backend: 'bwrap',
    };
  }

  if (wantSandbox && caps.available && caps.backend === 'seatbelt' && caps.binaryPath) {
    const profile = buildSeatbeltProfile(workspaceRoot, Boolean(policy?.allowNetwork));
    return {
      command: caps.binaryPath,
      args: ['-p', profile, '/bin/sh', '-c', command],
      cwd: workspaceRoot,
      shell: false,
      env,
      sandboxed: true,
      backend: 'seatbelt',
    };
  }

  if (platform === 'win32') {
    const winEnv: NodeJS.ProcessEnv = {
      ...env,
      PYTHONUTF8: env.PYTHONUTF8 ?? '1',
      PYTHONIOENCODING: env.PYTHONIOENCODING ?? 'utf-8',
    };
    return {
      command: `chcp 65001 >nul 2>&1 & ${command}`,
      args: [],
      cwd: workspaceRoot,
      shell: true,
      env: winEnv,
      sandboxed: false,
      backend: 'none',
    };
  }

  return {
    command,
    args: [],
    cwd: workspaceRoot,
    shell: true,
    env,
    sandboxed: false,
    backend: 'none',
  };
}

/** Checks if a failed command's stderr looks like an OS sandbox filesystem or network block. */
export function isLikelySandboxRestrictionError(outputText: string): boolean {
  return /(Read-only file system|Operation not permitted|Permission denied|Access is denied|拒绝访问|ERROR_ACCESS_DENIED|Network is unreachable|Could not resolve host|Temporary failure in name resolution|EAI_AGAIN|EROFS|EACCES|EPERM)/i.test(
    outputText
  );
}

/**
 * Builds concise runtime system prompt guidance describing active OS sandbox boundaries
 * and how the model should request running a command outside the sandbox when genuinely needed.
 */
export function buildSandboxPromptGuidance(
  policy?: SandboxPolicyConfig,
  capabilities?: SandboxCapabilities
): string | undefined {
  if (policy?.mode !== 'workspace' || !capabilities?.available) {
    return undefined;
  }

  const networkStatus = policy.allowNetwork ? 'allowed' : 'blocked';
  const envNotice = policy.stripSensitiveEnv
    ? 'sensitive credential/session environment variables (API keys, tokens, SSH/D-Bus sockets) are stripped'
    : 'host environment variables are inherited';
  const bypassAllowed = policy.allowBypassInApproval !== false;

  const lines = [
    `OS Sandbox Isolation (${capabilities.backend}): \`run_command\` executes inside a workspace sandbox by default — write access is restricted to the bound workspace and \`/tmp\`, home directory reads are isolated, outbound network is ${networkStatus}, and ${envNotice}.`,
  ];

  if (bypassAllowed) {
    lines.push(
      'Run commands inside the sandbox by default. Only set `bypassSandbox: true` with a concise `bypassReason` on `run_command` when host or network access blocked by the sandbox is genuinely required (or after a sandboxed command fails due to sandbox restrictions). Every bypass request requires explicit human approval, runs for that single command only, and should execute the minimal command needed without chaining unrelated steps.'
    );
  } else {
    lines.push(
      'Sandbox bypass in approval is disabled by user security settings; do NOT set `bypassSandbox: true` because it will be rejected by policy.'
    );
  }

  return lines.join(' ');
}
