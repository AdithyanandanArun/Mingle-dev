import { existsSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from './db.ts';
import { addWorktree, removeWorktreeAndBranch } from './git.ts';
import { Store } from './store.ts';
import { makeRepo, runGit, tmpDir } from './test-utils.ts';
import { WorkspaceService } from './workspace.ts';

// Session ids are random, so the tests pin the id of the next session to know its worktree path and branch name.
// Every other call keeps the real implementation.
const control = vi.hoisted(() => ({ sessionId: null as string | null }));
vi.mock('./util.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./util.ts')>();
  return { ...actual, newId: (prefix: Parameters<typeof actual.newId>[0]) => (prefix === 'ses' && control.sessionId ? control.sessionId : actual.newId(prefix)) };
});
vi.mock('./git.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./git.ts')>();
  return { ...actual, removeWorktreeAndBranch: vi.fn(actual.removeWorktreeAndBranch) };
});

const removeMock = vi.mocked(removeWorktreeAndBranch);

const SESSION_ID = 'ses_0123456789abcdef';
const BRANCH = 'mingle/same-name-01234567';
const SESSION_INPUT = { name: 'Same name', provider: 'claude', model: 'claude-sonnet-5-5', isolated: true } as const;

const cleanups: Array<() => void> = [];
afterEach(() => {
  control.sessionId = null;
  for (const cleanup of cleanups.splice(0)) cleanup();
});
// mockReset also drops queued once-implementations left unused by an earlier test; it restores the real helper.
beforeEach(() => { removeMock.mockReset(); });

function worktreesOf(repo: string): string[] {
  return runGit(repo, 'worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).map((line) => line.slice('worktree '.length));
}

function branchExists(repo: string, branch: string): boolean {
  return runGit(repo, 'for-each-ref', '--format=%(refname)', `refs/heads/${branch}`).trim() === `refs/heads/${branch}`;
}

function fixture() {
  const repo = makeRepo();
  const dataDir = tmpDir('mingle-cleanup-data-');
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }), () => rmSync(repo, { recursive: true, force: true }));
  const store = new Store(openDatabase(':memory:'));
  const project = store.insertProject({ name: 'repo', path: repo });
  const log = vi.fn();
  const workspace = new WorkspaceService(store, dataDir, { isActive: () => false }, () => null, log);
  const target = path.join(dataDir, 'worktrees', project.id, SESSION_ID);
  control.sessionId = SESSION_ID;
  return { repo, dataDir, store, project, log, workspace, target };
}

describe('session creation rollback', () => {
  it.each(['insertSession', 'recordEvent'] as const)('removes only the worktree and branch it created when %s fails', async (method) => {
    const f = fixture();
    vi.spyOn(f.store, method).mockImplementationOnce(() => { throw new Error('injected database failure'); });

    await expect(f.workspace.createSession({ projectId: f.project.id, ...SESSION_INPUT })).rejects.toThrow('injected database failure');

    expect(worktreesOf(f.repo)).toEqual([realpathSync(f.repo)]);
    expect(existsSync(f.target)).toBe(false);
    expect(branchExists(f.repo, BRANCH)).toBe(false);
    expect(f.store.listSessions(f.project.id)).toEqual([]);
    expect(removeMock).toHaveBeenCalledTimes(1);
    expect(f.log).not.toHaveBeenCalled();
  });

  it('keeps the original error when the cleanup itself fails', async () => {
    const f = fixture();
    vi.mocked(removeMock).mockRejectedValueOnce(new Error('cleanup exploded'));
    vi.spyOn(f.store, 'insertSession').mockImplementationOnce(() => { throw new Error('injected database failure'); });

    await expect(f.workspace.createSession({ projectId: f.project.id, ...SESSION_INPUT })).rejects.toThrow('injected database failure');

    expect(f.log).toHaveBeenCalledWith('warn', expect.stringContaining(BRANCH), expect.objectContaining({ message: 'cleanup exploded' }));
  });

  it('rejects an existing branch with 409 and leaves that branch and its worktrees untouched', async () => {
    const f = fixture();
    const userWorktree = tmpDir('mingle-user-worktree-');
    cleanups.push(() => rmSync(userWorktree, { recursive: true, force: true }));
    runGit(f.repo, 'worktree', 'add', '-b', BRANCH, userWorktree);
    runGit(userWorktree, 'commit', '--allow-empty', '-m', 'user work');
    const before = runGit(f.repo, 'rev-parse', BRANCH).trim();

    await expect(f.workspace.createSession({ projectId: f.project.id, ...SESSION_INPUT })).rejects.toMatchObject({ status: 409 });

    expect(runGit(f.repo, 'rev-parse', BRANCH).trim()).toBe(before);
    expect(worktreesOf(f.repo).sort()).toEqual([realpathSync(f.repo), realpathSync(userWorktree)].sort());
    expect(existsSync(f.target)).toBe(false);
    expect(removeMock).not.toHaveBeenCalled();
    expect(f.log).not.toHaveBeenCalled();
  });

  it('creates the worktree, branch and session row on success', async () => {
    const f = fixture();

    const session = await f.workspace.createSession({ projectId: f.project.id, ...SESSION_INPUT });

    expect(session).toMatchObject({ branch: BRANCH, isolated: true, worktreePath: realpathSync(f.target) });
    expect(existsSync(f.target)).toBe(true);
    expect(worktreesOf(f.repo)).toContain(realpathSync(f.target));
    expect(runGit(f.repo, 'rev-parse', BRANCH).trim()).toBe(runGit(f.repo, 'rev-parse', 'HEAD').trim());
    expect(f.store.getSession(session.id)).toMatchObject({ branch: BRANCH, isolated: true });
    expect(removeMock).not.toHaveBeenCalled();
  });
});

