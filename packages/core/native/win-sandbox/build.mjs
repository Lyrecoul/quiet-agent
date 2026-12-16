import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const SOURCE_PATH = join(SCRIPT_DIR, 'quiet-sandbox-win.c');
const BIN_ROOT = join(SCRIPT_DIR, 'bin');

function parseArgs(argv) {
  let arch = process.platform === 'win32'
    ? (process.arch === 'arm64' ? 'arm64' : 'x64')
    : 'all';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--arch' && argv[i + 1]) {
      arch = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--arch=')) {
      arch = arg.slice('--arch='.length);
    }
  }

  if (arch === 'all') {
    return ['x64', 'arm64'];
  }
  if (arch === 'x64' || arch === 'arm64') {
    return [arch];
  }
  console.error(`[build:win-sandbox] Unsupported --arch "${arch}". Expected x64, arm64, or all.`);
  process.exit(2);
}

function commandExists(cmd, checkArgs = ['--version']) {
  const res = spawnSync(cmd, checkArgs, { encoding: 'utf-8', windowsHide: true });
  return !res.error && res.status === 0;
}

function runCompiler(cmd, args, label) {
  console.log(`[build:win-sandbox] Compiling ${label}: ${cmd} ${args.join(' ')}`);
  const res = spawnSync(cmd, args, { stdio: 'inherit', windowsHide: true });
  if (res.error) {
    throw res.error;
  }
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

function compileWithZig(targetArch, outPath) {
  const zigTarget = targetArch === 'arm64' ? 'aarch64-windows-gnu' : 'x86_64-windows-gnu';
  runCompiler(
    'zig',
    [
      'cc',
      '-target',
      zigTarget,
      '-std=c11',
      '-O2',
      '-Wall',
      '-Wextra',
      '-Werror',
      '-s',
      SOURCE_PATH,
      '-o',
      outPath,
      '-luserenv',
      '-ladvapi32',
      '-lole32',
      '-lshell32',
    ],
    `win32-${targetArch} (zig cc)`
  );
}

function compileWithMingw(targetArch, outPath) {
  const compiler = targetArch === 'arm64' ? 'aarch64-w64-mingw32-gcc' : 'x86_64-w64-mingw32-gcc';
  if (!commandExists(compiler)) {
    return false;
  }
  runCompiler(
    compiler,
    [
      '-std=c11',
      '-O2',
      '-Wall',
      '-Wextra',
      '-Werror',
      '-s',
      SOURCE_PATH,
      '-o',
      outPath,
      '-luserenv',
      '-ladvapi32',
      '-lole32',
      '-lshell32',
    ],
    `win32-${targetArch} (${compiler})`
  );
  return true;
}

function compileWithWindowsNative(targetArch, outPath) {
  if (process.platform !== 'win32') return false;
  const hostArch = process.arch === 'arm64' ? 'arm64' : 'x64';
  if (targetArch !== hostArch) {
    return false;
  }

  if (commandExists('clang-cl', ['-?'])) {
    const objPath = `${outPath}.obj`;
    runCompiler(
      'clang-cl',
      [
        '/nologo',
        '/O2',
        '/W4',
        '/WX',
        '/D_CRT_SECURE_NO_WARNINGS',
        `/Fo${objPath}`,
        SOURCE_PATH,
        '/link',
        `/OUT:${outPath}`,
        'userenv.lib',
        'advapi32.lib',
        'ole32.lib',
        'shell32.lib',
      ],
      `win32-${targetArch} (clang-cl)`
    );
    if (existsSync(objPath)) rmSync(objPath, { force: true });
    return true;
  }

  if (commandExists('cl', [])) {
    const objPath = `${outPath}.obj`;
    runCompiler(
      'cl',
      [
        '/nologo',
        '/O2',
        '/W4',
        '/WX',
        '/D_CRT_SECURE_NO_WARNINGS',
        `/Fo${objPath}`,
        SOURCE_PATH,
        '/link',
        `/OUT:${outPath}`,
        'userenv.lib',
        'advapi32.lib',
        'ole32.lib',
        'shell32.lib',
      ],
      `win32-${targetArch} (MSVC cl.exe)`
    );
    if (existsSync(objPath)) rmSync(objPath, { force: true });
    return true;
  }

  return false;
}

const arches = parseArgs(process.argv.slice(2));
const hasZig = commandExists('zig', ['version']);

for (const arch of arches) {
  const outDir = resolve(BIN_ROOT, `win32-${arch}`);
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, 'quiet-sandbox-win.exe');

  if (hasZig) {
    compileWithZig(arch, outPath);
    continue;
  }
  if (compileWithWindowsNative(arch, outPath)) {
    continue;
  }
  if (compileWithMingw(arch, outPath)) {
    continue;
  }

  console.error(
    `[build:win-sandbox] No supported compiler found for win32-${arch}.\n` +
      'Install Zig (recommended, supports both x64 & arm64 cross-compilation: https://ziglang.org/download/), ' +
      'MSVC / clang-cl on Windows, or MinGW-w64 (x86_64-w64-mingw32-gcc / aarch64-w64-mingw32-gcc).'
  );
  process.exit(1);
}

console.log('[build:win-sandbox] Done.');
