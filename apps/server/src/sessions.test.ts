import { afterEach, describe, expect, it } from 'vitest';
import { EXAMPLE_CLIENT_SESSION_ID, EXAMPLE_CONTRACT_SESSION_ID } from './example.ts';
import { deferred, makeRepo, runGit, startTestApp, waitFor, type TestApp } from './test-utils.ts';

const apps: TestApp[] = [];
const boot = async (options: Parameters<typeof startTestApp>[0] = {}) => { const t = await startTestApp(options); apps.push(t); return t; };
afterEach(async () => { while (apps.length) await apps.pop()!.cleanup(); });

const session = async (t: TestApp, id = EXAMPLE_CONTRACT_SESSION_ID) => (await t.api('GET', '/api/bootstrap')).json.sessions.find((s: any) => s.id === id);
const messages = async (t: TestApp, id = EXAMPLE_CONTRACT_SESSION_ID) => (await t.api('GET', `/api/sessions/${id}/messages`)).json as any[];

describe('session creation', () => {
  it('names generated sessions from the first request while preserving explicitly supplied generic names', async () => {
    const { tmpDir } = await import('./test-utils.ts');
    const t = await boot({ exampleWorkspace: false });
    const project = (await t.api('POST', '/api/projects', { name: 'plain', path: tmpDir() })).json;
    const generated = (await t.api('POST', '/api/sessions', { projectId: project.id })).json;
    expect(generated.nameSource).toBe('automatic');
    await t.api('POST', `/api/sessions/${generated.id}/messages`, { content: '## Repair the Unicode café menu\nPlease retain the existing layout.' });
    expect(t.app.store.getSession(generated.id)).toMatchObject({ name: 'Repair the Unicode café menu', nameSource: 'automatic' });

    const explicit = (await t.api('POST', '/api/sessions', { projectId: project.id, name: 'Session 1' })).json;
    await t.api('POST', `/api/sessions/${explicit.id}/messages`, { content: 'Never replace my chosen title' });
    expect(t.app.store.getSession(explicit.id)).toMatchObject({ name: 'Session 1', nameSource: 'manual' });
  });

  it('never reuses a generated number after archiving or between concurrent creations', async () => {
    const { tmpDir } = await import('./test-utils.ts');
    const t = await boot({ exampleWorkspace: false });
    const project = (await t.api('POST', '/api/projects', { name: 'plain', path: tmpDir() })).json;
    const create = async () => (await t.api('POST', '/api/sessions', { projectId: project.id })).json;
    const first = await create();
    const concurrent = await Promise.all([create(), create()]);
    expect([first, ...concurrent].map((s) => s.name).sort()).toEqual(['Session 1', 'Session 2', 'Session 3']);
    t.app.store.archiveSession(first.id);
    expect((await create()).name).toBe('Session 4');
  });

  it('backfills eligible legacy placeholders without changing recency and protects a later rename', async () => {
    const t = await boot();
    const s = await session(t);
    t.app.store.db.prepare("UPDATE sessions SET name='Session 8', name_source='legacy' WHERE id=?").run(s.id);
    t.app.store.insertMessage({ sessionId: s.id, role: 'user', content: '/compact' });
    t.app.store.insertMessage({ sessionId: s.id, role: 'user', content: 'Add keyboard shortcuts for the editor' });
    const before = t.app.store.getSession(s.id)!.updatedAt;
    expect(t.app.store.backfillAutomaticSessionNames()).toEqual({ renamed: 1, examined: 1 });
    expect(t.app.store.getSession(s.id)).toMatchObject({ name: 'Add keyboard shortcuts for the editor', nameSource: 'automatic', updatedAt: before });
    t.app.store.updateSession(s.id, { name: 'Session 1' });
    expect(t.app.store.getSession(s.id)).toMatchObject({ name: 'Session 1', nameSource: 'manual' });
    expect(t.app.store.backfillAutomaticSessionNames()).toEqual({ renamed: 0, examined: 0 });
  });

  it('accepts human workflow starts and rejects generated workflow continuation text', async () => {
    const t = await boot();
    const s = await session(t);
    t.app.store.db.prepare("UPDATE sessions SET name='Session 9', name_source='pending' WHERE id=?").run(s.id);
    expect(t.app.store.nameSessionFromFirstRequest(s.id, 'Build a small release dashboard', 'workflow-start')).toBe(true);
    expect(t.app.store.nameSessionFromFirstRequest(s.id, 'Continuing toward the goal (turn 2).', 'workflow-continuation')).toBe(false);
    expect(t.app.store.getSession(s.id)?.name).toBe('Build a small release dashboard');
  });

  it('claims placeholder-looking automatic titles once and keeps empty legacy rows eligible for a later first request', async () => {
    const t = await boot();
    const s = await session(t);
    t.app.store.db.prepare("UPDATE sessions SET name='Session 4', name_source='pending' WHERE id=?").run(s.id);
    expect(t.app.store.nameSessionFromFirstRequest(s.id, 'Session 7')).toBe(true);
    expect(t.app.store.nameSessionFromFirstRequest(s.id, 'Now implement a different task')).toBe(false);
    expect(t.app.store.getSession(s.id)).toMatchObject({ name: 'Session 7', nameSource: 'automatic' });

    const otherId = 'ses_legacy_empty_test';
    const projectId = t.app.store.getSession(s.id)!.projectId;
    t.app.store.db.prepare("INSERT INTO sessions(id, project_id, name, provider, model, effort, status, policy, isolated, worktree_path, branch, created_at, updated_at, name_source) VALUES(?,?,?,'codex','gpt-6.1-sol','high','idle','supervised',0,'/tmp',NULL,datetime('now'),datetime('now'),'legacy')")
      .run(otherId, projectId, 'Session 20');
    expect(t.app.store.backfillAutomaticSessionNames()).toMatchObject({ renamed: 0, examined: 1 });
    expect(t.app.store.db.prepare('SELECT name_source FROM sessions WHERE id=?').get(otherId)).toMatchObject({ name_source: 'pending' });
    expect(t.app.store.nameSessionFromFirstRequest(otherId, 'Investigate the crash reporter')).toBe(true);
  });

  it('creates isolated worktrees and falls back to direct sessions for non-repo and unborn folders', async () => {
    const t = await boot({ exampleWorkspace: false });
    const repo = makeRepo();
    const project = (await t.api('POST', '/api/projects', { name: 'repo', path: repo })).json;
    const body = { projectId: project.id, name: 'Same name', provider: 'claude', model: 'claude-sonnet-5-5' };
    const a = (await t.api('POST', '/api/sessions', body)).json;
    const b = (await t.api('POST', '/api/sessions', body)).json;
    expect(a.worktreePath).not.toBe(b.worktreePath);
    expect(a.branch).not.toBe(b.branch);
    expect(a.branch).toMatch(/^mingle\/same-name-/);
    expect(a.worktreePath).not.toBe(project.path);
    expect(t.app.store.db.prepare('SELECT base_revision FROM session_worktree_bases WHERE session_id=?').get(a.id))
      .toMatchObject({ base_revision: runGit(a.worktreePath, 'rev-parse', 'HEAD').trim() });

    const plain = (await t.api('POST', '/api/projects', { name: 'plain', path: (await import('./test-utils.ts')).tmpDir() })).json;
    const nonRepo = await t.api('POST', '/api/sessions', { ...body, projectId: plain.id });
    expect(nonRepo.status).toBe(201);
    expect(nonRepo.json).toMatchObject({ isolated: false, worktreePath: plain.path, branch: null });
    expect((await messages(t, nonRepo.json.id)).some((message: any) => message.kind === 'info' && /Set up Git/.test(message.content))).toBe(true);
    const direct = await t.api('POST', '/api/sessions', { ...body, projectId: plain.id, isolated: false });
    expect(direct.json).toMatchObject({ isolated: false, worktreePath: plain.path, branch: null });

    const { tmpDir, runGit: runGitForUnborn } = await import('./test-utils.ts');
    const unborn = tmpDir();
    runGitForUnborn(unborn, 'init', '-q');
    const emptyProject = (await t.api('POST', '/api/projects', { name: 'unborn', path: unborn })).json;
    const res = await t.api('POST', '/api/sessions', { ...body, projectId: emptyProject.id });
    expect(res.status).toBe(201);
    expect(res.json).toMatchObject({ isolated: false, worktreePath: unborn, branch: null });
    expect((await messages(t, res.json.id)).some((message: any) => message.kind === 'info' && /no commits/.test(message.content))).toBe(true);
  });

  it('renames and archives metadata without removing the worktree', async () => {
    const t = await boot();
    const s = await session(t);
    expect((await t.api('PATCH', `/api/sessions/${s.id}`, { name: 'Renamed' })).json.name).toBe('Renamed');
    expect((await t.api('DELETE', `/api/sessions/${s.id}`)).json).toEqual({ ok: true });
    const state = (await t.api('GET', '/api/bootstrap')).json;
    expect(state.sessions.find((x: any) => x.id === s.id)).toBeUndefined();
    expect(state.tasks.find((x: any) => x.id === 'tsk_example_contract').sessionId).toBeNull();
    expect((await import('node:fs')).existsSync(s.worktreePath)).toBe(true);
    expect((await t.api('POST', `/api/sessions/${s.id}/messages`, { content: 'hi' })).status).toBe(404);
  });
});