describe('removeWorktreeAndBranch', () => {
  it('removes a worktree and a branch that still points at the base commit', async () => {
    const repo = makeRepo();
    const root = tmpDir('mingle-helper-root-');
    cleanups.push(() => rmSync(root, { recursive: true, force: true }), () => rmSync(repo, { recursive: true, force: true }));
    const target = path.join(root, 'project', 'ses_clean');
    const base = await addWorktree(repo, target, 'mingle/clean-00000001');

    await removeWorktreeAndBranch(repo, target, 'mingle/clean-00000001', { baseRevision: base, allowedRoot: root });

    expect(existsSync(target)).toBe(false);
    expect(worktreesOf(repo)).toEqual([realpathSync(repo)]);
    expect(branchExists(repo, 'mingle/clean-00000001')).toBe(false);
  });

  it('removes the worktree but keeps a branch that gained a user commit', async () => {
    const repo = makeRepo();
    const root = tmpDir('mingle-helper-root-');
    cleanups.push(() => rmSync(root, { recursive: true, force: true }), () => rmSync(repo, { recursive: true, force: true }));
    const target = path.join(root, 'project', 'ses_dirty');
    const base = await addWorktree(repo, target, 'mingle/dirty-00000002');
    runGit(target, 'commit', '--allow-empty', '-m', 'user commit');
    const userCommit = runGit(repo, 'rev-parse', 'mingle/dirty-00000002').trim();

    await removeWorktreeAndBranch(repo, target, 'mingle/dirty-00000002', { baseRevision: base, allowedRoot: root });

    expect(existsSync(target)).toBe(false);
    expect(worktreesOf(repo)).toEqual([realpathSync(repo)]);
    expect(runGit(repo, 'rev-parse', 'mingle/dirty-00000002').trim()).toBe(userCommit);
    expect(userCommit).not.toBe(base);
  });

  it('refuses paths outside the allowed root and the root itself', async () => {
    const repo = makeRepo();
    const root = tmpDir('mingle-helper-root-');
    const outside = tmpDir('mingle-helper-outside-');
    cleanups.push(() => rmSync(root, { recursive: true, force: true }), () => rmSync(outside, { recursive: true, force: true }), () => rmSync(repo, { recursive: true, force: true }));
    const base = await addWorktree(repo, path.join(root, 'ses_guarded'), 'mingle/guarded-00000003');
    const removal = { baseRevision: base, allowedRoot: root };

    await expect(removeWorktreeAndBranch(repo, outside, 'mingle/guarded-00000003', removal)).rejects.toThrow(/outside/);
    await expect(removeWorktreeAndBranch(repo, root, 'mingle/guarded-00000003', removal)).rejects.toThrow(/outside/);
    await expect(removeWorktreeAndBranch(repo, path.join(root, '..', path.basename(outside)), 'mingle/guarded-00000003', removal)).rejects.toThrow(/outside/);

    expect(existsSync(outside)).toBe(true);
    expect(existsSync(root)).toBe(true);
    expect(branchExists(repo, 'mingle/guarded-00000003')).toBe(true);
  });
});
