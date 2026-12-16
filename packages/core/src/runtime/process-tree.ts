import { spawn, type ChildProcess } from 'node:child_process';

/**
 * Terminates a child process and its entire process tree (POSIX process group `-pid` or Windows `taskkill /T /F`).
 */
export function killProcessTree(child: ChildProcess, sig: NodeJS.Signals): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const isPosix = process.platform !== 'win32';
  try {
    if (isPosix && child.pid) {
      process.kill(-child.pid, sig);
      return;
    }
    if (!isPosix && child.pid) {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', () => {
        try {
          child.kill(sig);
        } catch {
          // Ignore already-exited child
        }
      });
      return;
    }
  } catch {
    // Fallback to direct child signal
  }
  try {
    child.kill(sig);
  } catch {
    // Ignore already-exited child
  }
}
