import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { BACKEND_FORCE_KILL_MS, BACKEND_SHUTDOWN_MESSAGE, shutdownBackend } from './backend-shutdown.mjs';

/**
 * A stand-in for a spawned backend. `exitOn` lists the requests that make it exit: an IPC message (`'ipc'`) or a
 * signal name. Anything else is recorded and ignored.
 */
function fakeChild({ connected = true, exitOn = [], sendError = null } = {}) {
  const child = new EventEmitter();
  Object.assign(child, { exitCode: null, signalCode: null, connected, sent: [], signals: [] });
  const exit = (code, signal) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.exitCode = code; child.signalCode = signal;
    child.emit('exit', code, signal);
  };
  child.send = (message, callback) => {
    child.sent.push(message);
    setImmediate(() => {
      callback?.(sendError);
      if (!sendError && exitOn.includes('ipc')) exit(0, null);
    });
    return true;
  };
  child.kill = signal => {
    child.signals.push(signal);
    if (exitOn.includes(signal) || signal === 'SIGKILL') exit(null, signal);
    return true;
  };
  return child;
}

test('sends an IPC stop request and resolves once the backend exits gracefully', async () => {
  const child = fakeChild({ exitOn: ['ipc'] });
  const result = await shutdownBackend(child, { forceKillMs: 1000 });
  assert.deepEqual(result, { method: 'ipc', forced: false });
  assert.deepEqual(child.sent, [{ type: BACKEND_SHUTDOWN_MESSAGE }]);
  assert.deepEqual(child.signals, []);
});

test('falls back to SIGTERM when there is no IPC channel', async () => {
  const child = fakeChild({ connected: false, exitOn: ['SIGTERM'] });
  const result = await shutdownBackend(child, { forceKillMs: 1000 });
  assert.deepEqual(result, { method: 'signal', forced: false });
  assert.deepEqual(child.sent, []);
  assert.deepEqual(child.signals, ['SIGTERM']);
});

test('falls back to SIGTERM when the IPC send fails', async () => {
  const child = fakeChild({ exitOn: ['SIGTERM'], sendError: new Error('channel closed') });
  const result = await shutdownBackend(child, { forceKillMs: 1000 });
  assert.deepEqual(result, { method: 'signal', forced: false });
  assert.deepEqual(child.sent, [{ type: BACKEND_SHUTDOWN_MESSAGE }]);
  assert.deepEqual(child.signals, ['SIGTERM']);
});

test('falls back to SIGTERM when the IPC send throws synchronously', async () => {
  const child = fakeChild({ exitOn: ['SIGTERM'] });
  child.send = () => { throw new Error('channel closed'); };
  const result = await shutdownBackend(child, { forceKillMs: 1000 });
  assert.deepEqual(result, { method: 'signal', forced: false });
  assert.deepEqual(child.signals, ['SIGTERM']);
});

test('kills with SIGKILL when the backend never exits after the timeout', async () => {
  const child = fakeChild({ exitOn: [] });
  const result = await shutdownBackend(child, { forceKillMs: 20 });
  assert.deepEqual(result, { method: 'ipc', forced: true });
  assert.deepEqual(child.signals, ['SIGKILL']);
});

test('does not send SIGKILL after a graceful exit', async () => {
  const child = fakeChild({ exitOn: ['ipc'] });
  await shutdownBackend(child, { forceKillMs: 20 });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.deepEqual(child.signals, []);
});

test('does nothing when the backend already exited', async () => {
  const child = fakeChild();
  child.exitCode = 0;
  const result = await shutdownBackend(child, { forceKillMs: 20 });
  assert.deepEqual(result, { method: 'already-exited', forced: false });
  assert.deepEqual(child.sent, []);
  assert.deepEqual(child.signals, []);
});

test('treats a signal-terminated backend as already exited', async () => {
  const child = fakeChild();
  child.signalCode = 'SIGKILL';
  const result = await shutdownBackend(child, { forceKillMs: 20 });
  assert.equal(result.method, 'already-exited');
  assert.deepEqual(child.signals, []);
});

test('the default force-kill window stays above the backend 35 s force-exit', () => {
  assert.equal(BACKEND_FORCE_KILL_MS, 38_000);
  assert.ok(BACKEND_FORCE_KILL_MS > 35_000);
});
