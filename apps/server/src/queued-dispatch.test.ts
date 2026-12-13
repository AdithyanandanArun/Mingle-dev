import { afterEach, describe, expect, it, vi } from 'vitest';
import { EXAMPLE_CONTRACT_SESSION_ID } from './example.ts';
import { deferred, startTestApp, tmpDir, waitFor, type TestApp } from './test-utils.ts';

// Send now keeps the queued prompt durable until its replacement run is inserted (issue #1). Fake providers only.
const apps: TestApp[] = [];
const boot = async (options: Parameters<typeof startTestApp>[0] = {}) => { const t = await startTestApp(options); apps.push(t); return t; };
afterEach(async () => { while (apps.length) await apps.pop()!.cleanup(); });

const sid = EXAMPLE_CONTRACT_SESSION_ID;
const sessionStatus = async (t: TestApp) => (await t.api('GET', '/api/bootstrap')).json.sessions.find((s: any) => s.id === sid)?.status;
const queueOf = (t: TestApp) => t.app.store.listQueuedMessages(sid);
const userMessagesWith = (t: TestApp, content: string) => t.app.store.listMessages(sid).filter((m) => m.role === 'user' && m.content === content);
const hasEvent = (t: TestApp, type: string) => t.app.store.listEvents().some((event: any) => event.sessionId === sid && event.type === type);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Starts one provider run that stays open until `gate` resolves, so later queue actions happen while it is still stopping. */
async function startBlockedRun(t: TestApp) {
  const gate = deferred();
  t.fake.script = async () => { await gate.promise; };
  await t.api('POST', `/api/sessions/${sid}/messages`, { content: 'first' });
  await waitFor(() => t.fake.runs.length === 1);
  return gate;
}

