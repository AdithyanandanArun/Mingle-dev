import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { SHUTDOWN_IPC_MESSAGE, stopWhenParentRequests } from './process-shutdown.ts';

class FakeProcess extends EventEmitter {
  send?: (message: unknown) => boolean;
  constructor(withChannel: boolean) {
    super();
    if (withChannel) this.send = () => true;
  }
}

describe('stopWhenParentRequests', () => {
  it('stops on the desktop shutdown message', () => {
    const proc = new FakeProcess(true);
    const stop = vi.fn();
    expect(stopWhenParentRequests(proc as unknown as NodeJS.Process, stop)).toBe(true);
    proc.emit('message', { type: SHUTDOWN_IPC_MESSAGE });
    expect(stop).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledWith('ipc');
  });

  it('ignores other IPC messages, such as account key replies', () => {
    const proc = new FakeProcess(true);
    const stop = vi.fn();
    stopWhenParentRequests(proc as unknown as NodeJS.Process, stop);
    proc.emit('message', { type: 'mingle.account-key', requestId: 'r1' });
    proc.emit('message', { type: 'mingle.shutdown-later' });
    proc.emit('message', 'mingle.shutdown');
    proc.emit('message', null);
    proc.emit('message');
    expect(stop).not.toHaveBeenCalled();
  });

  it('stops when the IPC channel closes because the desktop died', () => {
    const proc = new FakeProcess(true);
    const stop = vi.fn();
    stopWhenParentRequests(proc as unknown as NodeJS.Process, stop);
    proc.emit('disconnect');
    expect(stop).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledWith('disconnect');
  });

  it('stops once even when the message and the disconnect both arrive', () => {
    const proc = new FakeProcess(true);
    const stop = vi.fn();
    stopWhenParentRequests(proc as unknown as NodeJS.Process, stop);
    proc.emit('message', { type: SHUTDOWN_IPC_MESSAGE });
    proc.emit('message', { type: SHUTDOWN_IPC_MESSAGE });
    proc.emit('disconnect');
    expect(stop).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledWith('ipc');
  });

  it('does nothing without an IPC channel (standalone or dev runtime)', () => {
    const proc = new FakeProcess(false);
    const stop = vi.fn();
    expect(stopWhenParentRequests(proc as unknown as NodeJS.Process, stop)).toBe(false);
    proc.emit('message', { type: SHUTDOWN_IPC_MESSAGE });
    proc.emit('disconnect');
    expect(proc.listenerCount('message')).toBe(0);
    expect(proc.listenerCount('disconnect')).toBe(0);
    expect(stop).not.toHaveBeenCalled();
  });
});
