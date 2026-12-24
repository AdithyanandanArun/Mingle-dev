import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CreateProjectSchema, CreateSessionSchema, UpdateSessionSchema } from '@mingle/contracts';
import type { Project, ProviderInfo, Session } from '@mingle/contracts';
import type { z } from 'zod';
import { addWorktree, removeWorktreeAndBranch, repoInfo } from './git.ts';
import type { RuntimeLike } from './app-types.ts';
import type { Store } from './store.ts';
import type { Logger } from './types.ts';
import { badRequest, conflict, newId, notFound, slugify } from './util.ts';
import { resolveRunConfig } from './session-config.ts';
import { defaultModel } from './provider-config.ts';

type CreateProject = z.infer<typeof CreateProjectSchema>;
type CreateSession = z.infer<typeof CreateSessionSchema>;

/** A worktree and branch allocated by one session request, rolled back if that request fails. */
interface CreatedWorktree { target: string; branch: string; baseRevision: string }

const consoleLog: Logger = (level, message, detail) => {
  const write = level === 'error' ? console.error : console.warn;
  write(`[mingle] ${message}`, detail ?? '');
};

/** Project and session lifecycle: canonical paths, worktree isolation, archival. */
export class WorkspaceService {
  private readonly preparing = new Map<string, number>();
  private readonly reservedNumbers = new Map<string, number>();
  constructor(private readonly store: Store, private readonly dataDir: string, private readonly runtime: RuntimeLike,
    private readonly getProviders: () => ProviderInfo[] | null = () => null, private readonly log: Logger = consoleLog) {}

