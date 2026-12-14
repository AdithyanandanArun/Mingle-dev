import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import type { SessionPlan } from '@mingle/contracts';
import { recoverInterruptedState } from './app.ts';
import { EXAMPLE_CONTRACT_SESSION_ID } from './example.ts';
import { deferred, FakeProviders, startTestApp, tmpDir, waitFor, type TestApp } from './test-utils.ts';

// Issue #6: a resume claimed just before a process exit must not lose the automatic continuation.
const apps: TestApp[] = [];
const dataDirs: string[] = [];
async function boot(dataDir: string, options: Parameters<typeof startTestApp>[0] = {}): Promise<TestApp> {
  const testApp = await startTestApp({ dataDir, keepData: true, ...options });
  apps.push(testApp);
  return testApp;
}
async function close(testApp: TestApp): Promise<void> {
  apps.splice(apps.indexOf(testApp), 1);
  await testApp.cleanup();
}
function dataDir(): string {
  const dir = tmpDir('mingle-session-resume-recovery-');
  dataDirs.push(dir);
  return dir;
}
afterEach(async () => {
  while (apps.length) await apps.pop()!.cleanup();
  while (dataDirs.length) rmSync(dataDirs.pop()!, { recursive: true, force: true });
});

function seedActiveRun(testApp: TestApp): { runId: string } {
  const store = testApp.app.store;
  const session = store.getSession(EXAMPLE_CONTRACT_SESSION_ID)!;
  const runId = randomUUID();
  store.tx(() => {
    store.updateSession(session.id, { status: 'running', provider: 'claude', model: 'claude-sonnet-5-5', providerSessionId: null });
    const userMessage = store.insertMessage({ sessionId: session.id, role: 'user', content: 'Please implement the saved request.' });
    store.insertRun({ id: runId, sessionId: session.id, userMessageId: userMessage.id, provider: 'claude', model: 'claude-sonnet-5-5', startedAt: new Date(Date.now() - 60_000).toISOString() });
    store.recordEvent({ projectId: session.projectId, sessionId: session.id, type: 'session.run.started', summary: 'Run started', payload: { runId } });
  });
  return { runId };
}

const resumeRow = (testApp: TestApp, runId: string) =>
  testApp.app.store.db.prepare('SELECT state,attempts,claims,resumed_run_id,skipped_reason FROM session_resume_queue WHERE run_id=?').get(runId) as
    { state: string; attempts: number; claims: number; resumed_run_id: string | null; skipped_reason: string | null } | undefined;

const resumedEvents = (testApp: TestApp) => testApp.app.store.listEvents().filter((event) => event.type === 'session.run.resumed');

