/**
 * Stop request sent to the backend over its IPC channel. The backend answers it by running its orderly shutdown
 * (finalize runs, close PTYs and provider sessions) and then exiting on its own.
 */
export const BACKEND_SHUTDOWN_MESSAGE = 'mingle.shutdown';

/**
 * Time the backend gets to exit after a stop request before it is killed. Must stay above the backend's own 35 s
 * force-exit, so an orderly shutdown that is merely slow is never cut short.
 */
export const BACKEND_FORCE_KILL_MS = 38_000;

const hasExited = child => child.exitCode !== null || child.signalCode !== null;

/**
 * Asks a backend child process to stop and resolves once it has exited.
 *
 * The stop request goes over the IPC channel on every platform. On Windows `kill('SIGTERM')` is a forced
 * TerminateProcess with no chance to close anything, so SIGTERM is only used when the request cannot be delivered:
 * no channel, or the send failed. On POSIX the backend's SIGTERM handler runs the same stop path, so the channel is
 * equivalent there and keeps one code path. A child still running after `forceKillMs` gets SIGKILL.
 *
 * @returns {Promise<{ method: 'already-exited' | 'ipc' | 'signal', forced: boolean }>}
 */
export function shutdownBackend(child, { forceKillMs = BACKEND_FORCE_KILL_MS, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  if (hasExited(child)) return Promise.resolve({ method: 'already-exited', forced: false });
  return new Promise(resolve => {
    let method = 'signal';
    let forced = false;
    const forceKill = setTimer(() => {
      if (hasExited(child)) return;
      forced = true;
      child.kill('SIGKILL');
    }, forceKillMs);
    child.once('exit', () => {
      clearTimer(forceKill);
      resolve({ method, forced });
    });
    const sendSignal = () => {
      method = 'signal';
      if (!hasExited(child)) child.kill('SIGTERM');
    };
    if (!child.connected) {
      sendSignal();
      return;
    }
    method = 'ipc';
    try {
      child.send({ type: BACKEND_SHUTDOWN_MESSAGE }, error => { if (error) sendSignal(); });
    } catch {
      sendSignal();
    }
  });
}
