import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDatabase, SCHEMA_VERSION } from './db.ts';
import { EXAMPLE_CONTRACT_SESSION_ID } from './example.ts';
import { sendRequestFingerprint } from './store.ts';
import { deferred, startTestApp, waitFor, type TestApp } from './test-utils.ts';

// Client request IDs make standalone sends idempotent (issue #4). Fake providers only.
const apps: TestApp[] = [];
const boot = async (options: Parameters<typeof startTestApp>[0] = {}) => { const t = await startTestApp(options); apps.push(t); return t; };
afterEach(async () => { while (apps.length) await apps.pop()!.cleanup(); });

const sid = EXAMPLE_CONTRACT_SESSION_ID;
const send = (t: TestApp, body: Record<string, unknown>) => t.api('POST', `/api/sessions/${sid}/messages`, body);
const queueOf = (t: TestApp) => t.app.store.listQueuedMessages(sid);
const userMessagesWith = (t: TestApp, content: string) => t.app.store.listMessages(sid).filter((m) => m.role === 'user' && m.content === content);
const runCount = (t: TestApp) => t.app.store.sessionBootstrapRunsAndTools(sid).runs.length;

/** Starts one provider run that stays open until the returned gate resolves. */
async function startBlockedRun(t: TestApp) {
  const gate = deferred();
  t.fake.script = async () => { await gate.promise; };
  await send(t, { content: 'first' });
  await waitFor(() => t.fake.runs.length === 1);
  return gate;
}