describe('automatic resume claim recovery', () => {
  it('requeues a claim that never inserted a run and starts exactly one continuation', async () => {
    const dir = dataDir();
    const before = await boot(dir);
    const run = seedActiveRun(before);
    recoverInterruptedState(before.app.store, () => undefined);
    expect(before.app.store.claimSessionResume(run.runId)).toBe(true);
    expect(resumeRow(before, run.runId)).toMatchObject({ state: 'starting', attempts: 1, claims: 1 });
    // The process dies here: no provider run was started for the claim.
    await close(before);

    const gate = deferred<void>();
    const fake = new FakeProviders();
    fake.script = async (_options, emit) => { await gate.promise; emit({ type: 'text', text: 'Continued from the existing files.' }); };
    const restarted = await boot(dir, { fake });
    await waitFor(() => fake.runs.length === 1, 5000, 'requeued continuation');
    expect(resumeRow(restarted, run.runId)).toMatchObject({ state: 'resumed', claims: 2 });
    expect(resumeRow(restarted, run.runId)?.resumed_run_id).toBe(restarted.app.store.activeRuns()[0]?.id);
    gate.resolve();
    await waitFor(() => restarted.app.runtime.activeCount() === 0, 5000, 'continuation completion');
    expect(fake.runs).toHaveLength(1);
    expect(restarted.app.store.listEvents().some((event) => event.type === 'session.run.resume-requeued'
      && event.payload.interruptedRunId === run.runId)).toBe(true);
  });

  it('keeps an entry resumed once its run row is inserted and never retries that entry', async () => {
    const dir = dataDir();
    const before = await boot(dir);
    const run = seedActiveRun(before);
    recoverInterruptedState(before.app.store, () => undefined);
    expect(before.app.store.claimSessionResume(run.runId)).toBe(true);
    const gate = deferred<void>();
    before.fake.script = async (_options, emit) => { await gate.promise; emit({ type: 'text', text: 'Started before the host exited.' }); };
    const resumedRunId = before.app.runtime.start(EXAMPLE_CONTRACT_SESSION_ID, 'Continue the previous task.', {
      userMessage: { content: 'Continue the previous task.', kind: 'remote-recovery' }, resumeEntryRunId: run.runId,
    });
    // The entry is durable as soon as the run row commits; the provider has not finished yet.
    expect(resumeRow(before, run.runId)).toMatchObject({ state: 'resumed', resumed_run_id: resumedRunId });
    await close(before);

    const restarted = await boot(dir);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(resumeRow(restarted, run.runId)).toMatchObject({ state: 'resumed', resumed_run_id: resumedRunId });
    // Only the continuation run itself is recovered; the interrupted request behind the original entry is not repeated.
    expect(restarted.app.store.queuedSessionResumes().map((entry) => entry.runId)).not.toContain(run.runId);
    expect(resumedEvents(restarted).some((event) => event.payload.interruptedRunId === run.runId)).toBe(false);
  });

  it('skips the entry after three claims without a run', async () => {
    const dir = dataDir();
    const app = await boot(dir);
    const run = seedActiveRun(app);
    recoverInterruptedState(app.app.store, () => undefined);

    for (let claim = 1; claim <= 3; claim++) {
      expect(app.app.store.claimSessionResume(run.runId)).toBe(true);
      const recovered = app.app.store.recoverStartingSessionResumes();
      if (claim < 3) expect(recovered[0]).toMatchObject({ outcome: 'requeued', entry: { runId: run.runId, claims: claim, state: 'queued' } });
      else expect(recovered[0]).toMatchObject({ outcome: 'claim-limit', entry: { runId: run.runId, claims: 3, state: 'skipped', skippedReason: 'resume-claim-limit' } });
    }

    expect(resumeRow(app, run.runId)).toMatchObject({ state: 'skipped', claims: 3, skipped_reason: 'resume-claim-limit' });
    expect(app.app.store.queuedSessionResumes()).toHaveLength(0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(app.fake.runs).toHaveLength(0);
  });

  it('leaves the entry starting when the run transaction throws and requeues it on the next startup', async () => {
    const dir = dataDir();
    const before = await boot(dir);
    const run = seedActiveRun(before);
    recoverInterruptedState(before.app.store, () => undefined);
    expect(before.app.store.claimSessionResume(run.runId)).toBe(true);
    const insertRun = vi.spyOn(before.app.store, 'insertRun').mockImplementationOnce(() => { throw new Error('injected run insert failure'); });
    expect(() => before.app.runtime.start(EXAMPLE_CONTRACT_SESSION_ID, 'Continue the previous task.', {
      userMessage: { content: 'Continue the previous task.', kind: 'remote-recovery' }, resumeEntryRunId: run.runId,
    })).toThrow('injected run insert failure');
    insertRun.mockRestore();
    expect(resumeRow(before, run.runId)).toMatchObject({ state: 'starting', resumed_run_id: null });
    await close(before);

    const restarted = await boot(dir);
    await waitFor(() => restarted.fake.runs.length === 1, 5000, 'recovered unstarted claim');
    expect(resumeRow(restarted, run.runId)).toMatchObject({ state: 'resumed' });
  });

  it('marks a resumed plan entry inside the run transaction', async () => {
    const dir = dataDir();
    const before = await boot(dir);
    const interrupted = seedActiveRun(before);
    const session = before.app.store.getSession(EXAMPLE_CONTRACT_SESSION_ID)!;
    const generationMessage = before.app.store.insertMessage({ sessionId: session.id, role: 'user', content: 'Plan a small implementation.' });
    const generationRunId = randomUUID();
    const now = new Date().toISOString();
    before.app.store.insertRun({ id: generationRunId, sessionId: session.id, userMessageId: generationMessage.id, provider: 'claude', model: 'claude-sonnet-5-5', startedAt: now });
    before.app.store.finishRun(generationRunId, 'completed', 100, now);
    const plan: SessionPlan = {
      id: randomUUID(), sessionId: session.id, runId: generationRunId, provider: 'claude', providerPlanId: 'native-plan',
      explanation: 'Build the requested small feature.', steps: [{ id: 'step-one', providerId: null, title: 'Implement the feature', description: 'Inspect and edit the project.', acceptanceCriteria: ['The feature works.'], dependsOn: [], status: 'pending' }],
      revision: 1, approvedRevision: 1, status: 'executing', executionRunId: interrupted.runId, createdAt: now, updatedAt: now,
    };
    before.app.store.saveSessionPlan(plan);
    await close(before);

    const gate = deferred<void>();
    const fake = new FakeProviders();
    fake.script = async (_options, emit) => { await gate.promise; emit({ type: 'text', text: 'Plan continued.' }); };
    const restarted = await boot(dir, { fake });
    await waitFor(() => fake.runs.length === 1, 5000, 'approved plan continuation');
    const row = resumeRow(restarted, interrupted.runId);
    expect(row).toMatchObject({ state: 'resumed' });
    expect(row?.resumed_run_id).toBe(restarted.app.store.activeRuns()[0]?.id);
    expect(row?.resumed_run_id).not.toBe(interrupted.runId);
    expect(fake.runs[0]?.prompt).toContain('Execute this user-approved Mingle plan');
    gate.resolve();
    await waitFor(() => restarted.app.runtime.activeCount() === 0, 5000, 'plan continuation completion');
  });
});
