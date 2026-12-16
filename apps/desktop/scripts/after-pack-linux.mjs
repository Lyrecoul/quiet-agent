import { chmod, readFile, rename, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const WRAPPER_MARKER = '# quiet-agent-linux-wayland-ime-wrapper';

function buildLinuxLauncherWrapper(realBinName) {
  return `#!/bin/sh
${WRAPPER_MARKER}
# Ensures Electron boots with native Wayland + IME switches BEFORE Chromium's C++
# Ozone layer initializes across AppImage, deb, tar.gz, and direct CLI invocations.
# (electron-builder's AppRun does not forward linux.executableArgs.)
set -e

SELF="$0"
if command -v readlink >/dev/null 2>&1; then
  RESOLVED="$(readlink -f "$SELF" 2>/dev/null || printf '%s' "$SELF")"
else
  RESOLVED="$SELF"
fi
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$RESOLVED")" && pwd)"
REAL_BIN="$SCRIPT_DIR/${realBinName}"

IS_WAYLAND=0
if [ "\${XDG_SESSION_TYPE:-}" = "wayland" ] || [ -n "\${WAYLAND_DISPLAY:-}" ]; then
  IS_WAYLAND=1
fi

OPT_OUT=0
if [ "\${QUIET_AGENT_DISABLE_WAYLAND_IME:-}" = "1" ] || [ "\${ELECTRON_OZONE_PLATFORM_HINT:-}" = "x11" ]; then
  OPT_OUT=1
fi

HAS_OZONE=0
HAS_WAYLAND_IME=0
HAS_TEXT_INPUT_VER=0
for arg in "$@"; do
  case "$arg" in
    --ozone-platform=x11|--ozone-platform-hint=x11)
      OPT_OUT=1
      HAS_OZONE=1
      ;;
    --ozone-platform|--ozone-platform=*|--ozone-platform-hint|--ozone-platform-hint=*)
      HAS_OZONE=1
      ;;
    --enable-wayland-ime|--enable-wayland-ime=*)
      HAS_WAYLAND_IME=1
      ;;
    --wayland-text-input-version|--wayland-text-input-version=*)
      HAS_TEXT_INPUT_VER=1
      ;;
  esac
done

if [ "$IS_WAYLAND" -eq 1 ] && [ "$OPT_OUT" -eq 0 ]; then
  if [ -z "\${ELECTRON_OZONE_PLATFORM_HINT:-}" ]; then
    export ELECTRON_OZONE_PLATFORM_HINT=auto
  fi

  if [ "$HAS_OZONE" -eq 0 ]; then
    set -- "--ozone-platform-hint=\${ELECTRON_OZONE_PLATFORM_HINT}" "$@"
  fi
  if [ "$HAS_WAYLAND_IME" -eq 0 ]; then
    set -- "--enable-wayland-ime" "$@"
  fi
  if [ "$HAS_TEXT_INPUT_VER" -eq 0 ]; then
    if [ -n "\${QUIET_AGENT_WAYLAND_TEXT_INPUT_VERSION:-}" ]; then
      TEXT_INPUT_VER="$QUIET_AGENT_WAYLAND_TEXT_INPUT_VERSION"
    else
      case "$(printf '%s' "\${XDG_CURRENT_DESKTOP:-}" | tr '[:upper:]' '[:lower:]')" in
        *kde*|*plasma*) TEXT_INPUT_VER=1 ;;
        *) TEXT_INPUT_VER=3 ;;
      esac
    fi
    set -- "--wayland-text-input-version=\${TEXT_INPUT_VER}" "$@"
  fi
fi

exec "$REAL_BIN" "$@"
`;
}

export async function afterPack(context) {
  if (context.electronPlatformName !== 'linux') {
    return;
  }

  const executableName = context.packager.executableName || 'quiet-agent';
  const binaryPath = join(context.appOutDir, executableName);
  const realBinName = `${executableName}-bin`;
  const realBinaryPath = join(context.appOutDir, realBinName);

  if (!existsSync(binaryPath)) {
    throw new Error(`[afterPack] Expected Linux binary not found at ${binaryPath}`);
  }

  // Idempotent guard in case afterPack runs against an already-wrapped directory
  if (existsSync(realBinaryPath)) {
    const existing = await readFile(binaryPath, 'utf8').catch(() => '');
    if (existing.includes(WRAPPER_MARKER)) {
      await writeFile(binaryPath, buildLinuxLauncherWrapper(realBinName), { mode: 0o755 });
      await chmod(binaryPath, 0o755);
      return;
    }
  }

  await rename(binaryPath, realBinaryPath);
  await writeFile(binaryPath, buildLinuxLauncherWrapper(realBinName), { mode: 0o755 });
  await chmod(binaryPath, 0o755);
}

export default afterPack;
