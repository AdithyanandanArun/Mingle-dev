import type { Bootstrap } from '@mingle/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Harness shared in shape with store.scoped.test.ts (that file does not export it, so it is repeated here).
const { bootstrap, sessionSnapshot, rememberProject } = vi.hoisted(() => ({ bootstrap: vi.fn(), sessionSnapshot: vi.fn(), rememberProject: vi.fn().mockResolvedValue({}) }));
vi.mock('../lib/api', () => ({ api: { bootstrap, sessionSnapshot, rememberProject }, errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)) }));

const at = '2026-11-04T12:00:00.000Z';
type Boot = Bootstrap & { groups: NonNullable<Bootstrap['groups']> };

const session = (id: string, extra: Record<string, unknown> = {}) => ({
  id, projectId: 'p', name: id, provider: 'codex', model: 'm', effort: 'medium', status: 'idle', policy: 'supervised', isolated: false, worktreePath: '/p', branch: null,
  providerSessionId: null, createdAt: at, updatedAt: at, error: null, inputTokens: 0, outputTokens: 0, costUsd: null, pinned: false, unread: false, ...extra,
});
const message = (sessionId: string, index: number) => ({
  id: `${sessionId}-m${index}`, sessionId, role: index % 2 ? 'assistant' : 'user', content: `${sessionId} message ${index}`, createdAt: at,
});
function workspace(): Boot {
  const ids = ['a', 'b'];
  return JSON.parse(JSON.stringify({
    projects: [{ id: 'p', name: 'Example project', path: '/p', createdAt: at, isExample: false }],
    sessions: ids.map((id) => session(id)),
    messages: ids.flatMap((id) => Array.from({ length: 4 }, (_, index) => message(id, index))),
    tasks: [], events: [], approvals: [], plans: [], questions: [], queuedMessages: [], runs: [], toolCalls: [], workflows: [], delegatedSubagents: [],
    providers: [{ id: 'codex', name: 'Codex', available: true, version: '1', executable: 'codex', reason: null, models: [] }],
    settings: {}, version: 'archive-test', groups: [],
  })) as Boot;
}
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>((a) => { resolve = a; }); return { promise, resolve }; };

class FakeSocket {
  static OPEN = 1;
  static instances: FakeSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() { FakeSocket.instances.push(this); }
  send() { /* terminal traffic is not exercised here */ }
  close() { this.readyState = 3; }
}

async function startStore(boot: Boot) {
  vi.resetModules();
  FakeSocket.instances = [];
  const storage = new Map<string, string>();
  const win = Object.assign(new EventTarget(), {
    location: { search: '', protocol: 'http:', host: 'test' },
    setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
    clearTimeout: (...args: Parameters<typeof clearTimeout>) => clearTimeout(...args),
    requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
  });
  vi.stubGlobal('BroadcastChannel', undefined);
  vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) });
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', { addEventListener() { /* unused */ }, removeEventListener() { /* unused */ }, visibilityState: 'visible' });
  vi.stubGlobal('location', win.location);
  vi.stubGlobal('WebSocket', FakeSocket);
  bootstrap.mockResolvedValue(boot);
  const store = await import('./store');
  store.useMingle.getState().init();
  await vi.advanceTimersByTimeAsync(0);
  FakeSocket.instances[0]!.readyState = 1;
  return { ...store, settle: (ms = 1_200) => vi.advanceTimersByTimeAsync(ms) };
}

/** The bootstrap a server answers after `id` was archived: every row of that session is gone. */
const without = (boot: Boot, id: string): Bootstrap => ({
  ...boot,
  sessions: boot.sessions.filter((row) => row.id !== id),
  messages: boot.messages.filter((row) => row.sessionId !== id),
});