describe('client request IDs on standalone sends', () => {
  it('replays a started send with the original message ID and creates no second message or run', async () => {
    const t = await boot();
    const first = await send(t, { content: 'hello once', clientRequestId: 'req-start-0001' });
    expect(first.status).toBe(202);
    await waitFor(() => !t.app.runtime.isActive(sid) && t.fake.runs.length === 1);
    const [message] = userMessagesWith(t, 'hello once');
    expect(message).toMatchObject({ clientRequestId: 'req-start-0001' });

    const replayed = await send(t, { content: 'hello once', clientRequestId: 'req-start-0001' });
    expect(replayed.status).toBe(202);
    expect(replayed.json).toEqual({ accepted: true, replayed: true, messageId: message!.id });
    expect(userMessagesWith(t, 'hello once')).toHaveLength(1);
    expect(runCount(t)).toBe(1);
    expect(t.fake.runs).toHaveLength(1);
  });

  it('replays a send while it is still queued with the same queued item', async () => {
    const t = await boot();
    const gate = await startBlockedRun(t);
    const first = await send(t, { content: 'queued once', clientRequestId: 'req-queued-0001' });
    expect(first.status).toBe(202);
    expect(first.json.queued).toMatchObject({ content: 'queued once', clientRequestId: 'req-queued-0001' });

    const replayed = await send(t, { content: 'queued once', clientRequestId: 'req-queued-0001' });
    expect(replayed.status).toBe(202);
    expect(replayed.json).toEqual({ accepted: true, replayed: true, queued: first.json.queued });
    expect(queueOf(t)).toEqual([expect.objectContaining({ id: first.json.queued.id })]);
    gate.resolve();
  });

  it('replays after the queued item started with the started message ID', async () => {
    const t = await boot();
    const gate = await startBlockedRun(t);
    const first = await send(t, { content: 'start later', clientRequestId: 'req-later-0001' });
    gate.resolve();
    await waitFor(() => queueOf(t).length === 0 && t.fake.runs.length === 2);
    const [message] = userMessagesWith(t, 'start later');
    expect(message).toMatchObject({ clientRequestId: 'req-later-0001' });

    const replayed = await send(t, { content: 'start later', clientRequestId: 'req-later-0001' });
    expect(replayed.status).toBe(202);
    expect(replayed.json).toEqual({ accepted: true, replayed: true, messageId: message!.id });
    expect(userMessagesWith(t, 'start later')).toHaveLength(1);
    expect(queueOf(t)).toHaveLength(0);
    expect(t.fake.runs).toHaveLength(2);
  });

  it.each([
    ['content', { content: 'different text' }],
    ['memory mode', { content: 'queued once', memory: 'exclude' }],
  ])('rejects a reused request ID with a different %s as a conflict', async (_label, changed) => {
    const t = await boot();
    const gate = await startBlockedRun(t);
    const first = await send(t, { content: 'queued once', clientRequestId: 'req-mismatch-01' });
    expect(first.status).toBe(202);

    const conflict = await send(t, { clientRequestId: 'req-mismatch-01', ...changed });
    expect(conflict.status).toBe(409);
    expect(conflict.json.error).toBe('This request ID was already used for a different message.');
    expect(queueOf(t)).toEqual([expect.objectContaining({ id: first.json.queued.id, content: 'queued once' })]);
    gate.resolve();
  });

  it('resolves concurrent duplicates into one queued item with both acknowledged', async () => {
    const t = await boot();
    const gate = await startBlockedRun(t);
    const [a, b] = await Promise.all([
      send(t, { content: 'burst', clientRequestId: 'req-burst-0001' }),
      send(t, { content: 'burst', clientRequestId: 'req-burst-0001' }),
    ]);
    expect([a.status, b.status]).toEqual([202, 202]);
    expect(a.json.queued.id).toBe(b.json.queued.id);
    expect(queueOf(t)).toEqual([expect.objectContaining({ id: a.json.queued.id })]);
    expect([a.json, b.json].filter((body) => body.replayed)).toHaveLength(1);
    gate.resolve();
  });

  it('resolves concurrent duplicates on an idle session into one message and one run', async () => {
    const t = await boot();
    const [a, b] = await Promise.all([
      send(t, { content: 'idle burst', clientRequestId: 'req-idle-burst1' }),
      send(t, { content: 'idle burst', clientRequestId: 'req-idle-burst1' }),
    ]);
    expect([a.status, b.status]).toEqual([202, 202]);
    expect([a.json, b.json].filter((body) => body.replayed)).toHaveLength(1);
    await waitFor(() => !t.app.runtime.isActive(sid) && t.fake.runs.length === 1);
    expect(userMessagesWith(t, 'idle burst')).toHaveLength(1);
    expect(t.fake.runs).toHaveLength(1);
  });

  it('acknowledges a unique-index race on the queue insert as a replay instead of a server error', async () => {
    const t = await boot();
    const gate = await startBlockedRun(t);
    const first = await send(t, { content: 'raced', clientRequestId: 'req-race-queue1' });
    // The first lookup misses although the row exists, so the insert hits the unique (session, client request) index.
    const lookup = vi.spyOn(t.app.store, 'findSendReplay').mockReturnValueOnce(undefined);
    const raced = await send(t, { content: 'raced', clientRequestId: 'req-race-queue1' });
    lookup.mockRestore();
    expect(raced.status).toBe(202);
    expect(raced.json).toEqual({ accepted: true, replayed: true, queued: first.json.queued });
    expect(queueOf(t)).toHaveLength(1);
    gate.resolve();
  });

  it('acknowledges a unique-index race on the start insert as a replay and starts no run', async () => {
    const t = await boot();
    const content = 'raced start';
    const existing = t.app.store.insertMessage({ sessionId: sid, role: 'user', content, clientRequest: { id: 'req-race-start1', fingerprint: sendRequestFingerprint({ content }) } });
    const lookup = vi.spyOn(t.app.store, 'findSendReplay').mockReturnValueOnce(undefined);
    const raced = await send(t, { content, clientRequestId: 'req-race-start1' });
    lookup.mockRestore();
    expect(raced.status).toBe(202);
    expect(raced.json).toEqual({ accepted: true, replayed: true, messageId: existing.id });
    expect(userMessagesWith(t, content)).toHaveLength(1);
    expect(t.fake.runs).toHaveLength(0);
  });

  it('leaves sends without a client request ID unchanged, including separate queue rows for identical text', async () => {
    const t = await boot();
    const gate = await startBlockedRun(t);
    const a = await send(t, { content: 'plain' });
    const b = await send(t, { content: 'plain' });
    expect(a.json.queued).not.toHaveProperty('clientRequestId');
    expect(b.json).toEqual({ accepted: true, queued: expect.objectContaining({ content: 'plain' }) });
    expect(queueOf(t)).toHaveLength(2);
    expect(queueOf(t).every((item) => !('clientRequestId' in item))).toBe(true);
    gate.resolve();
  });

  it('rejects a malformed request ID before any state changes', async () => {
    const t = await boot();
    const short = await send(t, { content: 'short id', clientRequestId: 'short' });
    const spaced = await send(t, { content: 'spaced id', clientRequestId: 'has space here' });
    expect(short.status).toBe(400);
    expect(spaced.status).toBe(400);
    expect(userMessagesWith(t, 'short id')).toHaveLength(0);
    expect(t.fake.runs).toHaveLength(0);
  });
});

