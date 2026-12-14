import type { EventEmitter } from 'node:events';

/** IPC message the Electron parent sends to ask this runtime to stop in an orderly way. */
export const SHUTDOWN_IPC_MESSAGE = 'mingle.shutdown';

/**
 * Stops the runtime when its parent asks for it. Applies only to a process started with an IPC channel, which is
 * the desktop-managed runtime. Two triggers are wired: an explicit shutdown message, and the channel closing, which
 * means the desktop died and no one is left to supervise the runs this process is executing.
 *
 * `stop` is called at most once, so a desktop that sends the request and then dies (message, then disconnect) starts
 * one shutdown rather than two. Returns false when the process has no IPC channel, so a standalone or dev runtime is
 * unaffected.
 */
export function stopWhenParentRequests(
  proc: Pick<EventEmitter, 'on'> & { send?: unknown },
  stop: (reason: string) => void,
): boolean {
  if (typeof proc.send !== 'function') return false;
  let stopped = false;
  const request = (reason: string) => {
    if (stopped) return;
    stopped = true;
    stop(reason);
  };
  proc.on('message', (message: unknown) => {
    if (isShutdownMessage(message)) request('ipc');
  });
  proc.on('disconnect', () => request('disconnect'));
  return true;
}

function isShutdownMessage(message: unknown): boolean {
  return typeof message === 'object' && message !== null && (message as { type?: unknown }).type === SHUTDOWN_IPC_MESSAGE;
}