  async createProject(input: CreateProject): Promise<{ project: Project; created: boolean }> {
    let requested = input.path;
    if (/[\x00-\x1f\x7f]/.test(requested)) throw badRequest('Project path contains control characters');
    if (requested === '~' || requested.startsWith('~/') || process.platform === 'win32' && requested.startsWith('~\\')) requested = path.join(os.homedir(), requested.slice(1));
    if (!path.isAbsolute(requested)) throw badRequest('Project path must be absolute');
    if (process.platform === 'win32' && !/^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/?]+[\\/][^\\/?]+(?:[\\/]|$))/.test(requested)) throw badRequest('Project path must include a drive or network share');
    let real: string;
    try {
      real = await fsp.realpath(requested);
    } catch {
      throw badRequest('Project path does not exist');
    }
    const stat = await fsp.stat(real);
    if (!stat.isDirectory()) throw badRequest('Project path is not a directory');
    if (real === path.parse(real).root) throw badRequest('Refusing to open the filesystem root as a project');
    const existing = this.store.getProjectByPath(real, true);
    if (existing) {
      if (this.store.getProject(existing.id)) return { project: existing, created: false };
      const project = this.store.tx(() => {
        const restored = this.store.restoreProject(existing.id);
        this.store.recordEvent({ projectId: restored.id, type: 'project.restored', summary: `Project reopened: ${restored.name}`, payload: { projectId: restored.id } });
        return restored;
      });
      return { project, created: false };
    }
    const project = this.store.tx(() => {
      const created = this.store.insertProject({ name: input.name, path: real });
      this.store.recordEvent({ projectId: created.id, type: 'project.created', summary: `Project opened: ${created.name}`, payload: { projectId: created.id } });
      return created;
    });
    return { project, created: true };
  }

  renameProject(id: string, name: string): Project {
    const project = this.store.getProject(id);
    if (!project) throw notFound('Project not found');
    if (project.name === name) return project;
    return this.store.tx(() => {
      const updated = this.store.renameProject(id, name);
      this.store.recordEvent({ projectId: id, type: 'project.renamed', summary: `Project renamed: ${project.name} → ${name}`, payload: { from: project.name, to: name } });
      return updated;
    });
  }

  /** Removes the project from Mingle. Sessions, native history, repository files and worktrees remain intact. */
  removeProject(id: string): string[] {
    const project = this.store.getProject(id);
    if (!project) throw notFound('Project not found');
    if ((this.preparing.get(id) ?? 0) > 0) throw conflict('Wait for session creation to finish before removing this project.');
    const sessions = this.store.listSessions(id);
    if (sessions.some((session) => this.runtime.isActive(session.id) || session.status === 'running' || session.status === 'waiting')) {
      throw conflict('Stop the project’s agents before removing it.');
    }
    const dispatching = this.store.db.prepare("SELECT 1 FROM group_deliveries d JOIN conversation_groups g ON g.id = d.group_id WHERE g.project_id = ? AND d.status = 'running' LIMIT 1").get(id);
    if (dispatching) throw conflict('Stop the project’s team work before removing it.');
    this.store.tx(() => {
      this.store.removeProject(id);
      this.store.recordEvent({ projectId: id, type: 'project.removed', summary: `Project removed from Mingle: ${project.name}`, payload: { projectId: id, filesKept: true } });
    });
    return sessions.map((session) => session.id);
  }

  async createSession(input: CreateSession, options: { parentSessionId?: string; worktreePath?: string; branch?: string | null } = {}): Promise<Session> {
    const project = this.store.getProject(input.projectId);
    if (!project) throw notFound('Project not found');
    this.preparing.set(project.id, (this.preparing.get(project.id) ?? 0) + 1);
    try { return await this.prepareSession(input, project, options); }
    finally {
      const remaining = (this.preparing.get(project.id) ?? 1) - 1;
      if (remaining > 0) this.preparing.set(project.id, remaining);
      else this.preparing.delete(project.id);
    }
  }

  /** Numbers never repeat: archived sessions still count, and concurrent creations each reserve their own. */
  private nextSessionName(projectId: string): string {
    const next = Math.max(this.store.countProjectSessions(projectId), this.reservedNumbers.get(projectId) ?? 0) + 1;
    this.reservedNumbers.set(projectId, next);
    return `Session ${next}`;
  }

  private async prepareSession(input: CreateSession, project: Project, child: { parentSessionId?: string; worktreePath?: string; branch?: string | null } = {}): Promise<Session> {
    const settings = this.store.getSettings();
    const provider = input.provider ?? settings.defaultProvider;
    const model = input.model ?? defaultModel(provider, settings);
    const name = input.name ?? this.nextSessionName(project.id);
    const { effort, policy, serviceTier } = resolveRunConfig(this.getProviders()?.find((row) => row.id === provider), {
      provider, model, effort: input.effort ?? settings.defaultEffort, policy: input.policy ?? settings.defaultPolicy,
      serviceTier: input.serviceTier ?? settings.defaultServiceTier ?? 'standard',
    }, { effort: input.effort !== undefined, policy: input.policy !== undefined, serviceTier: input.serviceTier !== undefined });
    const isolated = child.parentSessionId ? false : input.isolated ?? settings.defaultIsolated;
    const id = newId('ses');
    let worktreePath = child.worktreePath ?? project.path;
    let branch: string | null = child.branch ?? null;
    const info = await repoInfo(project.path);
    let worktreeBaseRevision = info.head;
    let isolationNotice: string | undefined;
    let effectiveIsolated = isolated;
    if (isolated && (!info.isRepo || !info.hasHead)) {
      effectiveIsolated = false;
      isolationNotice = !info.isRepo
        ? "This folder isn't a Git repository yet, so this session works directly in the folder. Set up Git to give sessions their own isolated copies."
        : 'This Git repository has no commits yet, so this session works directly in the folder. Create an initial commit to give sessions their own isolated copies.';
    }
    // Set only once this request has created a worktree and branch; the catch below removes exactly those.
    let created: CreatedWorktree | null = null;
    try {
      // A delegated subagent's child session shares its parent's workspace and branch.
      if (child.parentSessionId) { /* keep child.worktreePath and child.branch */ }
      else if (effectiveIsolated) {
        branch = `mingle/${slugify(name)}-${id.slice(4, 12)}`;
        const target = path.join(this.dataDir, 'worktrees', project.id, id);
        const baseRevision = info.head;
        if (!baseRevision) throw conflict('This repository has no commits yet, so an isolated copy cannot be created.');
        // Reserve before Git creates anything: a crash after `worktree add` must leave a record for startup recovery.
        this.store.reserveWorktree({ sessionId: id, projectId: project.id, repoPath: project.path, worktreePath: target, branch, baseRevision });
        // An existing branch makes addWorktree throw 409 before anything is created, so nothing is rolled back for it.
        const createdRevision = await addWorktree(project.path, target, branch);
        created = { target, branch, baseRevision: createdRevision };
        // A project that lives in a sub-directory of its repository keeps the same relative position in the worktree.
        worktreePath = info.prefix ? path.join(await fsp.realpath(target), ...info.prefix.split('/')) : await fsp.realpath(target);
        worktreeBaseRevision = (await repoInfo(worktreePath)).head;
      } else if (info.isRepo && info.hasHead) {
        branch = info.branch;
      }
      return this.store.tx(() => {
        // The reservation and the session row appear and disappear together, so a committed session always owns its worktree.
        this.store.deleteWorktreeReservation(id);
        const session = this.store.insertSession({ id, projectId: project.id, name, provider, model, effort, policy, serviceTier, isolated: effectiveIsolated, worktreePath, branch, parentSessionId: child.parentSessionId,
          nameSource: child.parentSessionId || input.name !== undefined ? 'manual' : 'automatic' });
        if (isolationNotice) session.isolationNotice = isolationNotice;
        this.store.db.prepare(`INSERT INTO session_worktree_bases(session_id,base_revision,created_at) VALUES(?,?,?)`)
          .run(id, worktreeBaseRevision, new Date().toISOString());
        this.store.recordEvent({ projectId: project.id, sessionId: id, type: 'session.created', summary: `Session created: ${session.name}`, payload: { provider: session.provider, model: session.model, isolated: session.isolated, branch } });
        if (isolationNotice) this.store.insertMessage({ sessionId: id, role: 'system', kind: 'info', content: isolationNotice });
        return session;
      });
    } catch (error) {
      // Keep a reservation whose cleanup failed so the next startup retries it.
      if (created) { if (await this.discardCreatedWorktree(project.path, created)) this.store.deleteWorktreeReservation(id); }
      else this.store.deleteWorktreeReservation(id);
      throw error;
    }
  }

  /**
   * Best-effort rollback of a worktree this request created. Failures are logged and never replace the original error,
   * which the caller rethrows. Only the target path and branch of this request are touched. Returns whether nothing
   * remains to clean.
   */
  private async discardCreatedWorktree(repoPath: string, created: CreatedWorktree): Promise<boolean> {
    try {
      await removeWorktreeAndBranch(repoPath, created.target, created.branch, {
        baseRevision: created.baseRevision,
        allowedRoot: path.join(this.dataDir, 'worktrees'),
      });
      return true;
    } catch (cleanupError) {
      this.log('warn', `Could not remove worktree ${created.target} or branch ${created.branch} after session creation failed; remove them manually if they remain`, cleanupError);
      return false;
    }
  }

  updateSession(id: string, patch: z.infer<typeof UpdateSessionSchema>): Session {
    const session = this.store.getSession(id);
    if (!session) throw notFound('Session not found');
    const changingRun = (['provider', 'model', 'effort', 'policy', 'serviceTier'] as const).some((key) => patch[key] !== undefined && patch[key] !== session[key]);
    if (changingRun && (this.runtime.isActive(id) || session.status === 'running' || session.status === 'waiting')) {
      throw conflict('Wait for this run to finish or interrupt it before changing its model or effort');
    }
    if (patch.provider && patch.provider !== session.provider) {
      if (session.providerSessionId) throw conflict('This conversation belongs to its current provider. Start a new session to use another provider.');
      const settings = this.store.getSettings();
      patch = { ...patch, model: patch.model ?? defaultModel(patch.provider, settings) };
    }
    if (changingRun) {
      const proposed = { ...session, ...patch };
      const resolved = resolveRunConfig(this.getProviders()?.find((row) => row.id === proposed.provider), proposed,
        { effort: patch.effort !== undefined, policy: patch.policy !== undefined, serviceTier: patch.serviceTier !== undefined });
      patch = { ...patch, effort: resolved.effort, policy: resolved.policy, serviceTier: resolved.serviceTier };
    }
    const changes = Object.fromEntries(Object.entries(patch).filter(([key, value]) => value !== undefined && value !== session[key as keyof Session]));
    if (!Object.keys(changes).length) return session;
    return this.store.tx(() => {
      const updated = this.store.updateSession(id, changes);
      const organizationOnly = Object.keys(changes).every((key) => key === 'pinned' || key === 'unread');
      if (organizationOnly) {
        this.store.touch();
        return updated;
      }
      const renamed = Object.keys(changes).length === 1 && 'name' in changes;
      this.store.recordEvent({
        projectId: session.projectId, sessionId: id, type: renamed ? 'session.renamed' : 'session.updated',
        summary: renamed ? `Session renamed: ${session.name} → ${updated.name}` : `Session settings updated: ${updated.name}`,
        payload: renamed ? { from: session.name, to: updated.name } : { fields: Object.keys(changes), model: updated.model, effort: updated.effort, provider: updated.provider },
      });
      return updated;
    });
  }

  /** Archives session metadata. The worktree and its branch are intentionally left on disk. */
  archiveSession(id: string): void {
    const session = this.store.getSession(id);
    if (!session) throw notFound('Session not found');
    if (this.runtime.isActive(id) || session.status === 'running' || session.status === 'waiting') throw conflict('Interrupt the running session before archiving it');
    this.store.tx(() => {
      const tasks = this.store.unassignTasksOfSession(id);
      this.store.archiveSession(id);
      this.store.recordEvent({ projectId: session.projectId, sessionId: id, type: 'session.archived', summary: `Session archived: ${session.name}`, payload: { worktreeKept: session.worktreePath, unassignedTasks: tasks.map((t) => t.id) } });
    });
  }

  /** Resolves the directory a project- or session-scoped request operates on. */
  resolveScope(projectId: string, sessionId?: string): { project: Project; root: string; session?: Session } {
    const project = this.store.getProject(projectId);
    if (!project) throw notFound('Project not found');
    if (!sessionId) return { project, root: project.path };
    const session = this.store.getSession(sessionId);
    if (!session || session.projectId !== project.id) throw notFound('Session not found in this project');
    return { project, root: session.worktreePath, session };
  }
}

/**
 * Reconciles worktree reservations left by a crash. A reservation without a session provably never committed its
 * session row, so its worktree and unchanged branch are removed with the same compare-and-delete guard used by the
 * in-process rollback. Failures keep the reservation for the next startup; a reservation whose session exists is stale.
 */
export async function reconcileWorktreeReservations(store: Store, dataDir: string, log: Logger = consoleLog): Promise<{ removed: number; kept: number }> {
  let removed = 0;
  let kept = 0;
  for (const reservation of store.listWorktreeReservations()) {
    if (store.getSession(reservation.sessionId, true)) {
      store.deleteWorktreeReservation(reservation.sessionId);
      continue;
    }
    try {
      await removeWorktreeAndBranch(reservation.repoPath, reservation.worktreePath, reservation.branch, {
        baseRevision: reservation.baseRevision,
        allowedRoot: path.join(dataDir, 'worktrees'),
      });
      store.deleteWorktreeReservation(reservation.sessionId);
      removed++;
    } catch (error) {
      kept++;
      log('warn', `Could not remove reserved worktree ${reservation.worktreePath} or branch ${reservation.branch}; retrying on the next start`, error);
    }
  }
  return { removed, kept };
}