describe('client request acknowledgments and keyed steering', () => {
  /** Makes the example session a steerable Codex session. Steer calls are recorded; each waits on the returned gate. */
  async function runningCodexTurn(t: TestApp) {
    const steers: string[] = [];
    const steerGate = deferred();
    const detect = t.fake.detectProviders.bind(t.fake);
    t.fake.detectProviders = async (settings) => (await detect(settings)).map((info) => info.id === 'codex' ? { ...info, available: true, reason: null } : info);
    const create = t.fake.createAdapter.bind(t.fake);
    t.fake.createAdapter = (provider) => ({ ...create(provider), ...(provider === 'codex' ? { isSteerable: () => true, steer: async (content: string) => { steers.push(content); await steerGate.promise; } } : {}) });
    await t.api('POST', '/api/providers/refresh', {});
    expect((await t.api('PATCH', `/api/sessions/${sid}`, { provider: 'codex', model: 'gpt-6.1-sol' })).status).toBe(200);
    const turnGate = deferred();
    t.fake.script = async () => { await turnGate.promise; };
    await send(t, { content: 'first' });
    await waitFor(() => t.app.runtime.isSteerable(sid));
    return { steers, steerGate, turnGate };
  }

  it('steers a running Codex turn for a keyed send and replays it with the steered message ID', async () => {
    const t = await boot();
    const { steers, steerGate, turnGate } = await runningCodexTurn(t);
    steerGate.resolve();
    const steered = await send(t, { content: 'focus on tests', clientRequestId: 'req-steer-0001' });
    expect(steered.status).toBe(202);
    const [message] = userMessagesWith(t, 'focus on tests');
    expect(message).toMatchObject({ clientRequestId: 'req-steer-0001', kind: 'steered' });
    expect(steered.json).toEqual({ accepted: true, steered: true, messageId: message!.id });

    const replayed = await send(t, { content: 'focus on tests', clientRequestId: 'req-steer-0001' });
    expect(replayed.status).toBe(202);
    expect(replayed.json).toEqual({ accepted: true, replayed: true, messageId: message!.id, steered: true });
    expect(steers).toEqual(['focus on tests']);
    expect(userMessagesWith(t, 'focus on tests')).toHaveLength(1);
    expect(queueOf(t)).toHaveLength(0);
    turnGate.resolve();
  });

  it('preserves selected file and quote context on a native steer', async () => {
    const t = await boot();
    const { steers, steerGate, turnGate } = await runningCodexTurn(t);
    try {
      const session = t.app.store.getSession(sid)!;
      writeFileSync(join(session.worktreePath, 'steering-notes.txt'), 'Selected file contents');
      const source = t.app.store.insertMessage({ sessionId: sid, role: 'assistant', content: 'Earlier assistant answer' });
      const contextRefs = [
        { kind: 'file', sourceSessionId: sid, path: 'steering-notes.txt' },
        { kind: 'quote', sourceSessionId: sid, sourceMessageId: source.id, excerpt: source.content },
      ];
      steerGate.resolve();
      const rejected = await send(t, {
        content: 'reject unrelated context',
        contextRefs: [{ ...contextRefs[0], sourceSessionId: 'another-session' }],
      });
      expect(rejected.status).toBe(400);
      expect(steers).toHaveLength(0);
      const sent = await send(t, { content: 'use these references', contextRefs });
      expect(sent.json).toMatchObject({ accepted: true, steered: true });
      expect(steers).toHaveLength(1);
      expect(steers[0]).toContain('Selected file contents');
      expect(steers[0]).toContain(source.content);
      expect(userMessagesWith(t, 'use these references')[0]).toMatchObject({ contextRefs, kind: 'steered' });
    } finally {
      turnGate.resolve();
    }
  });

  it('dispatches the fallback when the turn ends before steering is declined', async () => {
    const t = await boot();
    const { steers, steerGate, turnGate } = await runningCodexTurn(t);
    const sending = send(t, { content: 'continue after the turn', clientRequestId: 'req-steer-race' });
    try {
      await waitFor(() => steers.length === 1);
      turnGate.resolve();
      await waitFor(() => !t.app.runtime.isActive(sid));
      steerGate.reject(new Error('Turn already ended'));
      expect((await sending).status).toBe(202);
      await waitFor(() => t.fake.runs.length === 2);
      expect(queueOf(t)).toHaveLength(0);
      expect(userMessagesWith(t, 'continue after the turn')).toHaveLength(1);
    } finally {
      turnGate.resolve();
      steerGate.reject(new Error('Test finished'));
      await sending;
    }
  });

  it('steers the provider exactly once when concurrent duplicates of a keyed steer arrive together', async () => {
    const t = await boot();
    const { steers, steerGate, turnGate } = await runningCodexTurn(t);
    const burst = Promise.all([
      send(t, { content: 'once only', clientRequestId: 'req-steer-burst1' }),
      send(t, { content: 'once only', clientRequestId: 'req-steer-burst1' }),
    ]);
    await waitFor(() => steers.length === 1);
    // Holds the first steer open long enough for the duplicate to reach the in-flight wait.
    await new Promise((resolve) => setTimeout(resolve, 30));
    steerGate.resolve();
    const [a, b] = await burst;
    expect([a.status, b.status]).toEqual([202, 202]);
    expect(steers).toEqual(['once only']);
    expect(userMessagesWith(t, 'once only')).toHaveLength(1);
    expect([a.json, b.json].filter((body) => body.replayed)).toHaveLength(1);
    expect(a.json.messageId).toBeTruthy();
    expect(b.json.messageId).toBe(a.json.messageId);
    turnGate.resolve();
  });

  it('acknowledges a fresh keyed start with the ID of the user message it created', async () => {
    const t = await boot();
    const first = await send(t, { content: 'hello with id', clientRequestId: 'req-ack-start1' });
    expect(first.status).toBe(202);
    const [message] = userMessagesWith(t, 'hello with id');
    expect(first.json).toEqual({ accepted: true, messageId: message!.id });
    await waitFor(() => !t.app.runtime.isActive(sid) && t.fake.runs.length === 1);
  });
});