describe('provider runs', () => {
  it('persists and drains queued messages in order after a run ends', async () => {
    const t=await boot(); const gate=deferred(); t.fake.script=async()=>{await gate.promise;};
    await t.api('POST',`/api/sessions/${EXAMPLE_CONTRACT_SESSION_ID}/messages`,{content:'first'});
    await waitFor(()=>t.fake.runs.length===1);
    const a=await t.api('POST',`/api/sessions/${EXAMPLE_CONTRACT_SESSION_ID}/messages`,{content:'second'});
    const b=await t.api('POST',`/api/sessions/${EXAMPLE_CONTRACT_SESSION_ID}/messages`,{content:'third'});
    expect(a.json.queued).toBeTruthy(); expect(b.json.queued).toBeTruthy();
    expect((await t.api('GET','/api/bootstrap')).json.queuedMessages.map((m:any)=>m.content)).toEqual(['second','third']);
    gate.resolve(); await waitFor(()=>t.fake.runs.length===3);
    expect(t.fake.runs.map((r:any)=>r.prompt)).toEqual(expect.arrayContaining(['second','third']));
  });
  it('rejects a stale queued-message edit without replacing newer queued text', async () => {
    const t = await boot(); const gate = deferred(); t.fake.script = async () => { await gate.promise; };
    const sid = EXAMPLE_CONTRACT_SESSION_ID;
    await t.api('POST', `/api/sessions/${sid}/messages`, { content: 'first' }); await waitFor(() => t.fake.runs.length === 1);
    const queued = await t.api('POST', `/api/sessions/${sid}/messages`, { content: 'original queued text' });
    const path = `/api/sessions/${sid}/queue/${queued.json.queued.id}`;
    const current = await t.api('PATCH', path, { content: 'newer queued text', expectedContent: 'original queued text' });
    expect(current.status).toBe(200);
    const stale = await t.api('PATCH', path, { content: 'stale overwrite', expectedContent: 'original queued text' });
    expect(stale.status).toBe(409);
    expect(t.app.store.listQueuedMessages(sid)[0]?.content).toBe('newer queued text');
    gate.resolve();
  });
  it('resolves queued skills into the provider run options', async () => {
    const t = await boot(); const gate = deferred(); t.fake.script = async () => { await gate.promise; };
    t.fake.catalogSkills = [{ id: 'skill:review', name: 'review', description: 'Review changes', source: 'user', enabled: true, path: '/skills/review' }];
    await t.api('POST', `/api/sessions/${EXAMPLE_CONTRACT_SESSION_ID}/messages`, { content: 'first' });
    await waitFor(() => t.fake.runs.length === 1);
    await t.api('POST', `/api/sessions/${EXAMPLE_CONTRACT_SESSION_ID}/messages`, { content: 'use review', skills: ['skill:review'] });
    gate.resolve();
    await waitFor(() => t.fake.runs.length === 2);
    expect(t.fake.runs[1]?.skills).toMatchObject([{ id: 'skill:review', enabled: true }]);
  });
  it('keeps queued attachments until drain, binds them to the run, and discards them on removal', async () => {
    const t = await boot(); const gate = deferred(); t.fake.script = async () => { await gate.promise; };
    const sid = EXAMPLE_CONTRACT_SESSION_ID;
    await t.api('POST', `/api/sessions/${sid}/messages`, { content: 'first' }); await waitFor(() => t.fake.runs.length === 1);
    const uploaded = await t.upload(`/api/sessions/${sid}/attachments`, Buffer.from('queue attachment'), 'queued.txt');
    const queued = await t.api('POST', `/api/sessions/${sid}/messages`, { content: 'with file', attachmentIds: [uploaded.json.id] });
    expect(queued.status, JSON.stringify(queued.json)).toBe(202); expect(queued.json.queued).toBeTruthy();
    expect(t.app.attachments.forOwner('message', queued.json.queued.id)).toHaveLength(1);
    gate.resolve(); await waitFor(() => t.fake.runs.length === 2);
    expect(t.fake.runs[1]?.attachments).toMatchObject([{ name: 'queued.txt' }]);
    const startedMessage = t.app.store.listMessages(sid).find((message: any) => message.role === 'user' && message.content === 'with file')!;
    expect(t.app.attachments.forOwner('message', startedMessage.id)).toHaveLength(1);

    const secondGate = deferred(); t.fake.script = async () => { await secondGate.promise; };
    await t.api('POST', `/api/sessions/${sid}/messages`, { content: 'second' }); await waitFor(() => t.fake.runs.length === 3);
    const uploaded2 = await t.upload(`/api/sessions/${sid}/attachments`, Buffer.from('remove attachment'), 'remove.txt');
    const removable = await t.api('POST', `/api/sessions/${sid}/messages`, { content: 'remove me', attachmentIds: [uploaded2.json.id] });
    expect(removable.status, JSON.stringify(removable.json)).toBe(202); expect(removable.json.queued).toBeTruthy();
    const removed = await t.api('DELETE', `/api/sessions/${sid}/queue/${removable.json.queued.id}`);
    expect(removed.status, JSON.stringify(removed.json)).toBe(200);
    expect(t.app.attachments.repo.getRow(uploaded2.json.id)).toBeUndefined();
    secondGate.resolve();
  });
  it('send-now waits for provider cleanup before starting the selected item', async () => {
    const t = await boot({ runtime: { abortGraceMs: 40 } }); const gate = deferred();
    t.fake.script = async () => { await gate.promise; };
    const sid = EXAMPLE_CONTRACT_SESSION_ID;
    await t.api('POST', `/api/sessions/${sid}/messages`, { content: 'first' }); await waitFor(() => t.fake.runs.length === 1);
    const queued = await t.api('POST', `/api/sessions/${sid}/messages`, { content: 'next' });
    await t.api('POST', `/api/sessions/${sid}/queue/${queued.json.queued.id}/send-now`);
    await waitFor(async () => (await session(t, sid)).status === 'interrupted');
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(t.fake.runs).toHaveLength(1);
    gate.resolve(); await waitFor(() => t.fake.runs.length === 2);
  });
  it('requeues a failed automatic drain at the front and records a notice', async () => {
    const t = await boot(); const gate = deferred(); const sid = EXAMPLE_CONTRACT_SESSION_ID;
    t.fake.script = async () => { await gate.promise; };
    await t.api('POST', `/api/sessions/${sid}/messages`, { content: 'first' }); await waitFor(() => t.fake.runs.length === 1);
    const first = await t.api('POST', `/api/sessions/${sid}/messages`, { content: 'drain fails' });
    const second = await t.api('POST', `/api/sessions/${sid}/messages`, { content: 'later' });
    (await import('node:fs')).rmSync((await session(t, sid)).worktreePath, { recursive: true, force: true });
    gate.resolve();
    await waitFor(() => t.app.store.listQueuedMessages(sid).length === 2);
    expect(t.app.store.listQueuedMessages(sid).map((item) => item.id)).toEqual([first.json.queued.id, second.json.queued.id]);
    await waitFor(() => t.app.store.listEvents().some((event: any) => event.sessionId === sid && event.type === 'session.queue.start-failed'));
    expect(t.app.store.listEvents().some((event: any) => event.sessionId === sid && event.type === 'session.queue.start-failed')).toBe(true);
  });
  it('falls back to queue when native steering fails', async () => {
    const t = await boot(); const gate = deferred(); t.fake.script = async () => { await gate.promise; }; t.fake.steerError = new Error('steer rejected');
    const sid = EXAMPLE_CONTRACT_SESSION_ID;
    await t.api('POST', `/api/sessions/${sid}/messages`, { content: 'first' }); await waitFor(() => t.fake.runs.length === 1);
    const response = await t.api('POST', `/api/sessions/${sid}/messages`, { content: 'please focus on errors' });
    expect(response.status).toBe(202); expect(response.json).toMatchObject({ accepted: true, queued: { content: 'please focus on errors' } });
    expect((await messages(t, sid)).filter((message) => message.kind === 'steered')).toHaveLength(0);
    gate.resolve(); await waitFor(() => t.fake.runs.length === 2);
  });
  it('delivers concurrent steering messages one at a time, in order, for any provider that supports it', async () => {
    const t = await boot(); const gate = deferred(); t.fake.script = async () => { await gate.promise; };
    const first = deferred(); const delivered: string[] = [];
    t.fake.steer = async (content) => { delivered.push(content); if (delivered.length === 1) await first.promise; };
    const sid = EXAMPLE_CONTRACT_SESSION_ID;
    await t.api('POST', `/api/sessions/${sid}/messages`, { content: 'start' }); await waitFor(() => t.app.runtime.isSteerable(sid));
    const one = t.app.runtime.steer(sid, 'one'); const two = t.app.runtime.steer(sid, 'two');
    await waitFor(() => delivered.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(delivered).toEqual(['one']);
    first.resolve();
    expect(await Promise.all([one, two])).toEqual([true, true]);
    expect((await messages(t, sid)).filter((message) => message.kind === 'steered').map((message) => message.content)).toEqual(['one', 'two']);
    gate.resolve(); await waitFor(async () => (await session(t, sid)).status === 'idle');
  });
  it('queues next-turn delivery explicitly without asking a steerable provider to steer', async () => {
    const t = await boot(); const gate = deferred(); t.fake.script = async () => { await gate.promise; }; t.fake.steerError = new Error('must not be attempted');
    const sid = EXAMPLE_CONTRACT_SESSION_ID;
    await t.api('POST', `/api/sessions/${sid}/messages`, { content: 'first' }); await waitFor(() => t.fake.runs.length === 1);
    const response = await t.api('POST', `/api/sessions/${sid}/messages`, { content: 'next turn only', queueOnly: true });
    expect(response.status).toBe(202); expect(response.json.queued.content).toBe('next turn only');
    expect(t.fake.steerCalls).toBe(0);
    gate.resolve(); await waitFor(() => t.fake.runs.length === 2);
  });
  it('streams deltas durably, finalises messages and tracks usage', async () => {
    const t = await boot();
    const gate = deferred();
    t.fake.script = async (_o, emit) => { emit({ type: 'text', text: 'Hel' }); emit({ type: 'text', text: 'lo' }); await gate.promise; emit({ type: 'text', text: '!' }); emit({ type: 'usage', inputTokens: 7, outputTokens: 3, costUsd: null }); };
    await t.api('POST', `/api/sessions/${EXAMPLE_CONTRACT_SESSION_ID}/messages`, { content: 'go' });
    // Partial text is durable before the run ends (flush interval is 20ms in tests).
    const partial = await waitFor(async () => (await messages(t)).find((m) => m.role === 'assistant' && m.content === 'Hello'));
    expect(partial.kind).toBe('streaming');
    expect((await session(t)).status).toBe('running');
    gate.resolve();
    await waitFor(async () => (await session(t)).status === 'idle');
    const final = (await messages(t)).filter((m) => m.role === 'assistant');
    expect(final).toHaveLength(1);
    expect(final[0]).toMatchObject({ content: 'Hello!' });
    expect(final[0].kind).toBeUndefined();
    expect(await session(t)).toMatchObject({ inputTokens: 7, outputTokens: 3, costUsd: null });
    expect(t.fake.runs[0]!.session.worktreePath).toBe((await session(t)).worktreePath);
  });

  it('queues concurrent sends without overlapping provider promises', async () => {
    const t = await boot();
    const gate = deferred();
    t.fake.script = async () => { if(t.fake.runs.length===1) await gate.promise; };
    const url = `/api/sessions/${EXAMPLE_CONTRACT_SESSION_ID}/messages`;
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => t.api('POST', url, { content: `msg ${i}` })));
    expect(results.filter((r) => r.status === 202)).toHaveLength(6);
    expect(results.slice(1).every((r) => Boolean(r.json.queued))).toBe(true);
    await waitFor(() => t.fake.runs.length === 1);
    expect(t.fake.runs).toHaveLength(1);
    gate.resolve();
    await waitFor(async () => t.fake.runs.length===6 && (await session(t)).status === 'idle' && t.app.runtime.activeCount() === 0);
    const next = await t.api('POST', url, { content: 'again' });
    expect(next.status).toBe(202); // allowed after completion
    await waitFor(async () => t.fake.runs.length === 7);
  }, 15000);

  it('cancels a run, keeps partial text, and settles as interrupted', async () => {
    const t = await boot();
    t.fake.script = async (o, emit) => {
      emit({ type: 'text', text: 'working…' });
      await new Promise<void>((_, reject) => o.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    };
    await t.api('POST', `/api/sessions/${EXAMPLE_CONTRACT_SESSION_ID}/messages`, { content: 'go' });
    await waitFor(async () => (await messages(t)).some((message) => message.role === 'assistant' && message.content === 'working…'));
    expect((await t.api('POST', `/api/sessions/${EXAMPLE_CONTRACT_SESSION_ID}/interrupt`)).json).toEqual({ ok: true, stopRequestedAt: expect.any(String) });
    await waitFor(async () => (await session(t)).status === 'interrupted');
    const partial = (await messages(t)).find((m) => m.role === 'assistant');
    expect(partial).toMatchObject({ content: 'working…', kind: 'partial' });
    expect((await t.api('POST', `/api/sessions/${EXAMPLE_CONTRACT_SESSION_ID}/interrupt`)).json).toEqual({ ok: true, stopRequestedAt: null }); // run already finished
    await waitFor(() => t.app.runtime.activeCount() === 0);
    expect((await t.api('POST', `/api/sessions/${EXAMPLE_CONTRACT_SESSION_ID}/messages`, { content: 'retry' })).status).toBe(202);
  });

  it('keeps an unresponsive adapter locked after declaring its visible run interrupted', async () => {
    const t = await boot();
    const cleanup = deferred();
    t.fake.script = async () => { await cleanup.promise; };
    await t.api('POST', `/api/sessions/${EXAMPLE_CONTRACT_SESSION_ID}/messages`, { content: 'go' });
    await waitFor(() => t.fake.runs.length === 1);
    await t.api('POST', `/api/sessions/${EXAMPLE_CONTRACT_SESSION_ID}/interrupt`);
    await waitFor(async () => (await session(t)).status === 'interrupted', 3000);
    expect(t.app.runtime.activeCount()).toBe(1);
    // A new message is durable but waits in the queue; the provider is never given a second writer.
    const queued = await t.api('POST', `/api/sessions/${EXAMPLE_CONTRACT_SESSION_ID}/messages`, { content: 'too soon' });
    expect(queued.status).toBe(202);
    expect(queued.json.queued).toMatchObject({ content: 'too soon' });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(t.fake.runs).toHaveLength(1);
    cleanup.resolve();
    await waitFor(() => t.fake.runs.length === 2);
    await waitFor(() => t.app.runtime.activeCount() === 0);
    expect(t.app.store.listQueuedMessages(EXAMPLE_CONTRACT_SESSION_ID)).toHaveLength(0);
    t.fake.script = async () => undefined;
    expect((await t.api('POST', `/api/sessions/${EXAMPLE_CONTRACT_SESSION_ID}/messages`, { content: 'after cleanup' })).status).toBe(202);
  });

  it('cancels before provider dispatch when interrupted during run setup', async () => {
    const t = await boot();
    t.app.runtime.start(EXAMPLE_CONTRACT_SESSION_ID, 'cancel during setup');
    expect(t.app.runtime.interrupt(EXAMPLE_CONTRACT_SESSION_ID)).toBe(true);
    await waitFor(async () => (await session(t)).status === 'interrupted');
    expect(t.fake.runs).toHaveLength(0);
    await waitFor(() => t.app.runtime.activeCount() === 0);
  });

  it('records adapter failures (sync and async) with redacted errors and lets the session run again', async () => {
    const t = await boot();
    t.fake.script = async () => { throw new Error('boom sk-ant-api03-SECRETSECRETSECRET'); };
    const url = `/api/sessions/${EXAMPLE_CONTRACT_SESSION_ID}/messages`;
    const first = await t.api('POST', url, { content: 'go' });
    expect(first.status).toBe(202);
    await waitFor(async () => (await session(t)).status === 'error' && t.app.runtime.activeCount() === 0);
    const failed = await session(t);
    expect(failed.error).toContain('boom');
    expect(failed.error).not.toContain('SECRETSECRET');
    expect((await messages(t)).some((m) => m.kind === 'error')).toBe(true);
    t.fake.createAdapter = () => { throw new Error('no adapter'); };
    const second = await t.api('POST', url, { content: 'again' });
    expect(second.status).toBe(202);
    await waitFor(async () => (await session(t)).error === 'no adapter' && t.app.runtime.activeCount() === 0);
    expect((await session(t)).status).toBe('error');
  });

  it('isolates sessions: one run does not block or leak into another', async () => {
    const t = await boot();
    const gate = deferred();
    t.fake.script = async (o, emit) => { emit({ type: 'text', text: `from ${o.session.id}` }); if (o.session.id === EXAMPLE_CONTRACT_SESSION_ID) await gate.promise; };
    await t.api('POST', `/api/sessions/${EXAMPLE_CONTRACT_SESSION_ID}/messages`, { content: 'a' });
    await t.api('POST', `/api/sessions/${EXAMPLE_CLIENT_SESSION_ID}/messages`, { content: 'b' });
    await waitFor(async () => (await session(t, EXAMPLE_CLIENT_SESSION_ID)).status === 'idle');
    expect((await session(t)).status).toBe('running');
    expect((await messages(t, EXAMPLE_CLIENT_SESSION_ID)).map((m) => m.content)).toContain(`from ${EXAMPLE_CLIENT_SESSION_ID}`);
    expect((await messages(t)).map((m) => m.content)).not.toContain(`from ${EXAMPLE_CLIENT_SESSION_ID}`);
    gate.resolve();
  });

  it('refuses to start when the worktree is gone', async () => {
    const t = await boot();
    const s = await session(t);
    (await import('node:fs')).rmSync(s.worktreePath, { recursive: true, force: true });
    const res = await t.api('POST', `/api/sessions/${s.id}/messages`, { content: 'hi' });
    expect(res.status).toBe(409);
    expect(res.json.error).toMatch(/worktree/);
    expect(t.fake.runs).toHaveLength(0);
  });
});

