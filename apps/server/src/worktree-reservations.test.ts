import { existsSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from './db.ts';
import { addWorktree } from './git.ts';
import { Store } from './store.ts';
import { makeRepo, runGit, tmpDir } from './test-utils.ts';
import { reconcileWorktreeReservations, WorkspaceService } from './workspace.ts';

// Session ids are random, so the tests pin the id of the next session to know its worktree path and branch name.
const control = vi.hoisted(() => ({ sessionId: null as string | null }));
vi.mock('./util.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./util.ts')>();
  return { ...actual, newId: (prefix: Parameters<typeof actual.newId>[0]) => (prefix === 'ses' && control.sessionId ? control.sessionId : actual.newId(prefix)) };
});
// Observe the store exactly when Git is asked to create the worktree.
const gitControl = vi.hoisted(() => ({ onAdd: null as null | (() => void), added: [] as string[] }));
vi.mock('./git.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./git.ts')>();
  return { ...actual, addWorktree: async (...args: Parameters<typeof actual.addWorktree>) => {
    gitControl.onAdd?.();
    const baseRevision = await actual.addWorktree(...args);
    gitControl.added.push(args[1]);
    return baseRevision;
  } };
});

const SESSION_ID = 'ses_0123456789abcdef';
const SESSION_INPUT = { name: 'Same name', provider: 'claude', model: 'claude-sonnet-5-5', isolated: true } as const;
const cleanups: Array<() => void> = [];
afterEach(() => {
  control.sessionId = null;
  gitControl.onAdd = null;
  gitControl.added = [];
  for (const cleanup of cleanups.splice(0)) cleanup();
});
beforeEach(() => { gitControl.added = []; });

function branchExists(repo: string, branch: string): boolean {
  return runGit(repo, 'for-each-ref', '--format=%(refname)', `refs/heads/${branch}`).trim() === `refs/heads/${branch}`;
}

function fixture() {
  const repo = makeRepo();
  const dataDir = tmpDir('mingle-reservation-data-');
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }), () => rmSync(repo, { recursive: true, force: true }));
  const store = new Store(openDatabase(':memory:'));
  const project = store.insertProject({ name: 'repo', path: repo });
  const log = vi.fn();
  const workspace = new WorkspaceService(store, dataDir, { isActive: () => false }, () => null, log);
  const target = path.join(dataDir, 'worktrees', project.id, SESSION_ID);
  return { repo, dataDir, store, project, log, workspace, target };
}

describe('worktree reservations', () => {
  it('writes the reservation before Git creates the worktree and clears it with the session row', async () => {
    const f = fixture();
    control.sessionId = SESSION_ID;
    let reservationsAtAdd: ReturnType<Store['listWorktreeReservations']> = [];
    gitControl.onAdd = () => { reservationsAtAdd = f.store.listWorktreeReservations(); };

    const session = await f.workspace.createSession({ projectId: f.project.id, ...SESSION_INPUT });

    const head = runGit(f.repo, 'rev-parse', 'HEAD').trim();
    expect(reservationsAtAdd).toEqual([expect.objectContaining({
      sessionId: SESSION_ID, projectId: f.project.id, repoPath: f.repo, worktreePath: f.target,
      branch: session.branch, baseRevision: head,
    })]);
    expect(f.store.listWorktreeReservations()).toEqual([]);
    expect(f.store.getSession(session.id)).toMatchObject({ worktreePath: realpathSync(f.target) });
  });

  it('removes a reservation, worktree and unchanged branch left by a crash without a session', async () => {
    const f = fixture();
    const branch = 'mingle/reserved-00000001';
    const base = await addWorktree(f.repo, f.target, branch);
    f.store.reserveWorktree({ sessionId: SESSION_ID, projectId: f.project.id, repoPath: f.repo, worktreePath: f.target, branch, baseRevision: base });
    expect(f.store.getSession(SESSION_ID)).toBeUndefined();
    expect(existsSync(f.target)).toBe(true);

    const result = await reconcileWorktreeReservations(f.store, f.dataDir, f.log);

    expect(result).toEqual({ removed: 1, kept: 0 });
    expect(existsSync(f.target)).toBe(false);
    expect(branchExists(f.repo, branch)).toBe(false);
    expect(f.store.listWorktreeReservations()).toEqual([]);
    expect(f.log).not.toHaveBeenCalled();
  });

  it('keeps a branch that moved past its base revision while removing the worktree', async () => {
    const f = fixture();
    const branch = 'mingle/reserved-00000002';
    const base = await addWorktree(f.repo, f.target, branch);
    runGit(f.target, 'commit', '--allow-empty', '-m', 'user work');
    const moved = runGit(f.repo, 'rev-parse', branch).trim();
    expect(moved).not.toBe(base);
    f.store.reserveWorktree({ sessionId: SESSION_ID, projectId: f.project.id, repoPath: f.repo, worktreePath: f.target, branch, baseRevision: base });

    await reconcileWorktreeReservations(f.store, f.dataDir, f.log);

    expect(existsSync(f.target)).toBe(false);
    expect(branchExists(f.repo, branch)).toBe(true);
    expect(runGit(f.repo, 'rev-parse', branch).trim()).toBe(moved);
    expect(f.store.listWorktreeReservations()).toEqual([]);
  });

  it('drops a stale reservation whose session exists without touching its worktree', async () => {
    const f = fixture();
    const branch = 'mingle/reserved-00000003';
    const base = await addWorktree(f.repo, f.target, branch);
    const session = f.store.insertSession({
      id: SESSION_ID, projectId: f.project.id, name: 'Existing', provider: 'claude', model: 'claude-sonnet-5-5',
      effort: 'high', policy: 'supervised', isolated: true, worktreePath: f.target, branch,
    });
    f.store.reserveWorktree({ sessionId: session.id, projectId: f.project.id, repoPath: f.repo, worktreePath: f.target, branch, baseRevision: base });

    const result = await reconcileWorktreeReservations(f.store, f.dataDir, f.log);

    expect(result).toEqual({ removed: 0, kept: 0 });
    expect(f.store.getSession(session.id)).toBeDefined();
    expect(f.store.listWorktreeReservations()).toEqual([]);
    expect(existsSync(f.target)).toBe(true);
    expect(branchExists(f.repo, branch)).toBe(true);
    expect(f.log).not.toHaveBeenCalled();
  });
});
