import { afterEach, describe, expect, it } from 'vitest';
import { EXAMPLE_CONTRACT_SESSION_ID } from './example.ts';
import { deferred, startTestApp, waitFor, type TestApp } from './test-utils.ts';

// Stop acknowledgement is durable and broadcast before an unresponsive adapter settles. Fake providers only.
const apps: TestApp[] = [];
const boot = async (options: Parameters<typeof startTestApp>[0] = {}) => { const t = await startTestApp(options); apps.push(t); return t; };
afterEach(async () => { while (apps.length) await apps.pop()!.cleanup(); });

const sid = EXAMPLE_CONTRACT_SESSION_ID;
const stopEvents = (t: TestApp, runId: string) => t.app.store.listEvents().filter((event) => event.type === 'session.run.stop-requested' && event.payload.runId === runId);

describe('stop request acknowledgement', () => {
  it('persists stopRequestedAt and broadcasts session.run.stop-requested before the adapter settles', async () => {
    const t = await boot({ runtime: { abortGraceMs: 5_000 } });
    const gate = deferred();
    t.fake.script = async () => { await gate.promise; };
    await t.api('POST', `/api/sessions/${sid}/messages`, { content: 'first' });
    await waitFor(() => t.fake.runs.length === 1);
    const run = t.app.store.activeRuns().find((item) => item.sessionId === sid)!;
    expect(run.stopRequestedAt).toBeUndefined();

    const response = await t.api('POST', `/api/sessions/${sid}/interrupt`);
    expect(response.status).toBe(200);
    expect(response.json).toEqual({ ok: true, stopRequestedAt: expect.any(String) });

    // The provider promise is still open, but the durable run and event exist already.
    const stored = t.app.store.getRun(run.id)!;
    expect(stored).toMatchObject({ status: 'running', stopRequestedAt: response.json.stopRequestedAt });
    expect(t.app.runtime.isActive(sid)).toBe(true);
    const [event] = stopEvents(t, run.id);
    expect(event).toMatchObject({ sessionId: sid, payload: { runId: run.id, provider: 'codex', stopRequestedAt: response.json.stopRequestedAt } });

    // A repeated Stop keeps the first acknowledgement and does not duplicate the event.
    const again = await t.api('POST', `/api/sessions/${sid}/interrupt`);
    expect(again.json.stopRequestedAt).toBe(response.json.stopRequestedAt);
    expect(stopEvents(t, run.id)).toHaveLength(1);

    gate.resolve();
    await waitFor(() => t.app.runtime.activeCount() === 0);
  });

  it('returns null when no live run accepted the stop', async () => {
    const t = await boot();
    const response = await t.api('POST', `/api/sessions/${sid}/interrupt`);
    expect(response.json).toEqual({ ok: true, stopRequestedAt: null });
  });
});
