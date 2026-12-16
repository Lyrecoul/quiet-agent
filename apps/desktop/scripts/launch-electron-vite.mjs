import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(__dirname, '..');

const env = { ...process.env };
const forwardedArgs = process.argv.slice(2);

// Split forwarded args on `--` so Electron CLI switches are passed via electron-vite's
// official `-- <electron-args>` channel. Setting `ELECTRON_CLI_ARGS` directly is silently
// overwritten to `"[]"` by electron-vite's `cac` parser whenever `--` is omitted!
const sepIdx = forwardedArgs.indexOf('--');
const viteArgs = sepIdx === -1 ? [...forwardedArgs] : forwardedArgs.slice(0, sepIdx);
const electronArgs = sepIdx === -1 ? [] : forwardedArgs.slice(sepIdx + 1);

if (env.ELECTRON_CLI_ARGS) {
  try {
    const parsed = JSON.parse(env.ELECTRON_CLI_ARGS);
    if (Array.isArray(parsed)) {
      for (const raw of parsed) {
        const arg = String(raw);
        if (!electronArgs.includes(arg)) {
          electronArgs.push(arg);
        }
      }
    }
  } catch {
    // Ignore malformed external ELECTRON_CLI_ARGS
  }
  delete env.ELECTRON_CLI_ARGS;
}

const isLinuxWayland =
  process.platform === 'linux' &&
  (env.XDG_SESSION_TYPE === 'wayland' || Boolean(env.WAYLAND_DISPLAY));

const hasSwitch = (prefix) =>
  electronArgs.some((arg) => arg === prefix || arg.startsWith(`${prefix}=`));

const explicitX11Flag = electronArgs.some(
  (arg) => arg === '--ozone-platform=x11' || arg === '--ozone-platform-hint=x11'
);

const waylandOptOut =
  env.QUIET_AGENT_DISABLE_WAYLAND_IME === '1' ||
  env.ELECTRON_OZONE_PLATFORM_HINT === 'x11' ||
  explicitX11Flag;

const subcommand = viteArgs.find((arg) => !arg.startsWith('-'));
const spawnsElectron = subcommand !== 'build';

function resolveElectronPlatformPath() {
  switch (process.platform) {
    case 'darwin':
      return 'Electron.app/Contents/MacOS/Electron';
    case 'win32':
      return 'electron.exe';
    default:
      return 'electron';
  }
}

function findCachedElectronZip(version, targetZipName) {
  const roots = [];
  if (env.electron_config_cache) roots.push(env.electron_config_cache);
  if (process.platform === 'linux') {
    if (env.XDG_CACHE_HOME) roots.push(join(env.XDG_CACHE_HOME, 'electron'));
    roots.push(join(homedir(), '.cache', 'electron'));
  } else if (process.platform === 'darwin') {
    roots.push(join(homedir(), 'Library', 'Caches', 'electron'));
  } else if (process.platform === 'win32') {
    if (env.LOCALAPPDATA) roots.push(join(env.LOCALAPPDATA, 'electron', 'Cache'));
  }

  for (const root of roots) {
    if (!root || !existsSync(root)) continue;
    const direct = join(root, targetZipName);
    if (existsSync(direct)) return direct;
    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const nested = join(root, ent.name, targetZipName);
      if (existsSync(nested)) return nested;
    }
  }
  return null;
}

/**
 * Self-heals `electron/dist` & `path.txt` from `@electron/get`'s local cache when Node's
 * postinstall `extract-zip` exited early without finishing extraction (e.g. under Node 26).
 */
