import { execFile, spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, posix, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { SandboxBackend, SandboxCapabilities, SandboxPolicyConfig } from '../protocol/models.js';

const execFileAsync = promisify(execFile);

const SENSITIVE_ENV_KEY_RE =
  /(API_KEY|ACCESS_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|CREDENTIAL|AUTH_HEADER|BEARER|COOKIE|KUBECONFIG|DATABASE_URL|_URI$|NPM_CONFIG__AUTH|SSH_AUTH_SOCK|SSH_AGENT_PID|GPG_AGENT_INFO|DBUS_SESSION_BUS_ADDRESS|XAUTHORITY|WAYLAND_DISPLAY|DISPLAY)/i;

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

const SENSITIVE_MACOS_HOME_DIRS = [
  'Library/Keychains',
  'Library/Cookies',
  'Library/Application Support/Quiet Agent',
  'Library/Application Support/quiet-agent',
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

const SENSITIVE_WIN_PROFILE_DIRS = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.config',
  '.azure',
  '.gcloud',
  'AppData\\Local\\Microsoft\\Credentials',
  'AppData\\Local\\Microsoft\\Vault',
  'AppData\\Roaming\\Microsoft\\Credentials',
  'AppData\\Roaming\\Microsoft\\Protect',
  'AppData\\Roaming\\Microsoft\\Crypto',
  'AppData\\Roaming\\Microsoft\\SystemCertificates',
  'AppData\\Local\\Google\\Chrome\\User Data',
  'AppData\\Local\\Microsoft\\Edge\\User Data',
  'AppData\\Roaming\\Mozilla\\Firefox',
  'AppData\\Local\\BraveSoftware\\Brave-Browser\\User Data',
  'AppData\\Roaming\\PowerShell\\PSReadLine',
  'AppData\\Roaming\\Microsoft\\Windows\\PowerShell\\PSReadLine',
  'AppData\\Roaming\\quiet-agent',
  'AppData\\Roaming\\Quiet Agent',
];

const SENSITIVE_WIN_PROFILE_FILES = [
  '.netrc',
  '.git-credentials',
  '.npmrc',
  '.pypirc',
  '.bash_history',
  '.node_repl_history',
  '.python_history',
];

const SAFE_WIN_TOOLCHAIN_DIRS = [
  'AppData\\Local\\Programs\\Python',
  'AppData\\Local\\Programs\\Git',
  'AppData\\Local\\Programs\\Microsoft VS Code',
  'AppData\\Local\\pnpm',
  'AppData\\Local\\fnm_multishells',
  'AppData\\Local\\Volta',
  'AppData\\Local\\mise',
  'AppData\\Local\\uv',
  'AppData\\Local\\nvs',
  'AppData\\Roaming\\npm',
  'AppData\\Roaming\\nvm',
  'AppData\\Roaming\\fnm',
  'AppData\\Roaming\\Python',
  '.cargo',
  '.rustup',
  '.bun',
  '.volta',
  '.fnm',
  '.nvm',
  '.pyenv',
  '.mise',
  '.asdf',
  '.pnpm-store',
  '.local\\bin',
  'scoop\\shims',
  'scoop\\apps',
  'go\\bin',
];

const WIN_TOOLCHAIN_ENV_DIRS: ReadonlyArray<{ envKey: string; relPaths: readonly string[] }> = [
  { envKey: 'CARGO_HOME', relPaths: ['.cargo'] },
  { envKey: 'RUSTUP_HOME', relPaths: ['.rustup'] },
  { envKey: 'PNPM_HOME', relPaths: ['AppData\\Local\\pnpm'] },
  { envKey: 'VOLTA_HOME', relPaths: ['.volta', 'AppData\\Local\\Volta'] },
  { envKey: 'BUN_INSTALL', relPaths: ['.bun'] },
  { envKey: 'GOPATH', relPaths: ['go', 'go\\bin'] },
  { envKey: 'NVM_HOME', relPaths: ['AppData\\Roaming\\nvm', '.nvm'] },
  { envKey: 'FNM_DIR', relPaths: ['AppData\\Roaming\\fnm', '.fnm'] },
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

  // Preserve custom user PATH entries inside $HOME (excluding $HOME itself, broad `.local`, or sensitive dirs)
  if (pathEnv) {
    for (const rawEntry of pathEnv.split(':')) {
      const entry = rawEntry.trim();
      if (!entry || !entry.startsWith(`${canonicalHome}/`)) continue;
      const normalized = posix.resolve(entry);
      if (
        normalized === canonicalHome ||
        normalized === posix.resolve(canonicalHome, '.local') ||
        normalized === posix.resolve(canonicalHome, '.local/share')
      ) {
        continue;
      }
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

  // Mask host runtime sockets (/run/user: D-Bus, Wayland, ssh-agent, systemd user), /var/tmp, and /root
  for (const hostDir of ['/run/user', '/var/tmp', '/root']) {
    if (!isSameOrChildPath(canonicalWorkspace, hostDir) && pathExists(hostDir)) {
      args.push('--tmpfs', hostDir);
    }
  }

  // Read-side isolation for $HOME / /home & workspace bind mount
  const workspaceEnclosesHome = Boolean(
    canonicalHome && isSameOrChildPath(canonicalHome, canonicalWorkspace)
  );
  if (workspaceEnclosesHome && canonicalHome) {
    // Workspace is $HOME or a parent directory enclosing $HOME (e.g. /home, /Users, /):
    // bind workspace FIRST, then overlay secret masks LAST so bwrap masks stay on top.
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
    for (const credFile of ['.cargo/credentials', '.cargo/credentials.toml']) {
      const target = posix.resolve(canonicalHome, credFile);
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
      // Hide Cargo registry credentials if ~/.cargo was mounted
      if (toolchainMounts.some((m) => isSameOrChildPath(posix.resolve(canonicalHome, '.cargo'), m))) {
        for (const credFile of ['.cargo/credentials', '.cargo/credentials.toml']) {
          const target = posix.resolve(canonicalHome, credFile);
          if (pathExists(target)) {
            args.push('--ro-bind', '/dev/null', target);
          }
        }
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

  const workspaceEnclosesHome = Boolean(
    canonicalHome && isSameOrChildPath(canonicalHome, canonicalWorkspace)
  );
  if (canonicalHome && !workspaceEnclosesHome) {
    // Read-side isolation for $HOME on macOS
    lines.push(`(deny file-read* (subpath "${esc(canonicalHome)}"))`);
    lines.push(`(allow file-read* (literal "${esc(canonicalHome)}"))`);
    lines.push(`(allow file-read* (subpath "${esc(canonicalWorkspace)}"))`);
    for (const rel of SAFE_HOME_TOOLCHAIN_DIRS) {
      const target = posix.join(canonicalHome, rel);
      lines.push(`(allow file-read* (subpath "${esc(target)}"))`);
    }
    for (const credFile of ['.cargo/credentials', '.cargo/credentials.toml']) {
      lines.push(`(deny file-read* (literal "${esc(posix.join(canonicalHome, credFile))}"))`);
    }
  } else if (canonicalHome) {
    // Workspace is $HOME or encloses $HOME: emit sensitive denies LAST (Seatbelt is last-match-wins)
    lines.push(`(allow file-read* (subpath "${esc(canonicalWorkspace)}"))`);
    for (const rel of [...SENSITIVE_HOME_DIRS, ...SENSITIVE_MACOS_HOME_DIRS]) {
      lines.push(`(deny file-read* (subpath "${esc(posix.join(canonicalHome, rel))}"))`);
    }
    for (const rel of [...SENSITIVE_HOME_FILES, '.cargo/credentials', '.cargo/credentials.toml']) {
      lines.push(`(deny file-read* (literal "${esc(posix.join(canonicalHome, rel))}"))`);
    }
  }

  if (!allowNetwork) {
    lines.push('(deny network*)');
  }

  return lines.join('\n');
}

function stripTrailingWinSeparators(p: string): string {
  const resolved = win32.resolve(p);
  if (/^[A-Za-z]:\\$/.test(resolved) || /^\\\\[^\\]+\\[^\\]+\\?$/.test(resolved)) {
    return resolved;
  }
  return resolved.replace(/[\\/]+$/, '');
}

function isSameOrChildWinPath(candidate: string, parent: string): boolean {
  const c = stripTrailingWinSeparators(candidate).toLowerCase();
  const p = stripTrailingWinSeparators(parent).toLowerCase();
  if (c === p) return true;
  const prefix = p.endsWith('\\') ? p : `${p}\\`;
  return c.startsWith(prefix);
}

function getEnvValueCI(env: NodeJS.ProcessEnv, targetKey: string): string | undefined {
  const lower = targetKey.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && v !== undefined) {
      return v;
    }
  }
  return undefined;
}

function hasEnvKeyCI(env: NodeJS.ProcessEnv, targetKey: string): boolean {
  return getEnvValueCI(env, targetKey) !== undefined;
}

/**
 * Collects read-only developer toolchain directories inside `%USERPROFILE%` on Windows,
 * excluding sensitive directories (credentials, browser profiles, Quiet Agent state) and
 * deduplicating nested paths case-insensitively.
 */
export function collectSafeWinToolchainDirs(
  canonicalHome: string,
  canonicalWorkspace: string,
  pathEnv: string | undefined,
  pathExists: (p: string) => boolean
): string[] {
  const normHome = stripTrailingWinSeparators(canonicalHome);
  const normWorkspace = stripTrailingWinSeparators(canonicalWorkspace);
  if (!normHome) return [];

  const mountMap = new Map<string, string>();
  const tryAdd = (dir: string) => {
    const norm = stripTrailingWinSeparators(dir);
    if (
      isSameOrChildWinPath(normWorkspace, norm) ||
      isSameOrChildWinPath(norm, normWorkspace)
    ) {
      return;
    }
    if (!pathExists(norm)) return;
    const key = norm.toLowerCase();
    if (!mountMap.has(key)) {
      mountMap.set(key, norm);
    }
  };

  for (const rel of SAFE_WIN_TOOLCHAIN_DIRS) {
    tryAdd(win32.resolve(normHome, rel));
  }

  if (pathEnv) {
    for (const rawEntry of pathEnv.split(';')) {
      const entry = rawEntry.trim().replace(/^"(.*)"$/, '$1').trim();
      if (!entry) continue;
      const normalized = stripTrailingWinSeparators(entry);
      if (normalized.toLowerCase() === normHome.toLowerCase()) continue;
      if (!isSameOrChildWinPath(normalized, normHome)) continue;
      const isSensitive = SENSITIVE_WIN_PROFILE_DIRS.some((s) =>
        isSameOrChildWinPath(normalized, win32.resolve(normHome, s))
      );
      if (isSensitive) continue;
      tryAdd(normalized);
    }
  }

  const sorted = Array.from(mountMap.values()).sort(
    (a, b) => a.length - b.length || a.toLowerCase().localeCompare(b.toLowerCase())
  );
  const deduped: string[] = [];
  for (const dir of sorted) {
    if (!deduped.some((parent) => isSameOrChildWinPath(dir, parent))) {
      deduped.push(dir);
    }
  }
  return deduped;
}

/**
 * Collects existing sensitive directories and credential/history files inside `%USERPROFILE%`
 * that must be explicitly denied via NTFS `DENY_ACCESS` ACEs when `workspaceRoot` equals or
 * encloses `%USERPROFILE%`.
 */
export function collectSensitiveWinDenyPaths(
  canonicalHome: string,
  pathExists: (p: string) => boolean
): string[] {
  const normHome = stripTrailingWinSeparators(canonicalHome);
  if (!normHome) return [];

  const seen = new Set<string>();
  const denyList: string[] = [];

  for (const rel of [...SENSITIVE_WIN_PROFILE_DIRS, ...SENSITIVE_WIN_PROFILE_FILES]) {
    const abs = stripTrailingWinSeparators(win32.resolve(normHome, rel));
    const key = abs.toLowerCase();
    if (seen.has(key)) continue;
    if (pathExists(abs)) {
      seen.add(key);
      denyList.push(abs);
    }
  }
  return denyList;
}

/**
 * Builds argv for `quiet-sandbox-win.exe` (Windows AppContainer + Job Object helper).
 */
export function buildWinAppContainerArgs(
  shellCommand: string,
  workspaceRoot: string,
  options: {
    allowNetwork: boolean;
    homeDir?: string;
    pathEnv?: string;
    checkPathExists?: (p: string) => boolean;
  }
): string[] {
  const isWinHost = process.platform === 'win32';
  const canonicalWorkspace = stripTrailingWinSeparators(
    isWinHost && existsSync(workspaceRoot) ? realpathSync(workspaceRoot) : win32.resolve(workspaceRoot)
  );
  const rawHome = options.homeDir ?? homedir();
  const canonicalHome = rawHome
    ? stripTrailingWinSeparators(
        isWinHost && existsSync(rawHome) ? realpathSync(rawHome) : win32.resolve(rawHome)
      )
    : '';
  const pathExists = options.checkPathExists ?? existsSync;
  const preserveHome = Boolean(canonicalHome && isSameOrChildWinPath(canonicalHome, canonicalWorkspace));

  const args: string[] = ['--workspace', canonicalWorkspace];
  if (options.allowNetwork) {
    args.push('--allow-network');
  }

  if (preserveHome) {
    args.push('--preserve-home');
    for (const denyPath of collectSensitiveWinDenyPaths(canonicalHome, pathExists)) {
      args.push('--deny-path', denyPath);
    }
  } else if (canonicalHome) {
    const roDirs = collectSafeWinToolchainDirs(
      canonicalHome,
      canonicalWorkspace,
      options.pathEnv ?? getEnvValueCI(process.env, 'PATH'),
      pathExists
    );
    for (const dir of roDirs) {
      args.push('--ro-dir', dir);
    }
  }

  args.push('--', shellCommand);
  return args;
}

/**
 * Prepares Windows environment variables for sandboxed execution:
 * sets UTF-8 Python flags, `GIT_CEILING_DIRECTORIES`, and pins toolchain home variables
 * so redirecting `USERPROFILE` to the ephemeral AppContainer directory never breaks toolchains.
 */
export function buildWinSandboxEnv(
  baseEnv: NodeJS.ProcessEnv,
  canonicalWorkspace: string,
  canonicalHome: string,
  roDirs: readonly string[],
  preserveHome = false
): NodeJS.ProcessEnv {
  const winEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    PYTHONUTF8: getEnvValueCI(baseEnv, 'PYTHONUTF8') ?? '1',
    PYTHONIOENCODING: getEnvValueCI(baseEnv, 'PYTHONIOENCODING') ?? 'utf-8',
  };

  const normWs = stripTrailingWinSeparators(canonicalWorkspace);
  const ceiling = stripTrailingWinSeparators(win32.dirname(normWs));
  if (ceiling && ceiling.toLowerCase() !== normWs.toLowerCase() && !hasEnvKeyCI(winEnv, 'GIT_CEILING_DIRECTORIES')) {
    winEnv.GIT_CEILING_DIRECTORIES = ceiling;
  }

  if (!preserveHome && canonicalHome && roDirs.length > 0) {
    const normHome = stripTrailingWinSeparators(canonicalHome);
    for (const { envKey, relPaths } of WIN_TOOLCHAIN_ENV_DIRS) {
      if (hasEnvKeyCI(winEnv, envKey)) continue;
      for (const rel of relPaths) {
        const candidate = stripTrailingWinSeparators(win32.resolve(normHome, rel));
        const matched = roDirs.some(
          (ro) => isSameOrChildWinPath(candidate, ro) || isSameOrChildWinPath(ro, candidate)
        );
        if (matched) {
          winEnv[envKey] = candidate;
          break;
        }
      }
    }
  }

  return winEnv;
}

export interface WinSandboxProbeResult {
  ok: boolean;
  networkIsolation: boolean;
  jobIsolation: boolean;
  readIsolation: boolean;
  namedCap: boolean;
}

export function parseWinSandboxProbeOutput(stdout: string): WinSandboxProbeResult {
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const kv = new Map<string, string>();
  for (const line of lines) {
    const idx = line.indexOf('=');
    if (idx > 0) {
      kv.set(line.slice(0, idx), line.slice(idx + 1));
    }
  }
  return {
    ok: lines.includes('ok'),
    networkIsolation: kv.get('network_isolation') === '1',
    jobIsolation: kv.get('job_isolation') === '1',
    readIsolation: kv.get('read_isolation') === '1',
    namedCap: kv.get('named_cap') === '1',
  };
}

function joinLikePath(base: string, ...segments: string[]): string {
  const isWinStyle = /^[A-Za-z]:[\\/]/.test(base) || base.includes('\\');
  return isWinStyle ? win32.join(base, ...segments) : posix.join(base, ...segments);
}

function resolveLikePath(base: string, ...segments: string[]): string {
  const isWinStyle = /^[A-Za-z]:[\\/]/.test(base) || base.includes('\\');
  return isWinStyle ? win32.resolve(base, ...segments) : posix.resolve(base, ...segments);
}

/**
 * Resolves candidate filesystem paths for `quiet-sandbox-win.exe` across dev monorepo,
 * bundled Electron main output, packaged Electron `resourcesPath`, and explicit env override.
 */
export function getWinSandboxBinaryCandidates(options?: {
  env?: NodeJS.ProcessEnv;
  resourcesPath?: string;
  arch?: string;
  moduleDir?: string;
  cwd?: string;
}): string[] {
  const env = options?.env ?? process.env;
  const arch = (options?.arch ?? process.arch) === 'arm64' ? 'arm64' : 'x64';
  const resourcesPath =
    options?.resourcesPath ??
    (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const moduleDir = options?.moduleDir ?? dirname(fileURLToPath(import.meta.url));
  const cwd = options?.cwd ?? process.cwd();

  const seen = new Set<string>();
  const candidates: string[] = [];
  const push = (p: string | undefined) => {
    const trimmed = p?.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      candidates.push(trimmed);
    }
  };

  push(getEnvValueCI(env, 'QUIET_AGENT_WIN_SANDBOX_BIN'));
  if (resourcesPath) {
    push(joinLikePath(resourcesPath, 'sandbox', 'quiet-sandbox-win.exe'));
  }

  const archDirs = arch === 'arm64' ? ['win32-arm64', 'win32-x64'] : ['win32-x64'];
  for (const archDir of archDirs) {
    push(resolveLikePath(moduleDir, '../../native/win-sandbox/bin', archDir, 'quiet-sandbox-win.exe'));
    push(
      resolveLikePath(
        moduleDir,
        '../../../../packages/core/native/win-sandbox/bin',
        archDir,
        'quiet-sandbox-win.exe'
      )
    );
    if (getEnvValueCI(env, 'QUIET_AGENT_DEV') === '1') {
      push(resolveLikePath(cwd, 'packages/core/native/win-sandbox/bin', archDir, 'quiet-sandbox-win.exe'));
      push(
        resolveLikePath(cwd, 'quiet-agent/packages/core/native/win-sandbox/bin', archDir, 'quiet-sandbox-win.exe')
      );
    }
  }

  return candidates;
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

  if (platform === 'win32') {
    const helperPath = findBinary(getWinSandboxBinaryCandidates());
    if (!helperPath) {
      cachedCapabilities = {
        platform,
        backend: 'none',
        available: false,
        supportsNetworkIsolation: false,
        supportsPidIsolation: false,
        supportsReadIsolation: false,
        detail:
          '未检测到 Windows 沙盒助手 (quiet-sandbox-win.exe)，请运行 pnpm build:win-sandbox 或使用官方安装包，当前已降级为工作区路径与环境变量约束',
      };
      return cachedCapabilities;
    }

    const verRes = spawnSync(helperPath, ['--version'], {
      encoding: 'utf-8',
      timeout: 2_000,
      windowsHide: true,
    });
    const version = verRes.stdout?.trim() || undefined;

    const probe = spawnSync(helperPath, ['--probe'], {
      encoding: 'utf-8',
      timeout: 5_000,
      windowsHide: true,
    });
    const parsed = parseWinSandboxProbeOutput(probe.stdout ?? '');

    if (probe.status !== 0 || !parsed.ok) {
      const errDetail = (probe.stderr || probe.error?.message || '').trim().split(/\r?\n/)[0];
      cachedCapabilities = {
        platform,
        backend: 'none',
        available: false,
        supportsNetworkIsolation: false,
        supportsPidIsolation: false,
        supportsReadIsolation: false,
        binaryPath: helperPath,
        version,
        detail: errDetail
          ? `检测到 ${version ?? 'quiet-sandbox-win'}，但 Windows AppContainer 探针未通过（${errDetail}），已降级为工作区路径约束`
          : 'Windows AppContainer 沙盒探针未通过，已降级为工作区路径约束',
      };
      return cachedCapabilities;
    }

    const features = [
      parsed.readIsolation ? '家目录读隔离' : null,
      '工作区写隔离',
      parsed.jobIsolation ? '进程树隔离' : null,
      parsed.networkIsolation ? '断网沙盒' : null,
    ].filter(Boolean);

    cachedCapabilities = {
      platform,
      backend: 'appcontainer',
      available: true,
      supportsNetworkIsolation: parsed.networkIsolation,
      supportsPidIsolation: parsed.jobIsolation,
      supportsReadIsolation: parsed.readIsolation,
      binaryPath: helperPath,
      version,
      detail: `Windows AppContainer (${version ?? 'quiet-sandbox-win'}) 就绪 · 支持 ${features.join(' / ')}`,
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

    if (platform === 'win32') {
      const helperPath = await findBinaryAsync(getWinSandboxBinaryCandidates());
      if (!helperPath) {
        const caps: SandboxCapabilities = {
          platform,
          backend: 'none',
          available: false,
          supportsNetworkIsolation: false,
          supportsPidIsolation: false,
          supportsReadIsolation: false,
          detail:
            '未检测到 Windows 沙盒助手 (quiet-sandbox-win.exe)，请运行 pnpm build:win-sandbox 或使用官方安装包，当前已降级为工作区路径与环境变量约束',
        };
        cachedCapabilities = caps;
        return caps;
      }

      const [verRes, probe] = await Promise.all([
        runProbeAsync(helperPath, ['--version'], 2_000),
        runProbeAsync(helperPath, ['--probe'], 5_000),
      ]);
      const version = verRes.stdout.trim() || undefined;
      const parsed = parseWinSandboxProbeOutput(probe.stdout);

      if (!probe.ok || !parsed.ok) {
        const errDetail = probe.stderr.trim().split(/\r?\n/)[0];
        const caps: SandboxCapabilities = {
          platform,
          backend: 'none',
          available: false,
          supportsNetworkIsolation: false,
          supportsPidIsolation: false,
          supportsReadIsolation: false,
          binaryPath: helperPath,
          version,
          detail: errDetail
            ? `检测到 ${version ?? 'quiet-sandbox-win'}，但 Windows AppContainer 探针未通过（${errDetail}），已降级为工作区路径约束`
            : 'Windows AppContainer 沙盒探针未通过，已降级为工作区路径约束',
        };
        if (!probe.timedOut) {
          cachedCapabilities = caps;
        }
        return caps;
      }

      const features = [
        parsed.readIsolation ? '家目录读隔离' : null,
        '工作区写隔离',
        parsed.jobIsolation ? '进程树隔离' : null,
        parsed.networkIsolation ? '断网沙盒' : null,
      ].filter(Boolean);

      const caps: SandboxCapabilities = {
        platform,
        backend: 'appcontainer',
        available: true,
        supportsNetworkIsolation: parsed.networkIsolation,
        supportsPidIsolation: parsed.jobIsolation,
        supportsReadIsolation: parsed.readIsolation,
        binaryPath: helperPath,
        version,
        detail: `Windows AppContainer (${version ?? 'quiet-sandbox-win'}) 就绪 · 支持 ${features.join(' / ')}`,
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
 * wrapping it inside `bwrap`, `sandbox-exec`, or Windows AppContainer (`quiet-sandbox-win.exe`)
 * when sandbox mode is active and available.
 */
export function buildCommandSpawnSpec(input: {
  command: string;
  workspaceRoot: string;
  policy?: SandboxPolicyConfig;
  bypassSandbox?: boolean;
  capabilities?: SandboxCapabilities;
  baseEnv?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  checkPathExists?: (p: string) => boolean;
}): SandboxSpawnSpec {
  const {
    command,
    workspaceRoot,
    policy,
    bypassSandbox,
    baseEnv = process.env,
    platform = process.platform,
    homeDir,
    checkPathExists,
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
        homeDir,
        pathEnv: env.PATH,
        checkPathExists,
      }),
      cwd: workspaceRoot,
      shell: false,
      env,
      sandboxed: true,
      backend: 'bwrap',
    };
  }

  if (wantSandbox && caps.available && caps.backend === 'seatbelt' && caps.binaryPath) {
    const profile = buildSeatbeltProfile(workspaceRoot, Boolean(policy?.allowNetwork), homeDir);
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

  if (wantSandbox && caps.available && caps.backend === 'appcontainer' && caps.binaryPath) {
    const isWinHost = process.platform === 'win32';
    const canonicalWorkspace = stripTrailingWinSeparators(
      isWinHost && existsSync(workspaceRoot) ? realpathSync(workspaceRoot) : win32.resolve(workspaceRoot)
    );
    const rawHome = homeDir ?? homedir();
    const canonicalHome = rawHome
      ? stripTrailingWinSeparators(
          isWinHost && existsSync(rawHome) ? realpathSync(rawHome) : win32.resolve(rawHome)
        )
      : '';
    const pathExists = checkPathExists ?? existsSync;
    const preserveHome = Boolean(
      canonicalHome && isSameOrChildWinPath(canonicalHome, canonicalWorkspace)
    );
    const pathEnv = getEnvValueCI(env, 'PATH');
    const roDirs =
      !preserveHome && canonicalHome
        ? collectSafeWinToolchainDirs(canonicalHome, canonicalWorkspace, pathEnv, pathExists)
        : [];
    const winSandboxEnv = buildWinSandboxEnv(
      env,
      canonicalWorkspace,
      canonicalHome,
      roDirs,
      preserveHome
    );

    return {
      command: caps.binaryPath,
      args: buildWinAppContainerArgs(command, workspaceRoot, {
        allowNetwork: Boolean(policy?.allowNetwork),
        homeDir: rawHome,
        pathEnv,
        checkPathExists: pathExists,
      }),
      cwd: workspaceRoot,
      shell: false,
      env: winSandboxEnv,
      sandboxed: true,
      backend: 'appcontainer',
    };
  }

  if (platform === 'win32') {
    const winEnv: NodeJS.ProcessEnv = {
      ...env,
      PYTHONUTF8: getEnvValueCI(env, 'PYTHONUTF8') ?? '1',
      PYTHONIOENCODING: getEnvValueCI(env, 'PYTHONIOENCODING') ?? 'utf-8',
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
  return /(Read-only file system|Operation not permitted|Permission denied|Access is denied|拒绝访问|ERROR_ACCESS_DENIED|WSAEACCES|WSAENETUNREACH|WSAHOST_NOT_FOUND|WSATRY_AGAIN|forbidden by its access permissions|以一种访问权限不允许的方式做了一个访问套接字的尝试|No such host is known|不知道这样的主机|Unable to connect to the remote server|无法连接到远程服务器|UnauthorizedAccessException|拒绝了对路径|Network is unreachable|Could not resolve host|Temporary failure in name resolution|EAI_AGAIN|EROFS|EACCES|EPERM)/i.test(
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

  const boundarySummary =
    capabilities.backend === 'appcontainer'
      ? `OS Sandbox Isolation (appcontainer): \`run_command\` executes inside a Windows AppContainer + Job Object sandbox by default — write access is restricted to the bound workspace and an ephemeral sandbox temp directory, user profile reads are isolated, outbound network is ${networkStatus}, and ${envNotice}.`
      : `OS Sandbox Isolation (${capabilities.backend}): \`run_command\` executes inside a workspace sandbox by default — write access is restricted to the bound workspace and \`/tmp\`, home directory reads are isolated, outbound network is ${networkStatus}, and ${envNotice}.`;

  const lines = [boundarySummary];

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