describe('send-now durability', () => {
  it('keeps the prompt and its attachments queued, marked dispatching, until the replacement run is inserted', async () => {
    const t = await boot({ runtime: { abortGraceMs: 40 } });
    const gate = await startBlockedRun(t);
    const upload = await t.upload(`/api/sessions/${sid}/attachments`, Buffer.from('send-now file'), 'send-now.txt');
    const queued = await t.api('POST', `/api/sessions/${sid}/messages`, { content: 'with file', attachmentIds: [upload.json.id] });
    const queuedId = queued.json.queued.id as string;

    const sent = await t.api('POST', `/api/sessions/${sid}/queue/${queuedId}/send-now`);
    expect(sent.status).toBe(202);
    // Right after the 202 the prompt is still durable in the queue; nothing has been deleted yet.
    expect(queueOf(t)).toEqual([expect.objectContaining({ id: queuedId, content: 'with file', dispatching: true })]);
    expect(t.app.attachments.forOwner('message', queuedId)).toHaveLength(1);

    await waitFor(async () => (await sessionStatus(t)) === 'interrupted');
    await pause(80);
    expect(t.fake.runs).toHaveLength(1);
    expect(queueOf(t)).toEqual([expect.objectContaining({ id: queuedId, dispatching: true })]);

    gate.resolve();
    await waitFor(() => t.fake.runs.length === 2);
    await waitFor(() => queueOf(t).length === 0);
    const [started] = userMessagesWith(t, 'with file');
    expect(userMessagesWith(t, 'with file')).toHaveLength(1);
    expect(started).toMatchObject({ role: 'user', runId: expect.any(String) });
    expect(t.app.attachments.forOwner('message', started!.id)).toHaveLength(1);
    expect(t.app.attachments.forOwner('message', queuedId)).toHaveLength(0);
    expect(t.fake.runs[1]?.attachments).toMatchObject([{ name: 'send-now.txt' }]);
  });

  it('starts the dispatching prompt before older queued prompts and leaves the older one queued', async () => {
    const t = await boot({ runtime: { abortGraceMs: 40 } });
    const gate = await startBlockedRun(t);
    await t.api('POST', `/api/sessions/${sid}/messages`, { content: 'older' });
    const newer = await t.api('POST', `/api/sessions/${sid}/messages`, { content: 'newer' });
    const hold = deferred();
    t.fake.script = async () => { await hold.promise; };
    await t.api('POST', `/api/sessions/${sid}/queue/${newer.json.queued.id}/send-now`);
    gate.resolve();
    await waitFor(() => t.fake.runs.length === 2);
    expect(userMessagesWith(t, 'newer')).toHaveLength(1);
    expect(userMessagesWith(t, 'older')).toHaveLength(0);
    expect(queueOf(t).map((item) => item.content)).toEqual(['older']);
    hold.resolve();
  });

  it('releases a failed send-now start to the front exactly once, then lets a later send-now retry it', async () => {
    const t = await boot({ runtime: { abortGraceMs: 40 } });
    const gate = await startBlockedRun(t);
    const upload = await t.upload(`/api/sessions/${sid}/attachments`, Buffer.from('retry file'), 'retry.txt');
    const queued = await t.api('POST', `/api/sessions/${sid}/messages`, { content: 'retry me', attachmentIds: [upload.json.id] });
    const queuedId = queued.json.queued.id as string;
    // Every start attempt fails inside the run transaction, after the queue row was consumed in it.
    const transfer = vi.spyOn(t.app.attachments, 'transferQueuedToMessage').mockImplementation(() => { throw new Error('transfer failed'); });

    await t.api('POST', `/api/sessions/${sid}/queue/${queuedId}/send-now`);
    gate.resolve();
    await waitFor(() => hasEvent(t, 'session.queue.start-failed'));
    expect(queueOf(t)).toEqual([expect.objectContaining({ id: queuedId, content: 'retry me' })]);
    expect(queueOf(t)[0]).not.toHaveProperty('dispatching');
    expect(t.fake.runs).toHaveLength(1);
    expect(userMessagesWith(t, 'retry me')).toHaveLength(0);
    expect(t.app.attachments.forOwner('message', queuedId)).toHaveLength(1);

    transfer.mockRestore();
    expect((await t.api('POST', `/api/sessions/${sid}/queue/${queuedId}/send-now`)).status).toBe(202);
    await waitFor(() => t.fake.runs.length === 2);
    await waitFor(() => queueOf(t).length === 0);
    expect(userMessagesWith(t, 'retry me')).toHaveLength(1);
  });

  it('rejects edit, delete and a repeated send-now while the prompt is dispatching', async () => {
    const t = await boot({ runtime: { abortGraceMs: 40 } });
    const gate = await startBlockedRun(t);
    const queued = await t.api('POST', `/api/sessions/${sid}/messages`, { content: 'locked' });
    const queuedId = queued.json.queued.id as string;
    expect((await t.api('POST', `/api/sessions/${sid}/queue/${queuedId}/send-now`)).status).toBe(202);

    const edit = await t.api('PATCH', `/api/sessions/${sid}/queue/${queuedId}`, { content: 'changed' });
    expect(edit.status).toBe(409);
    expect(edit.json.error).toMatch(/being sent/);
    const remove = await t.api('DELETE', `/api/sessions/${sid}/queue/${queuedId}`);
    expect(remove.status).toBe(409);
    expect(remove.json.error).toMatch(/being sent/);
    const again = await t.api('POST', `/api/sessions/${sid}/queue/${queuedId}/send-now`);
    expect(again.status).toBe(409);
    expect(queueOf(t)).toEqual([expect.objectContaining({ id: queuedId, content: 'locked', dispatching: true })]);

    gate.resolve();
    await waitFor(() => t.fake.runs.length === 2);
    await waitFor(() => queueOf(t).length === 0);
  });

  it('exposes dispatching on the queue API so clients can show it', async () => {
    const t = await boot({ runtime: { abortGraceMs: 40 } });
    const gate = await startBlockedRun(t);
    const queued = await t.api('POST', `/api/sessions/${sid}/messages`, { content: 'visible' });
    await t.api('POST', `/api/sessions/${sid}/queue/${queued.json.queued.id}/send-now`);
    const listed = await t.api('GET', `/api/sessions/${sid}/queue`);
    expect(listed.json).toEqual([expect.objectContaining({ id: queued.json.queued.id, dispatching: true })]);
    gate.resolve();
    await waitFor(() => t.fake.runs.length === 2);
  });
});

