import { afterEach, describe, expect, it } from 'vitest';
import { EXAMPLE_CONTRACT_SESSION_ID } from './example.ts';
import { deferred, startTestApp, waitFor, type TestApp } from './test-utils.ts';

// Bounded finalization and stop-latency measurement with disposable fake providers.
const apps: TestApp[] = [];
const boot = async (options: Parameters<typeof startTestApp>[0] = {}) => { const t = await startTestApp(options); apps.push(t); return t; };
afterEach(async () => { while (apps.length) await apps.pop()!.cleanup(); });

const sid = EXAMPLE_CONTRACT_SESSION_ID;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const runFinishedEvent = (t: TestApp, runId: string) => t.app.store.listEvents()
  .find((event) => event.type === 'session.run.interrupted' && event.payload.runId === runId);

describe('bounded stop finalization', () => {
  it('finalizes an adapter that honours abort quickly and records a small latency', async () => {
    const t = await boot({ runtime: { abortGraceMs: 2_000, abortFinalizeMs: 200 } });
    t.fake.script = async (options) => {
      await new Promise<void>((_resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    };
    await t.api('POST', `/api/sessions/${sid}/messages`, { content: 'first' });
    await waitFor(() => t.fake.runs.length === 1);
    const run = t.app.store.activeRuns().find((item) => item.sessionId === sid)!;

    const startedAt = Date.now();
    await t.api('POST', `/api/sessions/${sid}/interrupt`);
    await waitFor(() => t.app.store.getRun(run.id)?.status === 'interrupted');
    const elapsed = Date.now() - startedAt;

    const event = runFinishedEvent(t, run.id);
    expect(event?.payload).toMatchObject({ provider: 'codex', stopLatencyMs: expect.any(Number) });
    expect(event!.payload.stopLatencyMs).toBeGreaterThanOrEqual(0);
    expect(event!.payload.stopLatencyMs).toBeLessThan(200);
    expect(elapsed).toBeLessThan(200);
    await waitFor(() => t.app.runtime.activeCount() === 0);
  });

  it('finalizes an unresponsive adapter at abortFinalizeMs, keeps the session locked, and drains queued work once after release', async () => {
    const t = await boot({ runtime: { abortGraceMs: 200, abortFinalizeMs: 50 } });
    const gate = deferred();
    t.fake.script = async () => { if (t.fake.runs.length === 1) await gate.promise; };
    await t.api('POST', `/api/sessions/${sid}/messages`, { content: 'first' });
    await waitFor(() => t.fake.runs.length === 1);
    const run = t.app.store.activeRuns().find((item) => item.sessionId === sid)!;

    const startedAt = Date.now();
    await t.api('POST', `/api/sessions/${sid}/interrupt`);
    await waitFor(() => t.app.store.getRun(run.id)?.status === 'interrupted', 1_000);
    const elapsed = Date.now() - startedAt;

    // Finalized before the provider grace, yet the provider is still exiting under the existing cleanup lock.
    expect(elapsed).toBeGreaterThanOrEqual(40);
    expect(elapsed).toBeLessThan(190);
    expect(t.app.runtime.isActive(sid)).toBe(true);
    expect(t.app.runtime.isCleanupPending(sid)).toBe(true);
    expect(t.app.store.getSession(sid)?.status).toBe('interrupted');
    const event = runFinishedEvent(t, run.id);
    expect(event?.payload.stopLatencyMs).toBeGreaterThanOrEqual(40);
    expect(event!.payload.stopLatencyMs).toBeLessThan(190);

    const queued = await t.api('POST', `/api/sessions/${sid}/messages`, { content: 'queued during cleanup' });
    expect(queued.status).toBe(202);
    expect(queued.json.queued).toMatchObject({ content: 'queued during cleanup' });
    await pause(80);
    expect(t.fake.runs).toHaveLength(1); // no second writer while the provider is still exiting

    gate.resolve();
    await waitFor(() => t.fake.runs.length === 2);
    await waitFor(() => t.app.runtime.activeCount() === 0);
    expect(t.fake.runs[1]?.prompt).toContain('queued during cleanup');
    expect(t.app.store.listQueuedMessages(sid)).toHaveLength(0);
  });

  it('finalizes a stop during an approval wait and records the latency', async () => {
    const t = await boot({ runtime: { abortGraceMs: 2_000, abortFinalizeMs: 200 } });
    t.fake.script = async (options) => { await options.requestApproval({ tool: 'Bash', description: 'run tests', input: { command: 'pnpm test' } }); };
    await t.api('POST', `/api/sessions/${sid}/messages`, { content: 'go' });
    await waitFor(() => t.app.store.bootstrapApprovals(50).some((approval) => approval.sessionId === sid && approval.status === 'pending'));
    const run = t.app.store.activeRuns().find((item) => item.sessionId === sid)!;

    await t.api('POST', `/api/sessions/${sid}/interrupt`);
    await waitFor(() => t.app.store.getRun(run.id)?.status === 'interrupted');
    expect(runFinishedEvent(t, run.id)?.payload).toMatchObject({ provider: 'codex', stopLatencyMs: expect.any(Number) });
    expect(t.app.store.bootstrapApprovals(50).filter((approval) => approval.sessionId === sid && approval.status === 'pending')).toHaveLength(0);
  });

  it('finalizes a stop during streaming and keeps the partial assistant text', async () => {
    const t = await boot({ runtime: { abortGraceMs: 2_000, abortFinalizeMs: 200 } });
    t.fake.script = async (options, emit) => {
      emit({ type: 'text', text: 'working…' });
      await new Promise<void>((_resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    };
    await t.api('POST', `/api/sessions/${sid}/messages`, { content: 'go' });
    await waitFor(() => t.app.store.listMessages(sid).some((message) => message.role === 'assistant' && message.content === 'working…'));
    const run = t.app.store.activeRuns().find((item) => item.sessionId === sid)!;

    await t.api('POST', `/api/sessions/${sid}/interrupt`);
    await waitFor(() => t.app.store.getRun(run.id)?.status === 'interrupted');
    expect(t.app.store.listMessages(sid).find((message) => message.role === 'assistant')).toMatchObject({ content: 'working…', kind: 'partial' });
    expect(runFinishedEvent(t, run.id)?.payload).toMatchObject({ provider: 'codex', stopLatencyMs: expect.any(Number) });
  });
});
