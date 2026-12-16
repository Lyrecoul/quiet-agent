import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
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
