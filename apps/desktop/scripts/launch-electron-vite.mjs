import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(__dirname, '..');

const env = { ...process.env };
const isLinuxWayland =
  process.platform === 'linux' &&
  (env.XDG_SESSION_TYPE === 'wayland' || Boolean(env.WAYLAND_DISPLAY));

const waylandOptOut =
  env.QUIET_AGENT_DISABLE_WAYLAND_IME === '1' ||
  env.ELECTRON_OZONE_PLATFORM_HINT === 'x11';

if (isLinuxWayland && !waylandOptOut) {
  // Must be set BEFORE Electron's C++ Ozone layer boots so Chromium uses native Wayland
  // instead of XWayland (which causes Fcitx5/IBus dropped keystrokes & candidate flicker).
  if (!env.ELECTRON_OZONE_PLATFORM_HINT) {
    env.ELECTRON_OZONE_PLATFORM_HINT = 'auto';
  }

  let cliArgs = [];
  if (env.ELECTRON_CLI_ARGS) {
    try {
      const parsed = JSON.parse(env.ELECTRON_CLI_ARGS);
      if (Array.isArray(parsed)) cliArgs = parsed.map(String);
    } catch {
      cliArgs = [];
    }
  }

  const hasSwitch = (prefix) =>
    cliArgs.some((arg) => arg === prefix || arg.startsWith(`${prefix}=`));

  if (!hasSwitch('--ozone-platform') && !hasSwitch('--ozone-platform-hint')) {
    cliArgs.push(`--ozone-platform-hint=${env.ELECTRON_OZONE_PLATFORM_HINT}`);
  }
  if (!hasSwitch('--enable-wayland-ime')) {
    cliArgs.push('--enable-wayland-ime');
  }
  if (!hasSwitch('--wayland-text-input-version')) {
    const desktop = (env.XDG_CURRENT_DESKTOP || '').toLowerCase();
    const isKde = desktop.includes('kde') || desktop.includes('plasma');
    // KWin (KDE Plasma) + Fcitx5 is most reliable on text-input-v1 with Chromium 136;
    // GNOME / Hyprland / Sway / wlroots require text-input-v3.
    const textInputVersion =
      env.QUIET_AGENT_WAYLAND_TEXT_INPUT_VERSION || (isKde ? '1' : '3');
    cliArgs.push(`--wayland-text-input-version=${textInputVersion}`);
  }

  env.ELECTRON_CLI_ARGS = JSON.stringify(cliArgs);
}

const binName = process.platform === 'win32' ? 'electron-vite.cmd' : 'electron-vite';
const electronViteBin = resolve(desktopRoot, 'node_modules', '.bin', binName);
const forwardedArgs = process.argv.slice(2);

const child = spawn(electronViteBin, forwardedArgs, {
  cwd: desktopRoot,
  env,
  stdio: 'inherit',
  shell: process.platform === 'win32',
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
