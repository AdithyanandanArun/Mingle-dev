import test from 'node:test';
import assert from 'node:assert/strict';
import { decideMainRendererRecovery, RENDERER_RELOAD_WINDOW_MS } from './renderer-crash-policy.mjs';

test('the first main-window renderer crash reloads the window', () => {
  assert.equal(decideMainRendererRecovery({ reason: 'crashed', now: 1_000, previousCrashAt: undefined }), 'reload');
  assert.equal(decideMainRendererRecovery({ reason: 'oom', now: 1_000, previousCrashAt: null }), 'reload');
});

test('a second crash within the window prompts instead of reloading', () => {
  assert.equal(RENDERER_RELOAD_WINDOW_MS, 10_000);
  assert.equal(decideMainRendererRecovery({ reason: 'crashed', now: 6_000, previousCrashAt: 1_000 }), 'prompt');
  assert.equal(decideMainRendererRecovery({ reason: 'crashed', now: 10_999, previousCrashAt: 1_000 }), 'prompt');
});

test('a crash at least 10 s after the previous one reloads again', () => {
  assert.equal(decideMainRendererRecovery({ reason: 'crashed', now: 11_000, previousCrashAt: 1_000 }), 'reload');
  assert.equal(decideMainRendererRecovery({ reason: 'killed', now: 61_000, previousCrashAt: 1_000 }), 'reload');
});

test('a clean exit never reloads or prompts', () => {
  assert.equal(decideMainRendererRecovery({ reason: 'clean-exit', now: 1_000, previousCrashAt: undefined }), 'ignore');
  assert.equal(decideMainRendererRecovery({ reason: 'clean-exit', now: 2_000, previousCrashAt: 1_500 }), 'ignore');
});

test('a crash loop reloads once, then prompts while it stays inside the window', () => {
  let previousCrashAt;
  const actions = [];
  for (const now of [0, 4_000, 9_000, 20_000, 22_000]) {
    actions.push(decideMainRendererRecovery({ reason: 'crashed', now, previousCrashAt }));
    previousCrashAt = now;
  }
  assert.deepEqual(actions, ['reload', 'prompt', 'prompt', 'reload', 'prompt']);
});