describe('queue drain and start consumption', () => {
  it('removes a drained queue row only together with the run it starts', async () => {
    const t = await boot();
    const gate = await startBlockedRun(t);
    const upload = await t.upload(`/api/sessions/${sid}/attachments`, Buffer.from('drain file'), 'drain.txt');
    const queued = await t.api('POST', `/api/sessions/${sid}/messages`, { content: 'drain me', attachmentIds: [upload.json.id] });
    const queuedId = queued.json.queued.id as string;
    const transfer = vi.spyOn(t.app.attachments, 'transferQueuedToMessage').mockImplementationOnce(() => { throw new Error('transfer failed'); });

    gate.resolve();
    await waitFor(() => hasEvent(t, 'session.queue.start-failed'));
    expect(transfer).toHaveBeenCalledTimes(1);
    expect(queueOf(t)).toEqual([expect.objectContaining({ id: queuedId, content: 'drain me' })]);
    expect(queueOf(t)[0]).not.toHaveProperty('dispatching');
    expect(t.fake.runs).toHaveLength(1);
    expect(userMessagesWith(t, 'drain me')).toHaveLength(0);
    expect(t.app.attachments.forOwner('message', queuedId)).toHaveLength(1);

    transfer.mockRestore();
    expect(t.app.runtime.drainQueued(sid)).toBe(true);
    await waitFor(() => t.fake.runs.length === 2);
    expect(queueOf(t)).toHaveLength(0);
    expect(userMessagesWith(t, 'drain me')).toHaveLength(1);
  });

  it('makes a second start for an already consumed queue row conflict without creating another run', async () => {
    const t = await boot();
    t.app.store.enqueueMessage({ id: 'queued-once', sessionId: sid, content: 'once only', intent: 'normal', skills: [], attachmentIds: [], contextRefs: [] });
    t.app.runtime.start(sid, 'once only', { consumeQueuedMessageId: 'queued-once' });
    await waitFor(() => t.fake.runs.length === 1 && !t.app.runtime.isActive(sid));
    expect(queueOf(t)).toHaveLength(0);

    expect(() => t.app.runtime.start(sid, 'once only', { consumeQueuedMessageId: 'queued-once' })).toThrow(/already started or changed/);
    expect(t.fake.runs).toHaveLength(1);
    expect(userMessagesWith(t, 'once only')).toHaveLength(1);
  });
});

describe('restart while a prompt is dispatching', () => {
  it('restores the dispatching prompt to the front of the queue, unmarked, with its attachments', async () => {
    const dataDir = tmpDir('mingle-queue-restart-');
    const before = await startTestApp({ dataDir, keepData: true, runtime: { abortGraceMs: 40 } });
    const gate = deferred();
    before.fake.script = async () => { await gate.promise; };
    await before.api('POST', `/api/sessions/${sid}/messages`, { content: 'first' });
    await waitFor(() => before.fake.runs.length === 1);
    await before.api('POST', `/api/sessions/${sid}/messages`, { content: 'earlier queued' });
    const upload = await before.upload(`/api/sessions/${sid}/attachments`, Buffer.from('restart file'), 'restart.txt');
    const urgent = await before.api('POST', `/api/sessions/${sid}/messages`, { content: 'urgent', attachmentIds: [upload.json.id] });
    const urgentId = urgent.json.queued.id as string;
    expect((await before.api('POST', `/api/sessions/${sid}/queue/${urgentId}/send-now`)).status).toBe(202);
    // The host stops while the old run is still stopping: the replacement run was never inserted.
    expect(queueOf(before).find((item) => item.id === urgentId)).toMatchObject({ dispatching: true });
    await before.app.close();

    const after = await boot({ dataDir });
    expect(queueOf(after).map((item) => item.content)).toEqual(['urgent', 'earlier queued']);
    expect(queueOf(after)[0]).toMatchObject({ id: urgentId, attachmentIds: [expect.any(String)] });
    expect(queueOf(after)[0]).not.toHaveProperty('dispatching');
    expect(after.app.attachments.forOwner('message', urgentId)).toHaveLength(1);
    expect(userMessagesWith(after, 'urgent')).toHaveLength(0);
    expect(after.fake.runs).toHaveLength(0);
  });
});