function ensureElectronBinaryInstalled() {
  try {
    const electronLink = resolve(desktopRoot, 'node_modules', 'electron');
    if (!existsSync(electronLink)) return;
    const electronPkgDir = realpathSync(electronLink);
    const platformPath = resolveElectronPlatformPath();
    const pathTxtPath = join(electronPkgDir, 'path.txt');
    const distDir = join(electronPkgDir, 'dist');
    const binaryPath = join(distDir, platformPath);

    let recordedPath = '';
    try {
      recordedPath = readFileSync(pathTxtPath, 'utf-8').trim();
    } catch {
      // missing path.txt
    }
    if (recordedPath === platformPath && existsSync(binaryPath)) {
      return;
    }

    const pkg = JSON.parse(readFileSync(join(electronPkgDir, 'package.json'), 'utf-8'));
    const version = pkg?.version;
    if (!version) return;

    const targetZipName = `electron-v${version}-${process.platform}-${process.arch}.zip`;
    const zipPath = findCachedElectronZip(version, targetZipName);
    if (!zipPath) {
      console.warn(
        `[launch-electron-vite] Electron v${version} binary is missing and no cached archive (${targetZipName}) was found.`
      );
      return;
    }

    mkdirSync(distDir, { recursive: true });
    const extractRes =
      process.platform === 'win32'
        ? spawnSync('tar', ['-xf', zipPath, '-C', distDir], { stdio: 'inherit', windowsHide: true })
        : spawnSync('unzip', ['-oq', zipPath, '-d', distDir], { stdio: 'inherit' });

    if (extractRes.status !== 0 || !existsSync(binaryPath)) {
      console.warn(
        `[launch-electron-vite] Failed to extract cached Electron archive (${zipPath}); status=${extractRes.status}.`
      );
      return;
    }

    writeFileSync(pathTxtPath, platformPath, 'utf-8');
    console.log(`[launch-electron-vite] Repaired missing Electron v${version} binary from local cache.`);
  } catch (err) {
    console.warn('[launch-electron-vite] Electron binary self-heal check failed:', err);
  }
}

if (spawnsElectron) {
  ensureElectronBinaryInstalled();
}

if (isLinuxWayland && !waylandOptOut && spawnsElectron) {
  // Must be set BEFORE Electron's C++ Ozone layer boots so Chromium uses native Wayland
  // instead of XWayland/XIM (which drops Fcitx5/IBus composition & leaks raw Latin letters).
  if (!env.ELECTRON_OZONE_PLATFORM_HINT) {
    env.ELECTRON_OZONE_PLATFORM_HINT = 'auto';
  }

  if (!hasSwitch('--ozone-platform') && !hasSwitch('--ozone-platform-hint')) {
    electronArgs.push(`--ozone-platform-hint=${env.ELECTRON_OZONE_PLATFORM_HINT}`);
  }
  if (!hasSwitch('--enable-wayland-ime')) {
    electronArgs.push('--enable-wayland-ime');
  }
  if (!hasSwitch('--wayland-text-input-version')) {
    const desktop = (env.XDG_CURRENT_DESKTOP || '').toLowerCase();
    const isKde = desktop.includes('kde') || desktop.includes('plasma');
    // KWin (KDE Plasma) + Fcitx5 is most reliable on text-input-v1 with Chromium 136;
    // GNOME / Hyprland / Sway / wlroots require text-input-v3.
    const textInputVersion =
      env.QUIET_AGENT_WAYLAND_TEXT_INPUT_VERSION || (isKde ? '1' : '3');
    electronArgs.push(`--wayland-text-input-version=${textInputVersion}`);
  }
}

const finalViteArgs =
  spawnsElectron && electronArgs.length > 0
    ? [...viteArgs, '--', ...electronArgs]
    : viteArgs;

const electronViteJs = resolve(desktopRoot, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js');

let commandToSpawn;
let argsToSpawn;
let useShell = false;

if (existsSync(electronViteJs)) {
  commandToSpawn = process.execPath;
  argsToSpawn = [electronViteJs, ...finalViteArgs];
  useShell = false;
} else {
  const binName = process.platform === 'win32' ? 'electron-vite.cmd' : 'electron-vite';
  commandToSpawn = resolve(desktopRoot, 'node_modules', '.bin', binName);
  argsToSpawn = finalViteArgs;
  useShell = process.platform === 'win32';
}

const child = spawn(commandToSpawn, argsToSpawn, {
  cwd: desktopRoot,
  env,
  stdio: 'inherit',
  shell: useShell,
});

const forwardSignal = (sig) => {
  if (!child.killed) {
    child.kill(sig);
  }
};

process.on('SIGINT', () => forwardSignal('SIGINT'));
process.on('SIGTERM', () => forwardSignal('SIGTERM'));

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
