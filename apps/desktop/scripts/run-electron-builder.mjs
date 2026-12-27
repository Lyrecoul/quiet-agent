import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const desktopRoot = resolve(__dirname, '..');

const SIGNING_ENV_KEYS = [
  'CSC_LINK',
  'CSC_KEY_PASSWORD',
  'CSC_INSTALLER_LINK',
  'CSC_INSTALLER_KEY_PASSWORD',
  'CSC_NAME',
  'CSC_KEYCHAIN',
  'CSC_IDENTITY_AUTO_DISCOVERY',
  'WIN_CSC_LINK',
  'WIN_CSC_KEY_PASSWORD',
  'APPLE_ID',
  'APPLE_APP_SPECIFIC_PASSWORD',
  'APPLE_TEAM_ID',
  'APPLE_API_KEY',
  'APPLE_API_KEY_ID',
  'APPLE_API_ISSUER',
  'APPLE_KEYCHAIN',
  'APPLE_KEYCHAIN_PROFILE',
];

/**
 * Strips undefined or whitespace-only signing/notarization env vars so unset GitHub Actions
 * secrets (which expand to `""`) do not trigger `MacPackager` to treat `CSC_LINK=""` as a file path.
 * In CI on macOS without any signing credential, also disables keychain auto-discovery.
 */
export function sanitizeBuilderEnv(rawEnv = process.env, platform = process.platform) {
  const env = { ...rawEnv };

  for (const key of SIGNING_ENV_KEYS) {
    const val = env[key];
    if (val === undefined || (typeof val === 'string' && val.trim() === '')) {
      delete env[key];
    }
  }

  if (
    platform === 'darwin' &&
    env.CI === 'true' &&
    !env.CSC_LINK &&
    !env.CSC_NAME &&
    env.CSC_IDENTITY_AUTO_DISCOVERY === undefined
  ) {
    env.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
  }

  return env;
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(__filename) === realpathSync(resolve(process.argv[1]));
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  const env = sanitizeBuilderEnv(process.env, process.platform);
  const forwardedArgs = process.argv.slice(2);
  const electronBuilderCli = resolve(desktopRoot, 'node_modules', 'electron-builder', 'cli.js');

  let commandToSpawn;
  let argsToSpawn;
  let useShell = false;

  if (existsSync(electronBuilderCli)) {
    commandToSpawn = process.execPath;
    argsToSpawn = [electronBuilderCli, ...forwardedArgs];
    useShell = false;
  } else {
    const binName = process.platform === 'win32' ? 'electron-builder.cmd' : 'electron-builder';
    commandToSpawn = resolve(desktopRoot, 'node_modules', '.bin', binName);
    argsToSpawn = forwardedArgs;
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
}