// Migration 39 added these columns; migration 40 (group message fingerprints) was appended later, so the test
// rewinds explicitly to the schema just before 39 instead of assuming the client request IDs are the last migration.
const CLIENT_REQUEST_ID_MIGRATION = 39;

describe('client request ID migration', () => {
  it('adds the nullable columns and unique indexes to an upgraded database', () => {
    const directory = mkdtempSync(join(tmpdir(), 'mingle-send-idempotency-'));
    const file = join(directory, 'state.sqlite');
    try {
      const before = openDatabase(file);
      // Remove exactly the additive objects and rewind to the schema before them.
      before.exec(`DROP INDEX IF EXISTS messages_client_request;
        DROP INDEX IF EXISTS queued_messages_client_request;
        ALTER TABLE messages DROP COLUMN client_request_fingerprint;
        ALTER TABLE messages DROP COLUMN client_request_id;
        ALTER TABLE queued_messages DROP COLUMN client_request_id;
        PRAGMA user_version = ${CLIENT_REQUEST_ID_MIGRATION - 1};`);
      before.close();

      const upgraded = openDatabase(file);
      try {
        expect(upgraded.prepare('PRAGMA user_version').get()).toEqual({ user_version: SCHEMA_VERSION });
        for (const table of ['messages', 'queued_messages']) {
          const columns = upgraded.prepare(`PRAGMA table_info(${table})`).all() as { name: string; notnull: number }[];
          expect(columns).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'client_request_id', notnull: 0 })]));
        }
        const indexes = upgraded.prepare("SELECT name, sql FROM sqlite_master WHERE type='index' AND name IN ('messages_client_request','queued_messages_client_request')").all() as { name: string; sql: string }[];
        expect(indexes.map((index) => index.name).sort()).toEqual(['messages_client_request', 'queued_messages_client_request']);
        for (const index of indexes) expect(index.sql).toMatch(/UNIQUE INDEX.*\(session_id, client_request_id\) WHERE client_request_id IS NOT NULL/);

      } finally { upgraded.close(); }

      const reopened = openDatabase(file);
      try { expect(reopened.prepare('PRAGMA user_version').get()).toEqual({ user_version: SCHEMA_VERSION }); }
      finally { reopened.close(); }
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});