describe('approvals', () => {
  const pending = async (t: TestApp) => (await t.api('GET', '/api/bootstrap')).json.approvals.filter((a: any) => a.status === 'pending');

  it('routes approval requests to the host and resumes the run with the decision', async () => {
    const t = await boot();
    const decisions: boolean[] = [];
    t.fake.script = async (o) => {
      decisions.push(await o.requestApproval({ tool: 'Bash', description: 'run tests', input: { command: 'pnpm test' } }));
      decisions.push(await o.requestApproval({ tool: 'Edit', description: 'edit file', input: {} }));
    };
    await t.api('POST', `/api/sessions/${EXAMPLE_CONTRACT_SESSION_ID}/messages`, { content: 'go' });
    const first = (await waitFor(async () => (await pending(t))[0]));
    expect(first).toMatchObject({ tool: 'Bash', input: { command: 'pnpm test' }, sessionId: EXAMPLE_CONTRACT_SESSION_ID });
    expect((await session(t)).status).toBe('waiting');
    expect((await t.api('POST', `/api/approvals/${first.id}`, { decision: 'approved' })).json.status).toBe('approved');
    expect((await t.api('POST', `/api/approvals/${first.id}`, { decision: 'denied' })).status).toBe(409); // already decided
    const second = await waitFor(async () => (await pending(t))[0]);
    await t.api('POST', `/api/approvals/${second.id}`, { decision: 'denied' });
    await waitFor(async () => (await session(t)).status === 'idle');
    expect(decisions).toEqual([true, false]);
  });

  it('denies pending approvals on interrupt and rejects them as stale afterwards', async () => {
    const t = await boot();
    let result: boolean | null = null;
    t.fake.script = async (o) => { result = await o.requestApproval({ tool: 'Bash', description: 'x', input: {} }); };
    await t.api('POST', `/api/sessions/${EXAMPLE_CONTRACT_SESSION_ID}/messages`, { content: 'go' });
    const approval = await waitFor(async () => (await pending(t))[0]);
    await t.api('POST', `/api/sessions/${EXAMPLE_CONTRACT_SESSION_ID}/interrupt`);
    await waitFor(async () => result === false);
    await waitFor(async () => (await session(t)).status === 'interrupted');
    const stored = (await t.api('GET', '/api/bootstrap')).json.approvals.find((a: any) => a.id === approval.id);
    expect(stored.status).toBe('denied');
    const late = await t.api('POST', `/api/approvals/${approval.id}`, { decision: 'approved' });
    expect(late.status).toBe(409);
    expect((await t.api('GET', '/api/events')).json.map((e: any) => e.type)).toContain('approval.denied');
    expect((await t.api('POST', '/api/approvals/missing', { decision: 'approved' })).status).toBe(404);
    expect((await t.api('POST', `/api/approvals/${approval.id}`, { decision: 'maybe' })).status).toBe(400);
  });

  it('answers approval requests made after cancellation with a denial', async () => {
    const t = await boot();
    let late: boolean | null = null;
    t.fake.script = async (o) => {
      await new Promise<void>((resolve) => o.signal.addEventListener('abort', () => resolve(), { once: true }));
      late = await o.requestApproval({ tool: 'Bash', description: 'late', input: {} });
    };
    await t.api('POST', `/api/sessions/${EXAMPLE_CONTRACT_SESSION_ID}/messages`, { content: 'go' });
    await waitFor(async () => t.fake.runs.length === 1);
    await t.api('POST', `/api/sessions/${EXAMPLE_CONTRACT_SESSION_ID}/interrupt`);
    await waitFor(async () => late === false);
    expect(await pending(t)).toHaveLength(0);
  });
});