beforeEach(() => { vi.useFakeTimers(); bootstrap.mockReset(); sessionSnapshot.mockReset(); rememberProject.mockClear(); });
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('archive tombstones are scoped to requests issued before the archive', () => {
  it('shows a session and its messages again after a confirmed same-id restore within 30 s', async () => {
    const boot = workspace();
    const h = await startStore(boot);
    h.useMingle.getState().applyArchivedSessions(['a']);
    await h.settle(5_000);
    h.useMingle.getState().confirmSessionRestored('a');
    bootstrap.mockResolvedValueOnce({ ...boot, version: 'restored' });
    await h.useMingle.getState().refreshNow();

    const state = h.useMingle.getState().boot!;
    expect(state.sessions.some((row) => row.id === 'a')).toBe(true);
    expect(state.messages.filter((row) => row.sessionId === 'a').map((row) => row.id)).toEqual(['a-m0', 'a-m1', 'a-m2', 'a-m3']);
  });

  it('shows a session listed by a refresh issued after the archive, without any confirmation', async () => {
    const boot = workspace();
    const h = await startStore(boot);
    h.useMingle.getState().applyArchivedSessions(['a']);
    bootstrap.mockResolvedValueOnce({ ...boot, version: 'listed' });
    await h.useMingle.getState().refreshNow();

    const state = h.useMingle.getState().boot!;
    expect(state.sessions.some((row) => row.id === 'a')).toBe(true);
    expect(state.messages.filter((row) => row.sessionId === 'a')).toHaveLength(4);
  });

  it('hides a session and its messages from a full bootstrap issued before the archive and resolved after it', async () => {
    const boot = workspace();
    const h = await startStore(boot);
    const stale = deferred<Bootstrap>();
    bootstrap.mockReturnValueOnce(stale.promise);
    const refresh = h.useMingle.getState().refreshNow();
    await vi.advanceTimersByTimeAsync(0);
    h.useMingle.getState().applyArchivedSessions(['a']);
    stale.resolve({ ...boot, version: 'stale-before-archive' });
    await refresh;

    const state = h.useMingle.getState().boot!;
    expect(state.sessions.some((row) => row.id === 'a')).toBe(false);
    expect(state.messages.some((row) => row.sessionId === 'a')).toBe(false);
    // Only the archived session is hidden; its neighbour is untouched.
    expect(state.sessions.some((row) => row.id === 'b')).toBe(true);
  });

  it('keeps a session out of a response issued after the archive that does not list it, and shows it once a later response does', async () => {
    const boot = workspace();
    const h = await startStore(boot);
    h.useMingle.getState().applyArchivedSessions(['a']);
    bootstrap.mockResolvedValueOnce({ ...without(boot, 'a'), version: 'after-archive-without-a' });
    await h.useMingle.getState().refreshNow();
    expect(h.useMingle.getState().boot!.sessions.some((row) => row.id === 'a')).toBe(false);

    bootstrap.mockResolvedValueOnce({ ...boot, version: 'after-archive-with-a' });
    await h.useMingle.getState().refreshNow();
    expect(h.useMingle.getState().boot!.sessions.some((row) => row.id === 'a')).toBe(true);
    expect(h.useMingle.getState().boot!.messages.filter((row) => row.sessionId === 'a')).toHaveLength(4);
  });

  it('stops filtering a pre-archive response after the 30 s tombstone bound (known limit)', async () => {
    // Memory bound, not a guarantee: a tombstone is dropped 30 s after the archive, so a request issued before the archive
    // that is still in flight beyond that window can bring the archived session back. Server-side, the archive is durable;
    // this only matters for a bootstrap that stalls for more than 30 s.
    const boot = workspace();
    const h = await startStore(boot);
    const stale = deferred<Bootstrap>();
    bootstrap.mockReturnValueOnce(stale.promise);
    const refresh = h.useMingle.getState().refreshNow();
    await vi.advanceTimersByTimeAsync(0);
    h.useMingle.getState().applyArchivedSessions(['a']);
    await vi.advanceTimersByTimeAsync(30_001);
    stale.resolve({ ...boot, version: 'stale-after-window' });
    await refresh;

    expect(h.useMingle.getState().boot!.sessions.some((row) => row.id === 'a')).toBe(true);
  });
});
