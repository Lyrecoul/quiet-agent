import { spawn, type ChildProcess } from 'node:child_process';

/**
 * Terminates a child process and its entire process tree (POSIX process group `-pid` or Windows `taskkill /T /F`).
 */
export function killProcessTree(child: ChildProcess, sig: NodeJS.Signals): void {
  const isPosix = process.platform !== 'win32';
  // On POSIX, attempt killing the detached process group even if the leader already exited
  // so orphaned grandchildren do not linger.
  if (isPosix && child.pid) {
    try {
      process.kill(-child.pid, sig);
      return;
    } catch {
      // Group may already be gone; fall back if leader is still alive
    }
  }
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (!isPosix && child.pid) {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.unref?.();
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
