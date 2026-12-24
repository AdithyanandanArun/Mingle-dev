import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { createHash } from 'node:crypto';
import type { TaskSource, ProjectContext, AppSettings, Approval, Message, Policy, Project, Provider, ProviderFailure, RecoveryCheckpoint, RunChanges, RunChangesSummary, Session, SessionStatus, SessionRun, ToolCall, ToolCategory, ToolStatus, RunReviewEvidence, RunStatus, Task, TaskStatus, WorkspaceEvent, SessionPlan, UserQuestion, UserInputAnswers, QueuedMessage, DelegatedSubagent } from '@mingle/contracts';
import { RUN_REVIEW_COMMAND_LIMIT, RUN_REVIEW_PROBLEM_LIMIT } from '@mingle/contracts';
import { SCHEMA_VERSION } from './db.ts';
import { newId, nowIso, redactSecrets } from './util.ts';
import { AttachmentRepo } from './attachments/repo.ts';
import { deriveSessionName, isAutomaticSessionPlaceholder } from './session-naming.ts';

type Row = Record<string, unknown>;
const RUN_FIELDS = 'id, session_id, user_message_id, provider, model, status, started_at, finished_at, duration_ms, stop_requested_at, changes_summary';
const VISIBLE_PROJECTS = 'SELECT id FROM projects WHERE archived_at IS NULL';
const VISIBLE_SESSIONS = `SELECT id FROM sessions WHERE archived_at IS NULL AND project_id IN (${VISIBLE_PROJECTS})`;
/** Which runs a bootstrap carries, shared with the per-session snapshot so both select identical rows. */
const BOOTSTRAP_RUN_ORDER = `WHERE s.id IN (${VISIBLE_SESSIONS}) ORDER BY (r.status = 'running') DESC, r.rowid DESC LIMIT ?`;
const BOOTSTRAP_TOOL_ORDER = `ORDER BY (r.status = 'running') DESC, t.rowid DESC`;
const BOOTSTRAP_PLAN_ORDER = "(p.status IN ('review', 'approved', 'executing')) DESC, p.rowid DESC";
const BOOTSTRAP_QUESTION_ORDER = "(q.status = 'pending') DESC, q.rowid DESC";
/** Characters of a recorded command a run review carries. */
const RUN_REVIEW_COMMAND_TEXT = 300;
const TOOL_INPUT_HEAD = 4000;
const TOOL_OUTPUT_TAIL = 2000;
/** Records stored before revisions existed have none; they are never rewritten, so 0 orders them consistently. */
const withRevisions = (call: ToolCall): ToolCall => call.revision !== undefined && call.contentRevision !== undefined ? call : { ...call, revision: call.revision ?? 0, contentRevision: call.contentRevision ?? 0 };
/** Bootstrap/snapshot copy: bounded input head and output tail. `preview` says so and reports the stored lengths; `outputTruncated` keeps meaning capture clipping. */
const trimToolCall = (stored: ToolCall): ToolCall => {
  const call = withRevisions(stored);
  if (call.input.length <= TOOL_INPUT_HEAD && call.output.length <= TOOL_OUTPUT_TAIL) return call;
  return { ...call, input: call.input.slice(0, TOOL_INPUT_HEAD), output: call.output.slice(-TOOL_OUTPUT_TAIL), preview: { inputChars: call.input.length, outputChars: call.output.length } };
};

export const DEFAULT_SETTINGS: AppSettings = {
  defaultProvider: 'codex', defaultCodexModel: 'gpt-6.1-sol', defaultClaudeModel: 'claude-sonnet-5-5', defaultAntigravityModel: 'default', defaultOpencodeModel: 'default', defaultEffort: 'high', defaultIsolated: true,
  defaultPolicy: 'supervised', defaultServiceTier: 'standard', theme: 'dark', fontSize: 14, claudeExecutable: '', codexExecutable: '', antigravityExecutable: '', opencodeExecutable: '',
  groupDefaults: { maxParallel: 2, maxTurns: 80, maxHops: 6, autonomy: { mode: 'balanced' } },
  autoCompactPercent: null, autoResumeOnRestart: true, onboardingCompletedVersion: undefined, browserAgentEnabled: true, browserExecutable: '', browserDefaultMode: 'embedded', browserExistingSourceId: '', browserCdpEndpoint: '',
};

export interface NewSession {
  id?: string; projectId: string; name: string; provider: Provider; model: string; effort: Session['effort']; policy: Policy; isolated: boolean;
  worktreePath: string; branch: string | null; status?: SessionStatus; serviceTier?: string; parentSessionId?: string | null; nameSource?: 'automatic' | 'manual';
}

export interface NewTask { id?: string; projectId: string; title: string; description: string; acceptanceCriteria: string; sessionId: string | null; dependsOn: string[]; status: TaskStatus }

/** `sessionId` accompanies an event-less touch that provably changed only that session's own rows. */
export type ChangeListener = (event: WorkspaceEvent | undefined, sessionId?: string) => void;

export interface SessionResumeEntry {
  runId: string; sessionId: string; reason: string; createdAt: string; attempts: number; claims: number;
  state: 'queued' | 'starting' | 'resumed' | 'skipped'; taskId: string | null; resumedRunId: string | null; skippedReason: string | null;
}

/** A starting resume entry is requeued at most this many times before it is skipped as a runaway claim. */
export const RESUME_CLAIM_LIMIT = 3;

/** Durable intent to create a session worktree, written before Git makes it and cleared with the session row. */
export interface WorktreeReservation {
  sessionId: string; projectId: string; repoPath: string; worktreePath: string; branch: string; baseRevision: string; createdAt: string;
}

const mapProject = (r: Row): Project => ({ id: r.id as string, name: r.name as string, path: r.path as string, createdAt: r.created_at as string, isExample: r.is_example === 1 });
const mapSession = (r: Row): Session => ({
  id: r.id as string, projectId: r.project_id as string, name: r.name as string, provider: r.provider as Provider, model: r.model as string,
  nameSource: r.name_source === 'manual' ? 'manual' : r.name_source === 'automatic' || r.name_source === 'pending' ? 'automatic' : undefined,
  effort: r.effort as Session['effort'], status: r.status as SessionStatus, policy: r.policy as Policy, serviceTier: (r.service_tier as string) ?? 'standard', isolated: r.isolated === 1,
  worktreePath: r.worktree_path as string, branch: (r.branch as string | null) ?? null, providerSessionId: (r.provider_session_id as string | null) ?? null,
  handoffFromProvider: (r.handoff_from_provider as Provider | null) ?? null, handoffFromModel: (r.handoff_from_model as string | null) ?? null,
  handoffPendingAt: (r.handoff_pending_at as string | null) ?? null,
  createdAt: r.created_at as string, updatedAt: r.updated_at as string, error: (r.error as string | null) ?? null,
  pinned: r.pinned === 1, unread: r.unread === 1,
  autoCompactionPercent: (r.auto_compaction_percent as number | null) ?? null,
  parentSessionId: (r.parent_session_id as string | null) ?? null,
  inputTokens: r.input_tokens as number, outputTokens: r.output_tokens as number, costUsd: (r.cost_usd as number | null) ?? null,
});
const mapSessionWithContext = (db: DatabaseSync, r: Row, context?: Row | null): Session => {
  const session = mapSession(r);
  const usage = context === undefined ? db.prepare('SELECT * FROM session_context_usage WHERE session_id = ?').get(session.id) as Row | undefined : context;
  if (usage && usage.provider === session.provider && usage.model === session.model && (usage.provider_session_id ?? null) === session.providerSessionId) {
    session.contextUsage = { provider: usage.provider as Provider, model: usage.model as string, providerSessionId: (usage.provider_session_id as string | null) ?? null,
      usedTokens: usage.used_tokens as number, contextWindow: (usage.context_window as number | null) ?? null, estimated: usage.estimated === 1,
      source: usage.source as string, updatedAt: usage.updated_at as string };
  }
  return session;
};
const mapDelegated = (r: Row): DelegatedSubagent => ({ id:r.id as string,parentSessionId:r.parent_session_id as string,childSessionId:r.child_session_id as string,name:r.name as string,provider:r.provider as Provider,model:r.model as string,task:r.task as string,status:r.status as DelegatedSubagent['status'],requestedBy:r.requested_by as DelegatedSubagent['requestedBy'],startedAt:r.started_at as string,endedAt:(r.ended_at as string|null)??null,resultPreview:(r.result_preview as string|null)??null,error:(r.error as string|null)??null,resultDelivered:r.result_delivered===1 });
/** Canonical identity of one send payload. A replayed client request ID must match it to be accepted as the same send. */
export function sendRequestFingerprint(input: { content: string; intent?: 'normal' | 'plan'; memory?: 'exclude'; skills?: readonly string[]; attachmentIds?: readonly string[]; contextRefs?: unknown }): string {
  return createHash('sha256').update(JSON.stringify([
    input.content, input.intent ?? 'normal', input.memory === 'exclude' ? 'exclude' : 'include',
    [...new Set(input.skills ?? [])], input.attachmentIds ?? [], input.contextRefs ?? [],
  ])).digest('hex');
}
/** The request identity a queued item carries onto the user message it starts. */
export interface ClientRequest { id: string; fingerprint: string }
export function queuedClientRequest(item: QueuedMessage): ClientRequest | undefined {
  return item.clientRequestId ? { id: item.clientRequestId, fingerprint: sendRequestFingerprint(item) } : undefined;
}
/** A stored send that already owns a client request ID: either still queued, or started as a user message. */
export type SendReplay =
  | { kind: 'queued'; queued: QueuedMessage; fingerprint: string }
  | { kind: 'message'; message: Message; fingerprint: string | null };

const mapMessage = (r: Row): Message => {
  const message: Message = { id: r.id as string, sessionId: r.session_id as string, role: r.role as Message['role'], content: r.content as string, createdAt: r.created_at as string };
  if (r.kind) message.kind = r.kind as string;
  if (r.run_id) message.runId = r.run_id as string;
  if (r.client_request_id) message.clientRequestId = r.client_request_id as string;
  if (r.context_refs_json) message.contextRefs = JSON.parse(r.context_refs_json as string) as Message['contextRefs'];
  return message;
};
const mapEvent = (r: Row): WorkspaceEvent => ({
  id: r.id as number, projectId: (r.project_id as string | null) ?? null, sessionId: (r.session_id as string | null) ?? null, type: r.type as string,
  summary: r.summary as string, payload: JSON.parse(r.payload as string) as Record<string, unknown>, createdAt: r.created_at as string,
});
const mapApproval = (r: Row): Approval => ({
  id: r.id as string, sessionId: r.session_id as string, tool: r.tool as string, description: r.description as string,
  input: JSON.parse(r.input as string) as Record<string, unknown>, status: r.status as Approval['status'], createdAt: r.created_at as string,
});

export class Store {
  private listeners = new Set<ChangeListener>();
  private depth = 0;

  constructor(readonly db: DatabaseSync) {}

  subscribe(listener: ChangeListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Signals that durable state changed without a workspace event (messages, settings, deltas). Pass `sessionId` only when
   * the change is confined to that session's messages, runs, tool calls, queue, approvals, plans, questions or counters;
   * anything else must stay unscoped so every client reloads the whole workspace.
   */
  touch(sessionId?: string): void {
    for (const listener of this.listeners) listener(undefined, sessionId);
  }

  /** Runs `fn` in an IMMEDIATE transaction; nested calls join the outer one. */
  tx<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.depth++;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    } finally {
      this.depth--;
    }
  }

  private all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.db.prepare(sql).all(...params) as Row[];
  }
  private get(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.db.prepare(sql).get(...params) as Row | undefined;
  }
  private run(sql: string, ...params: SQLInputValue[]): void {
    this.db.prepare(sql).run(...params);
  }

  // meta
  getMeta(key: string): string | null {
    return (this.get('SELECT value FROM meta WHERE key = ?', key)?.value as string | undefined) ?? null;
  }
  setMeta(key: string, value: string): void {
    this.run('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
  }
  schemaVersion(): number {
    return SCHEMA_VERSION;
  }

  // projects
  insertProject(input: { id?: string; name: string; path: string; isExample?: boolean }): Project {
    const project: Project = { id: input.id ?? newId('prj'), name: input.name, path: input.path, createdAt: nowIso(), isExample: input.isExample ?? false };
    this.run('INSERT INTO projects(id, name, path, created_at, is_example) VALUES (?, ?, ?, ?, ?)', project.id, project.name, project.path, project.createdAt, project.isExample ? 1 : 0);
    return project;
  }
  renameProject(id: string, name: string): Project {
    this.run('UPDATE projects SET name = ? WHERE id = ?', name, id);
    return this.getProject(id)!;
  }
  getProject(id: string, includeRemoved = false): Project | undefined {
    const row = this.get(`SELECT * FROM projects WHERE id = ?${includeRemoved ? '' : ' AND archived_at IS NULL'}`, id);
    return row ? mapProject(row) : undefined;
  }
  getProjectByPath(path: string, includeRemoved = false): Project | undefined {
    const row = this.get(`SELECT * FROM projects WHERE path = ?${includeRemoved ? '' : ' AND archived_at IS NULL'}`, path);
    return row ? mapProject(row) : undefined;
  }
  listProjects(): Project[] {
    return this.all('SELECT * FROM projects WHERE archived_at IS NULL ORDER BY is_example ASC, created_at ASC').map(mapProject);
  }
  restoreProject(id: string): Project {
    this.run('UPDATE projects SET archived_at = NULL WHERE id = ?', id);
    return this.getProject(id)!;
  }
  removeProject(id: string): void {
    this.run('UPDATE projects SET archived_at = ? WHERE id = ?', nowIso(), id);
    this.run('UPDATE conversation_groups SET paused = 1, pause_reason = ?, updated_at = ? WHERE project_id = ?', 'Project removed from Mingle. Resume explicitly after reopening it.', nowIso(), id);
  }

  // sessions
  insertSession(input: NewSession): Session {
    const now = nowIso();
    const id = input.id ?? newId('ses');
    this.run(
      `INSERT INTO sessions(id, project_id, name, provider, model, effort, status, policy, isolated, worktree_path, branch, created_at, updated_at, service_tier, parent_session_id, name_source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, input.projectId, input.name, input.provider, input.model, input.effort, input.status ?? 'idle', input.policy, input.isolated ? 1 : 0, input.worktreePath, input.branch, now, now, input.serviceTier ?? 'standard', input.parentSessionId ?? null,
      input.parentSessionId ? 'manual' : input.nameSource === 'automatic' ? 'pending' : 'manual',
    );
    return this.getSession(id)!;
  }
  getSession(id: string, includeArchived = false): Session | undefined {
    const row = this.get(`SELECT * FROM sessions WHERE id = ? AND project_id IN (${VISIBLE_PROJECTS})${includeArchived ? '' : ' AND archived_at IS NULL'}`, id);
    return row ? mapSessionWithContext(this.db, row) : undefined;
  }
  listSessions(projectId?: string): Session[] {
    const rows = projectId
      ? this.all(`SELECT * FROM sessions WHERE id IN (${VISIBLE_SESSIONS}) AND project_id = ? ORDER BY created_at ASC, rowid ASC`, projectId)
      : this.all(`SELECT * FROM sessions WHERE id IN (${VISIBLE_SESSIONS}) ORDER BY created_at ASC, rowid ASC`);
    const contexts = new Map(this.all(`SELECT * FROM session_context_usage WHERE session_id IN (${VISIBLE_SESSIONS})`).map(row => [row.session_id as string, row]));
    return rows.map((row) => mapSessionWithContext(this.db, row, contexts.get(row.id as string) ?? null));
  }
  /** Every session ever created in a project, archived ones included. */
  countProjectSessions(projectId: string): number {
    return Number((this.get('SELECT COUNT(*) AS n FROM sessions WHERE project_id = ?', projectId) as Row).n);
  }
  insertDelegatedSubagent(input: DelegatedSubagent): DelegatedSubagent { this.run('INSERT INTO delegated_subagents(id,parent_session_id,child_session_id,name,provider,model,task,status,requested_by,started_at,ended_at,result_preview,error,result_delivered) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',input.id,input.parentSessionId,input.childSessionId,input.name,input.provider,input.model,input.task,input.status,input.requestedBy,input.startedAt,input.endedAt,input.resultPreview,input.error,Number(input.resultDelivered));this.touch();return input; }
  updateDelegatedSubagent(id:string,patch:Partial<Pick<DelegatedSubagent,'status'|'endedAt'|'resultPreview'|'error'|'resultDelivered'>>):DelegatedSubagent { const fields:Record<string,string>={status:'status',endedAt:'ended_at',resultPreview:'result_preview',error:'error',resultDelivered:'result_delivered'};for(const [key,value] of Object.entries(patch)){const col=fields[key];if(col)this.run(`UPDATE delegated_subagents SET ${col}=? WHERE id=?`,key==='resultDelivered'?Number(value):value as string|null,id);}this.touch();const result=this.getDelegatedSubagent(id);if(!result)throw new Error('Subagent not found');return result; }
  getDelegatedSubagent(id:string):DelegatedSubagent|undefined { const row=this.get('SELECT * FROM delegated_subagents WHERE id=?',id);return row?mapDelegated(row):undefined; }
  listDelegatedSubagents(parentSessionId?:string):DelegatedSubagent[] { return (parentSessionId?this.all('SELECT * FROM delegated_subagents WHERE parent_session_id=? ORDER BY started_at,id',parentSessionId):this.all('SELECT * FROM delegated_subagents ORDER BY started_at,id')).map(mapDelegated); }
  lastAssistantMessage(sessionId:string):Message|undefined { const row=this.get("SELECT * FROM messages WHERE session_id=? AND role='assistant' ORDER BY seq DESC LIMIT 1",sessionId);return row?mapMessage(row):undefined; }
  setContextUsage(sessionId: string, usage: Session['contextUsage']): boolean {
    const session = this.getSession(sessionId, true);
    if (!session) throw new Error('Session not found');
    if (!usage || !Number.isSafeInteger(usage.usedTokens) || usage.usedTokens < 0 ||
      (usage.contextWindow !== null && (!Number.isSafeInteger(usage.contextWindow) || usage.contextWindow <= 0)) ||
      typeof usage.estimated !== 'boolean' || typeof usage.source !== 'string' || !usage.source.trim() || usage.source.length > 100 || !Number.isFinite(Date.parse(usage.updatedAt)) ||
      usage.provider !== session.provider || usage.model !== session.model || usage.providerSessionId !== session.providerSessionId) return false;
    this.run(`INSERT INTO session_context_usage(session_id,provider,model,provider_session_id,used_tokens,context_window,estimated,source,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET provider=excluded.provider,model=excluded.model,
      provider_session_id=excluded.provider_session_id,used_tokens=excluded.used_tokens,context_window=excluded.context_window,
      estimated=excluded.estimated,source=excluded.source,updated_at=excluded.updated_at`, sessionId, usage.provider, usage.model,
      usage.providerSessionId, usage.usedTokens, usage.contextWindow, Number(usage.estimated), usage.source, usage.updatedAt);
    this.touch(sessionId);
    return true;
  }
  setAutoCompactionPercent(sessionId: string, percent: number | null): Session {
    this.run('UPDATE sessions SET auto_compaction_percent = ? WHERE id = ?', percent, sessionId);
    this.touch(sessionId);
    return this.getSession(sessionId, true)!;
  }
  clearContextUsage(sessionId: string): void {
    this.run('DELETE FROM session_context_usage WHERE session_id = ?', sessionId);
    this.touch(sessionId);
  }
  updateSession(id: string, patch: Partial<Pick<Session, 'name' | 'provider' | 'model' | 'effort' | 'policy' | 'serviceTier' | 'status' | 'error' | 'providerSessionId' | 'handoffFromProvider' | 'handoffFromModel' | 'handoffPendingAt' | 'inputTokens' | 'outputTokens' | 'costUsd' | 'pinned' | 'unread' | 'branch'>>): Session {
    if (patch.provider !== undefined || patch.model !== undefined || patch.providerSessionId !== undefined) {
      const before = this.getSession(id, true);
      if (before && (['provider', 'model', 'providerSessionId'] as const).some(key => patch[key] !== undefined && patch[key] !== before[key])) this.clearContextUsage(id);
    }
    const columns: Record<string, string> = { branch: 'branch', name: 'name', provider: 'provider', model: 'model', effort: 'effort', policy: 'policy', serviceTier: 'service_tier', status: 'status', error: 'error', providerSessionId: 'provider_session_id', handoffFromProvider: 'handoff_from_provider', handoffFromModel: 'handoff_from_model', handoffPendingAt: 'handoff_pending_at', inputTokens: 'input_tokens', outputTokens: 'output_tokens', costUsd: 'cost_usd', pinned: 'pinned', unread: 'unread' };
    // Organizing a session does not count as conversation activity or change its recency.
    const activityChanged = Object.entries(patch).some(([key, value]) => value !== undefined && key !== 'pinned' && key !== 'unread');
    const sets: string[] = activityChanged ? ['updated_at = ?'] : [];
    const params: SQLInputValue[] = activityChanged ? [nowIso()] : [];
    if (patch.name !== undefined) { sets.push('name_source = ?'); params.push('manual'); }
    for (const [key, value] of Object.entries(patch)) {
      const column = columns[key];
      if (!column || value === undefined) continue;
      sets.push(`${column} = ?`);
      params.push(typeof value === 'boolean' ? Number(value) : value as SQLInputValue);
    }
    if (sets.length) this.run(`UPDATE sessions SET ${sets.join(', ')} WHERE id = ?`, ...params, id);
    return this.getSession(id, true)!;
  }

  /** Claims only clearly eligible legacy root placeholders and names them from their earliest recorded human request. */
  backfillAutomaticSessionNames(limit = 100): { renamed: number; examined: number } {
    const boundedLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const candidates = this.all(`SELECT s.id, s.name FROM sessions s
      WHERE s.archived_at IS NULL AND s.parent_session_id IS NULL AND s.name_source = 'legacy'
        AND s.name GLOB 'Session [0-9]*'
        AND NOT EXISTS (SELECT 1 FROM group_members gm WHERE gm.session_id = s.id)
        AND NOT EXISTS (SELECT 1 FROM events e WHERE e.session_id = s.id AND e.type = 'session.renamed')
      ORDER BY s.created_at, s.rowid LIMIT ?`, boundedLimit).filter((row) => isAutomaticSessionPlaceholder(row.name as string));
    let renamed = 0;
    for (const candidate of candidates) {
      const id = candidate.id as string;
      const requests = this.all(`SELECT content FROM messages WHERE session_id = ? AND role = 'user' AND (kind IS NULL OR kind IN ('workflow-start','task')) ORDER BY seq LIMIT 20`, id);
      const title = requests.map((request) => deriveSessionName(request.content as string)).find((value): value is string => value !== undefined);
      if (!title) {
        // Release unusable legacy rows from the bounded backlog; a later first request can still title pending rows.
        this.db.prepare("UPDATE sessions SET name_source = 'pending' WHERE id = ? AND name_source = 'legacy'").run(id);
        continue;
      }
      const changed = this.db.prepare("UPDATE sessions SET name = ?, name_source = 'automatic' WHERE id = ? AND name_source = 'legacy' AND name = ?").run(title, id, candidate.name as string);
      if (Number(changed.changes) === 1) renamed++;
    }
    return { renamed, examined: candidates.length };
  }

  /** Automatically title an automatic session once, from the first eligible recorded human request. */
  nameSessionFromFirstRequest(sessionId: string, content: string, kind?: string | null): boolean {
    if ((kind && kind !== 'workflow-start' && kind !== 'task') || !content.trim()) return false;
    const title = deriveSessionName(content);
    if (!title) return false;
    const changed = this.db.prepare(`UPDATE sessions SET name = ?, name_source = 'automatic'
      WHERE id = ? AND name_source = 'pending' AND parent_session_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM group_members gm WHERE gm.session_id = sessions.id)`).run(title, sessionId);
    if (Number(changed.changes) === 1) { this.touch(sessionId); return true; }
    return false;
  }
  archiveSession(id: string): void {
    this.run('UPDATE sessions SET archived_at = ?, updated_at = ? WHERE id = ?', nowIso(), nowIso(), id);
  }
  findProviderSession(provider: Provider, nativeId: string): Session | undefined {
    const row = this.get('SELECT * FROM sessions WHERE provider = ? AND provider_session_id = ? ORDER BY archived_at IS NULL DESC, rowid ASC LIMIT 1', provider, nativeId);
    return row ? mapSession(row) : undefined;
  }
  restoreSession(id: string): Session {
    this.run('UPDATE sessions SET archived_at = NULL WHERE id = ?', id);
    return this.getSession(id)!;
  }
  sessionsInStatus(statuses: SessionStatus[]): Session[] {
    return this.all(`SELECT * FROM sessions WHERE id IN (${VISIBLE_SESSIONS}) AND status IN (${statuses.map(() => '?').join(',')})`, ...statuses).map(mapSession);
  }

  // durable runs and tool invocations
  private mapRun(row: Row): SessionRun {
    const counts = this.all('SELECT category, COUNT(*) AS n FROM tool_calls WHERE run_id = ? GROUP BY category', row.id as string);
    const toolCounts: Partial<Record<ToolCategory, number>> = {};
    for (const item of counts) toolCounts[item.category as ToolCategory] = Number(item.n);
    return { id: row.id as string, sessionId: row.session_id as string, userMessageId: row.user_message_id as string,
      provider: row.provider as Provider, model: row.model as string, status: row.status as RunStatus,
      startedAt: row.started_at as string, finishedAt: row.finished_at as string | null, durationMs: row.duration_ms as number | null,
      ...(row.stop_requested_at ? { stopRequestedAt: row.stop_requested_at as string } : {}),
      toolCount: counts.reduce((sum, item) => sum + Number(item.n), 0), toolCounts,
      changes: row.changes_summary ? JSON.parse(row.changes_summary as string) as RunChangesSummary : null };
  }
  insertRun(input: { id: string; sessionId: string; userMessageId: string; provider: Provider; model: string; startedAt: string }): SessionRun {
    this.run('INSERT INTO session_runs(id, session_id, user_message_id, provider, model, status, started_at) VALUES (?, ?, ?, ?, ?, ?, ?)', input.id, input.sessionId, input.userMessageId, input.provider, input.model, 'running', input.startedAt);
    return this.getRun(input.id)!;
  }
  setRunMemoryExcluded(runId: string): void { this.run('INSERT INTO run_context_scopes(run_id,memory_excluded) VALUES(?,1) ON CONFLICT(run_id) DO UPDATE SET memory_excluded=1', runId); }
  runMemoryExcluded(runId: string): boolean { return this.get('SELECT memory_excluded FROM run_context_scopes WHERE run_id=?', runId)?.memory_excluded === 1; }
  getRun(id: string): SessionRun | undefined {
    const row = this.get(`SELECT ${RUN_FIELDS} FROM session_runs WHERE id = ?`, id);
    return row ? this.mapRun(row) : undefined;
  }
  finishRun(id: string, status: Exclude<RunStatus, 'running'>, durationMs: number | null, finishedAt = nowIso()): void {
    this.run('UPDATE session_runs SET status = ?, finished_at = ?, duration_ms = ? WHERE id = ? AND status = ?', status, finishedAt, durationMs, id, 'running');
  }
  /**
   * Persists the first stop acknowledgement for a live run. Later requests keep the original timestamp so the recorded
   * latency always describes the user's first Stop. Returns null when the run is already finished.
   */
  requestRunStop(id: string, requestedAt = nowIso()): string | null {
    this.run("UPDATE session_runs SET stop_requested_at = ? WHERE id = ? AND status = 'running' AND stop_requested_at IS NULL", requestedAt, id);
    const row = this.get('SELECT stop_requested_at FROM session_runs WHERE id = ?', id);
    return (row?.stop_requested_at as string | undefined) ?? null;
  }
  setRunChanges(id: string, changes: RunChanges): void {
    this.run('UPDATE session_runs SET changes_summary = ?, changes_diff = ?, changes_diff_truncated = ? WHERE id = ?',
      JSON.stringify(changes.summary), changes.diff, Number(changes.diffTruncated), id);
  }
  getRunChanges(id: string): RunChanges | undefined {
    const row = this.get('SELECT changes_summary, changes_diff, changes_diff_truncated FROM session_runs WHERE id = ?', id);
    if (!row?.changes_summary) return undefined;
    return { summary: JSON.parse(row.changes_summary as string) as RunChangesSummary, diff: (row.changes_diff as string | null) ?? '', diffTruncated: row.changes_diff_truncated === 1 };
  }
  bootstrapRuns(limit = 200): SessionRun[] {
    return this.all(`SELECT ${RUN_FIELDS.split(', ').map(field => `r.${field}`).join(', ')} FROM session_runs r JOIN sessions s ON s.id = r.session_id ${BOOTSTRAP_RUN_ORDER}`, limit).map((row) => this.mapRun(row));
  }
  putToolCall(call: ToolCall): void {
    this.run(`INSERT INTO tool_calls(id, run_id, session_id, provider_id, category, status, data) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id, provider_id) DO UPDATE SET category = excluded.category, status = excluded.status, data = excluded.data`,
      call.id, call.runId, call.sessionId, call.providerId, call.category, call.status, JSON.stringify(call));
  }
  getToolCall(id: string): ToolCall | undefined {
    const row = this.get('SELECT data FROM tool_calls WHERE id = ?', id);
    return row ? withRevisions(JSON.parse(row.data as string) as ToolCall) : undefined;
  }
  listRunTools(runId: string, limit = 1000): ToolCall[] {
    return this.all('SELECT data FROM tool_calls WHERE run_id = ? ORDER BY rowid ASC LIMIT ?', runId, limit).map((row) => withRevisions(JSON.parse(row.data as string) as ToolCall));
  }
  /**
   * Bounded, metadata-only account of what was recorded for one run, read with SQL over the stored tool records so no input or
   * output is loaded. Counts cover every stored call; the listed rows are capped and say so. Nothing here interprets results.
   */
  runReviewEvidence(run: SessionRun): Omit<RunReviewEvidence, 'goalTurn'> {
    const totals = this.get(`SELECT COUNT(*) AS total,
        COALESCE(SUM(status = 'failed'), 0) AS failed, COALESCE(SUM(status = 'interrupted'), 0) AS interrupted, COALESCE(SUM(status = 'running'), 0) AS running,
        COALESCE(SUM(json_extract(data, '$.exitCode') IS NOT NULL AND json_extract(data, '$.exitCode') != 0), 0) AS nonzero,
        COALESCE(SUM(status IN ('failed', 'interrupted') OR (json_extract(data, '$.exitCode') IS NOT NULL AND json_extract(data, '$.exitCode') != 0)), 0) AS problems
      FROM tool_calls WHERE run_id = ?`, run.id) ?? {};
    const counts: Partial<Record<ToolCategory, number>> = {};
    for (const row of this.all('SELECT category, COUNT(*) AS n FROM tool_calls WHERE run_id = ? GROUP BY category', run.id)) counts[row.category as ToolCategory] = Number(row.n);
    const clip = (value: unknown, max: number): string | null => {
      if (typeof value !== 'string') return null;
      const text = redactSecrets(value);
      return text.length > max ? `${text.slice(0, max)}…` : text;
    };
    const number = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null;
    const commandRows = this.all(`SELECT json_extract(data, '$.id') AS id, json_extract(data, '$.name') AS name, substr(json_extract(data, '$.command'), 1, ?) AS command,
        substr(json_extract(data, '$.summary'), 1, ?) AS summary, status, json_extract(data, '$.exitCode') AS exit_code, json_extract(data, '$.durationMs') AS duration_ms, json_extract(data, '$.cwd') AS cwd
      FROM tool_calls WHERE run_id = ? AND category = 'command' ORDER BY rowid ASC LIMIT ?`, RUN_REVIEW_COMMAND_TEXT + 1, 201, run.id, RUN_REVIEW_COMMAND_LIMIT);
    const problemRows = this.all(`SELECT json_extract(data, '$.id') AS id, json_extract(data, '$.name') AS name, category, status, json_extract(data, '$.exitCode') AS exit_code,
        substr(json_extract(data, '$.summary'), 1, 201) AS summary
      FROM tool_calls WHERE run_id = ? AND (status IN ('failed', 'interrupted') OR (json_extract(data, '$.exitCode') IS NOT NULL AND json_extract(data, '$.exitCode') != 0))
      ORDER BY rowid ASC LIMIT ?`, run.id, RUN_REVIEW_PROBLEM_LIMIT);
    const commandTotal = counts.command ?? 0;
    const problemTotal = Number(totals.problems ?? 0);
    const failure = this.providerFailureForRun(run.id);
    return {
      runId: run.id, sessionId: run.sessionId, status: run.status, readAt: nowIso(),
      tools: { total: Number(totals.total ?? 0), counts, failed: Number(totals.failed ?? 0), interrupted: Number(totals.interrupted ?? 0), running: Number(totals.running ?? 0), nonZeroExit: Number(totals.nonzero ?? 0) },
      commands: {
        total: commandTotal, truncated: commandTotal > commandRows.length,
        items: commandRows.map((row) => ({ id: String(row.id), name: String(row.name ?? ''), command: clip(row.command, RUN_REVIEW_COMMAND_TEXT), summary: clip(row.summary, 200) ?? '', status: row.status as ToolStatus, exitCode: number(row.exit_code), durationMs: number(row.duration_ms), cwd: clip(row.cwd, 300) })),
      },
      problems: {
        total: problemTotal, truncated: problemTotal > problemRows.length,
        items: problemRows.map((row) => ({ id: String(row.id), name: String(row.name ?? ''), category: row.category as ToolCategory, status: row.status as ToolStatus, exitCode: number(row.exit_code), summary: clip(row.summary, 200) ?? '' })),
      },
      failure: failure ? { kind: failure.kind, message: clip(failure.message, 1000) ?? '', occurredAt: failure.occurredAt, outcomeUnknown: Boolean(failure.outcomeUnknown) } : null,
    };
  }
  bootstrapToolCalls(runIds: string[], limit = 1000): ToolCall[] {
    if (!runIds.length) return [];
    const rows = this.all(`SELECT t.data FROM tool_calls t JOIN session_runs r ON r.id = t.run_id
      WHERE t.run_id IN (${runIds.map(() => '?').join(',')}) ${BOOTSTRAP_TOOL_ORDER} LIMIT ?`, ...runIds, limit);
    // Full bounded output is loaded on demand when a tool disclosure opens.
    return rows.reverse().map((row) => trimToolCall(JSON.parse(row.data as string) as ToolCall));
  }

  /** Newest recorded workspace event id, or 0. */
  lastEventId(): number {
    return Number(this.get('SELECT MAX(id) AS id FROM events')?.id ?? 0);
  }
  /**
   * One session's share of `bootstrapRuns` and `bootstrapToolCalls`. The global ranking (running first, newest first, 200 runs
   * and 1,000 tool calls across every session) is evaluated on row ids only; just this session's winners are read and mapped,
   * so the result equals the bootstrap's rows for the session without materializing anyone else's.
   */
  sessionBootstrapRunsAndTools(sessionId: string, runLimit = 200, toolLimit = 1000): { runs: SessionRun[]; toolCalls: ToolCall[] } {
    const ranked = this.all(`SELECT r.id AS id, r.session_id AS sid FROM session_runs r JOIN sessions s ON s.id = r.session_id ${BOOTSTRAP_RUN_ORDER}`, runLimit);
    const ownedRunIds = ranked.filter((row) => row.sid === sessionId).map((row) => row.id as string);
    if (!ownedRunIds.length) return { runs: [], toolCalls: [] };
    const byId = new Map(this.all(`SELECT ${RUN_FIELDS} FROM session_runs WHERE id IN (${ownedRunIds.map(() => '?').join(',')})`, ...ownedRunIds).map((row) => [row.id as string, row]));
    const runs = ownedRunIds.map((id) => this.mapRun(byId.get(id)!));
    const rankedTools = this.all(`SELECT t.rowid AS rid, r.session_id AS sid FROM tool_calls t JOIN session_runs r ON r.id = t.run_id
      WHERE t.run_id IN (${ranked.map(() => '?').join(',')}) ${BOOTSTRAP_TOOL_ORDER} LIMIT ?`, ...ranked.map((row) => row.id as string), toolLimit);
    const ownedTools = rankedTools.filter((row) => row.sid === sessionId).map((row) => row.rid as number);
    const toolCalls = ownedTools.length
      ? this.all(`SELECT t.data FROM tool_calls t JOIN session_runs r ON r.id = t.run_id WHERE t.rowid IN (${ownedTools.map(() => '?').join(',')}) ${BOOTSTRAP_TOOL_ORDER}`, ...ownedTools)
        .reverse().map((row) => trimToolCall(JSON.parse(row.data as string) as ToolCall))
      : [];
    return { runs, toolCalls };
  }
  /** Payload column of the rows a bootstrap's global `order`/`limit` selects from `table`, restricted to one session and chosen by rowid first. */
  private sessionBootstrapData(sessionId: string, table: 'session_plans' | 'user_questions', alias: 'p' | 'q', order: string, limit: number): string[] {
    const ranked = this.all(`SELECT ${alias}.rowid AS rid, ${alias}.session_id AS sid FROM ${table} ${alias} JOIN sessions s ON s.id = ${alias}.session_id
      WHERE s.id IN (${VISIBLE_SESSIONS}) ORDER BY ${order} LIMIT ?`, limit);
    const owned = ranked.filter((row) => row.sid === sessionId).map((row) => row.rid as number);
    if (!owned.length) return [];
    return this.all(`SELECT ${alias}.data FROM ${table} ${alias} WHERE ${alias}.rowid IN (${owned.map(() => '?').join(',')}) ORDER BY ${order}`, ...owned)
      .reverse().map((row) => row.data as string);
  }

  // Durable native plans and interactive questions.
  getSessionPlan(id: string): SessionPlan | undefined {
    const row = this.get(`SELECT p.data FROM session_plans p JOIN sessions s ON s.id = p.session_id WHERE p.id = ? AND s.id IN (${VISIBLE_SESSIONS})`, id);
    return row ? JSON.parse(row.data as string) as SessionPlan : undefined;
  }
  getRunPlan(runId: string, providerPlanId: string): SessionPlan | undefined {
    const row = this.get('SELECT data FROM session_plans WHERE run_id = ? AND provider_plan_id = ?', runId, providerPlanId);
    return row ? JSON.parse(row.data as string) as SessionPlan : undefined;
  }
  saveSessionPlan(plan: SessionPlan): SessionPlan {
    this.run(`INSERT INTO session_plans(id, session_id, run_id, provider_plan_id, status, data, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id, provider_plan_id) DO UPDATE SET status = excluded.status, data = excluded.data, updated_at = excluded.updated_at`,
      plan.id, plan.sessionId, plan.runId, plan.providerPlanId, plan.status, JSON.stringify(plan), plan.createdAt, plan.updatedAt);
    this.touch(plan.sessionId);
    return plan;
  }
  updateSessionPlan(plan: SessionPlan): SessionPlan { return this.saveSessionPlan(plan); }
  listSessionPlans(sessionId: string, limit = 100): SessionPlan[] {
    return this.all(`SELECT p.data FROM session_plans p JOIN sessions s ON s.id = p.session_id
      WHERE p.session_id = ? AND s.id IN (${VISIBLE_SESSIONS}) ORDER BY p.rowid DESC LIMIT ?`, sessionId, Math.min(Math.max(limit, 1), 500))
      .reverse().map((row) => JSON.parse(row.data as string) as SessionPlan);
  }
  bootstrapPlans(limit = 300): SessionPlan[] {
    return this.all(`SELECT p.data FROM session_plans p JOIN sessions s ON s.id = p.session_id
      WHERE s.id IN (${VISIBLE_SESSIONS}) ORDER BY ${BOOTSTRAP_PLAN_ORDER} LIMIT ?`, Math.min(Math.max(limit, 1), 1000))
      .reverse().map((row) => JSON.parse(row.data as string) as SessionPlan);
  }
  /** One session's share of `bootstrapPlans`. */
  sessionBootstrapPlans(sessionId: string, limit = 300): SessionPlan[] {
    return this.sessionBootstrapData(sessionId, 'session_plans', 'p', BOOTSTRAP_PLAN_ORDER, Math.min(Math.max(limit, 1), 1000)).map((data) => JSON.parse(data) as SessionPlan);
  }
  interruptExecutingPlans(): void {
    const plans = this.all("SELECT data FROM session_plans WHERE status = 'executing'");
    for (const row of plans) {
      const plan = JSON.parse(row.data as string) as SessionPlan;
      this.saveSessionPlan({ ...plan, status: 'interrupted', updatedAt: nowIso() });
    }
  }

  insertUserQuestion(input: { question: UserQuestion; nativeRequestId: string }): UserQuestion {
    const existing = this.get('SELECT data FROM user_questions WHERE run_id = ? AND native_request_id = ?', input.question.runId, input.nativeRequestId);
    if (existing) return JSON.parse(existing.data as string) as UserQuestion;
    this.run(`INSERT INTO user_questions(id, session_id, run_id, native_request_id, status, data, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`, input.question.id, input.question.sessionId, input.question.runId, input.nativeRequestId,
      input.question.status, JSON.stringify(input.question), input.question.createdAt);
    this.touch(input.question.sessionId);
    return input.question;
  }
  getUserQuestion(id: string): UserQuestion | undefined {
    const row = this.get(`SELECT q.data FROM user_questions q JOIN sessions s ON s.id = q.session_id WHERE q.id = ? AND s.id IN (${VISIBLE_SESSIONS})`, id);
    return row ? JSON.parse(row.data as string) as UserQuestion : undefined;
  }
  listSessionQuestions(sessionId: string, limit = 100): UserQuestion[] {
    return this.all(`SELECT q.data FROM user_questions q JOIN sessions s ON s.id = q.session_id
      WHERE q.session_id = ? AND s.id IN (${VISIBLE_SESSIONS}) ORDER BY q.rowid DESC LIMIT ?`, sessionId, Math.min(Math.max(limit, 1), 500))
      .reverse().map((row) => JSON.parse(row.data as string) as UserQuestion);
  }
  bootstrapQuestions(limit = 300): UserQuestion[] {
    return this.all(`SELECT q.data FROM user_questions q JOIN sessions s ON s.id = q.session_id
      WHERE s.id IN (${VISIBLE_SESSIONS}) ORDER BY ${BOOTSTRAP_QUESTION_ORDER} LIMIT ?`, Math.min(Math.max(limit, 1), 1000))
      .reverse().map((row) => JSON.parse(row.data as string) as UserQuestion);
  }
  /** One session's share of `bootstrapQuestions`. */
  sessionBootstrapQuestions(sessionId: string, limit = 300): UserQuestion[] {
    return this.sessionBootstrapData(sessionId, 'user_questions', 'q', BOOTSTRAP_QUESTION_ORDER, Math.min(Math.max(limit, 1), 1000)).map((data) => JSON.parse(data) as UserQuestion);
  }
  resolveUserQuestion(id: string, status: 'answered' | 'cancelled', answers?: UserInputAnswers, reason?: string): UserQuestion {
    const question = this.getUserQuestion(id);
    if (!question) throw new Error('Question not found');
    const resolvedAt = nowIso();
    const safeAnswers = answers ? Object.fromEntries(Object.entries(answers).filter(([fieldId]) => !question.questions.find((field) => field.id === fieldId)?.secret)) : undefined;
    const updated: UserQuestion = { ...question, status, resolvedAt, ...(safeAnswers ? { answers: safeAnswers } : {}), ...(reason ? { reason } : {}) };
    this.run("UPDATE user_questions SET status = ?, data = ?, resolved_at = ? WHERE id = ? AND status = 'pending'", status, JSON.stringify(updated), resolvedAt, id);
    this.touch(question.sessionId);
    return updated;
  }
  cancelPendingUserQuestions(reason: string, sessionId?: string, runId?: string): UserQuestion[] {
    const clauses = ["status = 'pending'"]; const values: SQLInputValue[] = [];
    if (sessionId) { clauses.push('session_id = ?'); values.push(sessionId); }
    if (runId) { clauses.push('run_id = ?'); values.push(runId); }
    const rows = this.all(`SELECT id FROM user_questions WHERE ${clauses.join(' AND ')}`, ...values);
    return rows.map((row) => this.resolveUserQuestion(row.id as string, 'cancelled', undefined, reason));
  }

  // Bounded recovery metadata. Callers persist only redacted public summaries/references.
  insertRecoveryCheckpoint(checkpoint: RecoveryCheckpoint): void {
    const json = JSON.stringify(checkpoint);
    if (Buffer.byteLength(json) > 64 * 1024) throw new Error('Recovery checkpoint exceeds the durable size bound');
    this.run('INSERT INTO session_checkpoints(id, session_id, run_id, version, reason, checkpoint_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      checkpoint.id, checkpoint.sessionId, checkpoint.runId ?? null, checkpoint.version, checkpoint.reason, json, checkpoint.capturedAt);
    this.run(`DELETE FROM session_checkpoints WHERE session_id = ? AND id NOT IN (
      SELECT id FROM session_checkpoints WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 20
    )`, checkpoint.sessionId, checkpoint.sessionId);
    this.touch();
  }
  latestRecoveryCheckpoint(sessionId: string): RecoveryCheckpoint | null {
    const row = this.get('SELECT checkpoint_json FROM session_checkpoints WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1', sessionId);
    return row ? JSON.parse(row.checkpoint_json as string) as RecoveryCheckpoint : null;
  }
  insertProviderFailure(sessionId: string, runId: string, failure: ProviderFailure, updatedAt: string): void {
    const json = JSON.stringify(failure);
    if (Buffer.byteLength(json) > 8 * 1024) throw new Error('Provider failure record exceeds the durable size bound');
    this.run(`INSERT INTO session_failures(id, session_id, run_id, failure_json, updated_at, resolved_at) VALUES (?, ?, ?, ?, ?, NULL)
      ON CONFLICT(session_id, run_id) DO UPDATE SET failure_json = excluded.failure_json, updated_at = excluded.updated_at, resolved_at = NULL`,
      failure.id, sessionId, runId, json, updatedAt);
    this.run(`DELETE FROM session_failures WHERE session_id = ? AND id NOT IN (
      SELECT id FROM session_failures WHERE session_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 20
    )`, sessionId, sessionId);
    this.touch();
  }
  latestProviderFailure(sessionId: string): ProviderFailure | null {
    const row = this.get('SELECT failure_json FROM session_failures WHERE session_id = ? AND resolved_at IS NULL ORDER BY updated_at DESC, rowid DESC LIMIT 1', sessionId);
    return row ? JSON.parse(row.failure_json as string) as ProviderFailure : null;
  }
  providerFailureForRun(runId: string): ProviderFailure | null {
    const row = this.get('SELECT failure_json FROM session_failures WHERE run_id = ?', runId);
    return row ? JSON.parse(row.failure_json as string) as ProviderFailure : null;
  }
  clearProviderFailures(sessionId: string): void {
    this.run('UPDATE session_failures SET resolved_at = ? WHERE session_id = ? AND resolved_at IS NULL', nowIso(), sessionId);
    this.touch();
  }
  recoveryToolSummaries(sessionId: string, limit = 100): Array<{ id: string; name: string; status: ToolCall['status']; summary: string }> {
    return this.all(`SELECT json_extract(t.data, '$.id') AS id, json_extract(t.data, '$.name') AS name,
        json_extract(t.data, '$.status') AS status, json_extract(t.data, '$.summary') AS summary
      FROM tool_calls t JOIN session_runs r ON r.id = t.run_id
      WHERE r.session_id = ? AND json_extract(t.data, '$.status') IN ('running', 'interrupted')
      ORDER BY t.rowid DESC LIMIT ?`, sessionId, Math.min(Math.max(limit, 1), 100)).map((row) => ({
        id: row.id as string, name: row.name as string, status: row.status as ToolCall['status'], summary: row.summary as string,
      }));
  }
  recoveryErrorMessages(sessionId: string, limit = 20): Array<{ id: string; runId: string | null; content: string }> {
    return this.all(`SELECT id, run_id, substr(content, 1, 1000) AS content FROM messages WHERE session_id = ? AND role = 'system' AND kind = 'error'
      ORDER BY seq DESC LIMIT ?`, sessionId, Math.min(Math.max(limit, 1), 100)).map((row) => ({
        id: row.id as string, runId: (row.run_id as string | null) ?? null, content: row.content as string,
    }));
  }
  recoveryLatestUserMessage(sessionId: string): string | null {
    const row = this.get("SELECT substr(content, 1, 2000) AS content FROM messages WHERE session_id = ? AND role = 'user' ORDER BY seq DESC LIMIT 1", sessionId);
    return row ? row.content as string : null;
  }
  recoveryTasksForSession(sessionId: string): Array<{ id: string; title: string; description: string; acceptanceCriteria: string; status: TaskStatus }> {
    return this.all(`SELECT id, substr(title, 1, 300) AS title, substr(description, 1, 1000) AS description,
        substr(acceptance_criteria, 1, 1000) AS acceptance_criteria, status FROM tasks
      WHERE session_id = ? ORDER BY updated_at DESC, created_at DESC, rowid DESC LIMIT 100`, sessionId).map((row) => ({
        id: row.id as string, title: row.title as string, description: row.description as string,
        acceptanceCriteria: row.acceptance_criteria as string, status: row.status as TaskStatus,
      }));
  }
  recoveryPendingApprovals(sessionId: string): Array<{ id: string; tool: string; description: string }> {
    return this.all("SELECT id, tool, substr(description, 1, 1000) AS description FROM approvals WHERE session_id = ? AND status = 'pending' ORDER BY created_at DESC, rowid DESC LIMIT 100", sessionId).map((row) => ({
      id: row.id as string, tool: row.tool as string, description: row.description as string,
    }));
  }
  recoveryArtifactReferences(sessionId: string, limit = 100): Array<{ id: string; path: string; revision: string; taskId: string | null }> {
    return this.all(`SELECT a.id, a.path, a.commit_id, a.task_id FROM group_artifacts a
      JOIN group_members m ON m.group_id = a.group_id WHERE m.session_id = ?
      ORDER BY a.created_at DESC, a.rowid DESC LIMIT ?`, sessionId, Math.min(Math.max(limit, 1), 100)).map((row) => ({
        id: row.id as string, path: row.path as string, revision: row.commit_id as string, taskId: (row.task_id as string | null) ?? null,
      }));
  }
  activeRunSessionIds(): string[] {
    return this.all("SELECT DISTINCT session_id FROM session_runs WHERE status = 'running'").map((row) => row.session_id as string);
  }
  activeRuns(): SessionRun[] {
    return this.all(`SELECT ${RUN_FIELDS} FROM session_runs WHERE status = 'running' ORDER BY started_at, rowid`).map((row) => this.mapRun(row));
  }
  taskIdForRun(runId: string): string | null {
    const row = this.get(`SELECT payload FROM events WHERE type = 'session.run.started' AND json_extract(payload, '$.runId') = ? ORDER BY id DESC LIMIT 1`, runId);
    if (!row) return null;
    try {
      const payload = JSON.parse(row.payload as string) as Record<string, unknown>;
      return typeof payload.taskId === 'string' ? payload.taskId : null;
    } catch { return null; }
  }
  enqueueSessionResume(input: { runId: string; sessionId: string; reason: string; taskId?: string | null }): void {
    this.run(`INSERT OR IGNORE INTO session_resume_queue(run_id,session_id,reason,created_at,attempts,state,task_id)
      VALUES(?,?,?,?,0,'queued',?)`, input.runId, input.sessionId, input.reason, nowIso(), input.taskId ?? null);
  }
  queuedSessionResumes(): SessionResumeEntry[] {
    // Requeued rows keep their legacy attempts=1 flag, so selection depends only on the durable state.
    return this.all("SELECT * FROM session_resume_queue WHERE state = 'queued' ORDER BY created_at, rowid").map((row) => ({
      runId: row.run_id as string, sessionId: row.session_id as string, reason: row.reason as string, createdAt: row.created_at as string,
      attempts: row.attempts as number, claims: (row.claims as number | null) ?? 0, state: row.state as SessionResumeEntry['state'], taskId: (row.task_id as string | null) ?? null,
      resumedRunId: (row.resumed_run_id as string | null) ?? null, skippedReason: (row.skipped_reason as string | null) ?? null,
    }));
  }
  claimSessionResume(runId: string): boolean {
    return Number(this.db.prepare("UPDATE session_resume_queue SET state='starting',attempts=1,claims=claims+1 WHERE run_id=? AND state='queued'").run(runId).changes) === 1;
  }
  /**
   * Marks the interrupted resume as resumed inside the run-insert transaction. Returns the changed row count so the
   * caller can roll the whole run back when the claim was not in the expected 'starting' state.
   */
  markSessionResumeStarted(runId: string, resumedRunId: string): number {
    return Number(this.db.prepare("UPDATE session_resume_queue SET state='resumed',resumed_run_id=?,skipped_reason=NULL WHERE run_id=? AND state='starting'").run(resumedRunId, runId).changes);
  }
  finishSessionResume(runId: string, outcome: { resumedRunId: string } | { skippedReason: string }): void {
    if ('resumedRunId' in outcome) {
      // The runtime writes the resumed outcome atomically with the run row; this remains for callers outside that path.
      this.run("UPDATE session_resume_queue SET state='resumed',resumed_run_id=?,skipped_reason=NULL WHERE run_id=? AND state='starting'", outcome.resumedRunId, runId);
    } else {
      // A row already marked 'resumed' is never downgraded: the run it names already exists.
      this.run("UPDATE session_resume_queue SET state='skipped',skipped_reason=? WHERE run_id=? AND state IN ('queued','starting')", outcome.skippedReason, runId);
    }
  }
  /**
   * Resolves entries left in 'starting' by a process that stopped before its run-insert transaction committed. Such a
   * row provably never inserted a run, so it can be retried; a row claimed too often is skipped instead.
   */
  recoverStartingSessionResumes(): Array<{ entry: SessionResumeEntry; outcome: 'requeued' | 'claim-limit' }> {
    const rows = this.all("SELECT * FROM session_resume_queue WHERE state='starting'");
    return rows.map((row) => {
      const runId = row.run_id as string;
      const claims = (row.claims as number | null) ?? 0;
      const outcome = claims >= RESUME_CLAIM_LIMIT ? 'claim-limit' as const : 'requeued' as const;
      if (outcome === 'claim-limit') this.run("UPDATE session_resume_queue SET state='skipped',skipped_reason='resume-claim-limit' WHERE run_id=? AND state='starting'", runId);
      else this.run("UPDATE session_resume_queue SET state='queued' WHERE run_id=? AND state='starting'", runId);
      const entry: SessionResumeEntry = {
        runId, sessionId: row.session_id as string, reason: row.reason as string, createdAt: row.created_at as string,
        attempts: row.attempts as number, claims, state: outcome === 'claim-limit' ? 'skipped' : 'queued', taskId: (row.task_id as string | null) ?? null,
        resumedRunId: (row.resumed_run_id as string | null) ?? null, skippedReason: outcome === 'claim-limit' ? 'resume-claim-limit' : null,
      };
      return { entry, outcome };
    });
  }
  /** Writes the durable worktree intent before Git creates the worktree or branch. */
  reserveWorktree(input: Omit<WorktreeReservation, 'createdAt'>): void {
    this.run(`INSERT OR REPLACE INTO worktree_reservations(session_id,project_id,repo_path,worktree_path,branch,base_revision,created_at)
      VALUES(?,?,?,?,?,?,?)`, input.sessionId, input.projectId, input.repoPath, input.worktreePath, input.branch, input.baseRevision, nowIso());
  }
  deleteWorktreeReservation(sessionId: string): void {
    this.run('DELETE FROM worktree_reservations WHERE session_id=?', sessionId);
  }
  listWorktreeReservations(): WorktreeReservation[] {
    return this.all('SELECT * FROM worktree_reservations ORDER BY created_at, rowid').map((row) => ({
      sessionId: row.session_id as string, projectId: row.project_id as string, repoPath: row.repo_path as string,
      worktreePath: row.worktree_path as string, branch: row.branch as string, baseRevision: row.base_revision as string,
      createdAt: row.created_at as string,
    }));
  }
  isTeamProxySession(sessionId: string): boolean {
    return Boolean(this.get('SELECT 1 AS found FROM mingle_team_proxy_sessions WHERE session_id=?', sessionId));
  }
  isTeamDeviceDeliveryRun(runId: string): boolean {
    return Boolean(this.get('SELECT 1 AS found FROM mingle_team_device_deliveries WHERE run_id=?', runId));
  }
  isGroupSession(sessionId: string): boolean {
    return Boolean(this.get('SELECT 1 AS found FROM group_members WHERE session_id=? AND removed_at IS NULL', sessionId));
  }
  recoverRuns(): void {
    const at = nowIso();
    for (const row of this.all("SELECT id FROM session_runs WHERE status = 'running'")) {
      const id = row.id as string;
      this.finishRun(id, 'interrupted', null, at);
      for (const tool of this.listRunTools(id, 100_000)) {
        if (tool.status === 'running') this.putToolCall({ ...tool, status: 'interrupted', finishedAt: at, durationMs: null, revision: (tool.revision ?? 0) + 1 });
      }
    }
  }

  // messages
  listQueuedMessages(sessionId: string): QueuedMessage[] { return this.all('SELECT * FROM queued_messages WHERE session_id=? ORDER BY created_at,id', sessionId).map((r) => ({ id:r.id as string, sessionId:r.session_id as string, content:r.content as string, intent:r.intent as QueuedMessage['intent'], ...(r.memory_mode === 'exclude' ? { memory:'exclude' as const } : {}), skills:JSON.parse(r.skills_json as string) as string[], attachmentIds:JSON.parse(r.attachment_ids_json as string) as string[], contextRefs:JSON.parse(r.context_refs_json as string) as QueuedMessage['contextRefs'], createdAt:r.created_at as string, ...(r.kind === 'subagent-result' ? { kind:'subagent-result' as const, subagentId:(r.subagent_id as string | null) ?? undefined } : {}), ...(r.dispatch_requested_at ? { dispatching:true as const } : {}), ...(r.client_request_id ? { clientRequestId:r.client_request_id as string } : {}) })); }
  enqueueMessage(input: Omit<QueuedMessage, 'createdAt'> & { createdAt?: string }): QueuedMessage { const previous=this.listQueuedMessages(input.sessionId).at(-1)?.createdAt; const candidate=input.createdAt??nowIso(); const createdAt=previous && candidate<=previous ? new Date(Date.parse(previous)+1).toISOString() : candidate; this.run('INSERT INTO queued_messages(id,session_id,content,intent,skills_json,attachment_ids_json,context_refs_json,created_at,memory_mode,kind,subagent_id,client_request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',input.id,input.sessionId,input.content,input.intent,JSON.stringify(input.skills),JSON.stringify(input.attachmentIds),JSON.stringify(input.contextRefs),createdAt,input.memory==='exclude'?'exclude':'include',input.kind??null,input.subagentId??null,input.clientRequestId??null); this.touch(input.sessionId); return this.listQueuedMessages(input.sessionId).find((m)=>m.id===input.id)!; }
  enqueueMessageFront(input: Omit<QueuedMessage, 'createdAt'> & { createdAt?: string }): QueuedMessage { const first=this.listQueuedMessages(input.sessionId)[0]?.createdAt; const candidate=input.createdAt??nowIso(); const createdAt=first && candidate>=first ? new Date(Date.parse(first)-1).toISOString() : candidate; this.run('INSERT INTO queued_messages(id,session_id,content,intent,skills_json,attachment_ids_json,context_refs_json,created_at,memory_mode,kind,subagent_id,client_request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',input.id,input.sessionId,input.content,input.intent,JSON.stringify(input.skills),JSON.stringify(input.attachmentIds),JSON.stringify(input.contextRefs),createdAt,input.memory==='exclude'?'exclude':'include',input.kind??null,input.subagentId??null,input.clientRequestId??null); this.touch(input.sessionId); return this.listQueuedMessages(input.sessionId).find((m)=>m.id===input.id)!; }
  updateQueuedMessage(sessionId:string,id:string,content:string,expectedContent?:string): QueuedMessage | undefined { const result=this.db.prepare('UPDATE queued_messages SET content=? WHERE id=? AND session_id=? AND dispatch_requested_at IS NULL AND (? IS NULL OR content=?)').run(content,id,sessionId,expectedContent ?? null,expectedContent ?? null);if(Number(result.changes)!==1)return undefined;this.touch(sessionId);return this.listQueuedMessages(sessionId).find((m)=>m.id===id); }
  removeQueuedMessage(sessionId:string,id:string): void { this.run('DELETE FROM queued_messages WHERE id=? AND session_id=? AND dispatch_requested_at IS NULL',id,sessionId);this.touch(sessionId); }
  /** Send now: durably marks an undispatched item. Returns false when it is missing or already dispatching. */
  markQueuedMessageDispatching(sessionId:string,id:string): boolean { const changes=Number(this.db.prepare('UPDATE queued_messages SET dispatch_requested_at=? WHERE id=? AND session_id=? AND dispatch_requested_at IS NULL').run(nowIso(),id,sessionId).changes); if(changes===1)this.touch(sessionId); return changes===1; }
  /**
   * Deletes a queued item as the replacement run is inserted. Callers run it inside the run's transaction, so the prompt
   * and its attachments leave the queue only together with the durable run. Returns the number of rows removed.
   */
  consumeQueuedMessage(sessionId:string,id:string): number { const changes=Number(this.db.prepare('DELETE FROM queued_messages WHERE id=? AND session_id=?').run(id,sessionId).changes); if(changes===1)this.touch(sessionId); return changes; }
  /** Clears a dispatch mark and keeps the item at the front of the queue. Returns false when it is no longer queued. */
  releaseQueuedMessage(sessionId:string,id:string): boolean {
    const queue=this.listQueuedMessages(sessionId);
    const item=queue.find((m)=>m.id===id); if(!item) return false;
    const first=queue.find((m)=>m.id!==id)?.createdAt;
    const createdAt=first && item.createdAt>=first ? new Date(Date.parse(first)-1).toISOString() : item.createdAt;
    this.run('UPDATE queued_messages SET dispatch_requested_at=NULL, created_at=? WHERE id=? AND session_id=?',createdAt,id,sessionId);
    this.touch(sessionId);
    return true;
  }
  /** Restart recovery: a dispatch mark means its replacement run never became durable, so every such item is released. */
  recoverDispatchingQueuedMessages(): number {
    const rows=this.all('SELECT id, session_id FROM queued_messages WHERE dispatch_requested_at IS NOT NULL ORDER BY created_at DESC, id DESC');
    // Newest first: each release moves its item ahead of the others, so the oldest ends up at the front.
    for (const row of rows) this.releaseQueuedMessage(row.session_id as string, row.id as string);
    return rows.length;
  }
  insertMessage(input: { id?: string; sessionId: string; role: Message['role']; content: string; kind?: string | null; runId?: string; createdAt?: string; contextRefs?: Message['contextRefs']; clientRequest?: ClientRequest }): Message {
    const id = input.id ?? newId('msg');
    const createdAt = input.createdAt ?? nowIso();
    this.run('INSERT INTO messages(id, session_id, role, content, kind, created_at, run_id, context_refs_json, client_request_id, client_request_fingerprint) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', id, input.sessionId, input.role, input.content, input.kind ?? null, createdAt, input.runId ?? null, input.contextRefs?.length ? JSON.stringify(input.contextRefs) : null, input.clientRequest?.id ?? null, input.clientRequest?.fingerprint ?? null);
    return this.getMessage(id)!;
  }
  /** The send already stored under this client request ID in the session, if any. Queued items are checked first. */
  findSendReplay(sessionId: string, clientRequestId: string): SendReplay | undefined {
    const queuedRow = this.get('SELECT id FROM queued_messages WHERE session_id = ? AND client_request_id = ?', sessionId, clientRequestId);
    if (queuedRow) {
      const queued = this.listQueuedMessages(sessionId).find((item) => item.id === queuedRow.id);
      if (queued) return { kind: 'queued', queued, fingerprint: sendRequestFingerprint(queued) };
    }
    const row = this.get('SELECT id, client_request_fingerprint FROM messages WHERE session_id = ? AND client_request_id = ?', sessionId, clientRequestId);
    if (!row) return undefined;
    const message = this.getMessage(row.id as string);
    return message ? { kind: 'message', message, fingerprint: (row.client_request_fingerprint as string | null) ?? null } : undefined;
  }
  getMessage(id: string): Message | undefined {
    const row = this.get('SELECT * FROM messages WHERE id = ?', id);
    return row ? this.withAttachments([mapMessage(row)])[0] : undefined;
  }
  latestFailedUserMessage(sessionId: string): Message | undefined {
    const row = this.get(`SELECT m.* FROM messages m JOIN session_runs r ON r.id = m.run_id
      WHERE m.session_id = ? AND m.role = 'user' AND r.session_id = m.session_id AND r.user_message_id = m.id AND r.status = 'failed'
      ORDER BY m.seq DESC LIMIT 1`, sessionId);
    return row ? this.withAttachments([mapMessage(row)])[0] : undefined;
  }
  /** Adds attachment metadata (never bytes or paths) to human messages that have linked files. */
  private withAttachments(messages: Message[]): Message[] {
    const ids = messages.filter((message) => message.role === 'user').map((message) => message.id);
    if (!ids.length) return messages;
    const refs = new AttachmentRepo(this.db).refsForOwners('message', ids);
    if (!refs.size) return messages;
    return messages.map((message) => refs.has(message.id) ? { ...message, attachments: refs.get(message.id)! } : message);
  }
  updateMessage(id: string, patch: { content?: string; kind?: string | null }): void {
    if (patch.content !== undefined) this.run('UPDATE messages SET content = ? WHERE id = ?', patch.content, id);
    if (patch.kind !== undefined) this.run('UPDATE messages SET kind = ? WHERE id = ?', patch.kind, id);
  }
  /** Whether `messageId` is a stored message of this session; the only valid kind of `beforeId` cursor. */
  hasSessionMessage(sessionId: string, messageId: string): boolean {
    return this.get('SELECT 1 AS found FROM messages WHERE id = ? AND session_id = ?', messageId, sessionId) !== undefined;
  }
  /**
   * Newest `limit` messages of a session, oldest first; with `beforeId`, the newest ones stored before that message.
   * A cursor that is not a message of this session yields nothing, never the newest page.
   */
  listMessages(sessionId: string, options: { limit?: number; beforeId?: string } = {}): Message[] {
    const limit = Math.min(Math.max(options.limit ?? 500, 1), 2000);
    let rows: Array<Record<string, unknown>>;
    if (options.beforeId !== undefined) {
      const before = this.get('SELECT seq FROM messages WHERE id = ? AND session_id = ?', options.beforeId, sessionId)?.seq as number | undefined;
      if (before === undefined) return [];
      rows = this.all('SELECT * FROM messages WHERE session_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?', sessionId, before, limit);
    } else {
      rows = this.all('SELECT * FROM messages WHERE session_id = ? ORDER BY seq DESC LIMIT ?', sessionId, limit);
    }
    return this.withAttachments(rows.reverse().map(mapMessage));
  }
  /** Most recent `perSession` messages of every active session, oldest first within each session. */
  bootstrapMessages(perSession: number): Message[] {
    const rows = this.all(
      `SELECT m.* FROM messages m JOIN sessions s ON s.id = m.session_id AND s.id IN (${VISIBLE_SESSIONS})
       WHERE m.seq IN (SELECT seq FROM messages m2 WHERE m2.session_id = m.session_id ORDER BY seq DESC LIMIT ?) ORDER BY m.seq ASC`,
      perSession,
    );
    return this.withAttachments(rows.map(mapMessage));
  }
  unconsumedHandoffs(sessionId: string): Array<Message & { seq: number }> {
    return this.all("SELECT * FROM messages WHERE session_id = ? AND kind = 'handoff' AND consumed_at IS NULL ORDER BY seq ASC", sessionId).map((r) => ({ ...mapMessage(r), seq: r.seq as number }));
  }
  markConsumed(ids: string[]): void {
    const at = nowIso();
    for (const id of ids) this.run('UPDATE messages SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL', at, id);
  }
  finalizeStreamingMessages(kind: string): number {
    const rows = this.all("SELECT id FROM messages WHERE kind = 'streaming'");
    for (const row of rows) this.run('UPDATE messages SET kind = ? WHERE id = ?', kind, row.id as string);
    return rows.length;
  }

  // events
  recordEvent(input: { projectId?: string | null; sessionId?: string | null; type: string; summary: string; payload?: Record<string, unknown> }): WorkspaceEvent {
    const createdAt = nowIso();
    const result = this.db.prepare('INSERT INTO events(project_id, session_id, type, summary, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(input.projectId ?? null, input.sessionId ?? null, input.type, input.summary, JSON.stringify(input.payload ?? {}), createdAt);
    const event = mapEvent(this.get('SELECT * FROM events WHERE id = ?', Number(result.lastInsertRowid))!);
    for (const listener of this.listeners) listener(event);
    return event;
  }
  listEvents(options: { after?: number; projectId?: string; limit?: number } = {}): WorkspaceEvent[] {
    const limit = Math.min(Math.max(options.limit ?? 1000, 1), 5000);
    const after = options.after ?? 0;
    const rows = options.projectId
      ? this.all(`SELECT * FROM events WHERE id > ? AND (project_id IS NULL OR project_id IN (${VISIBLE_PROJECTS})) AND (project_id = ? OR project_id IS NULL) ORDER BY id ASC LIMIT ?`, after, options.projectId, limit)
      : this.all(`SELECT * FROM events WHERE id > ? AND (project_id IS NULL OR project_id IN (${VISIBLE_PROJECTS})) ORDER BY id ASC LIMIT ?`, after, limit);
    return rows.map(mapEvent);
  }
  recentEvents(limit: number): WorkspaceEvent[] {
    return this.all(`SELECT * FROM events WHERE project_id IS NULL OR project_id IN (${VISIBLE_PROJECTS}) ORDER BY id DESC LIMIT ?`, limit).reverse().map(mapEvent);
  }

  // approvals
  insertApproval(input: { sessionId: string; tool: string; description: string; input: Record<string, unknown> }): Approval {
    const id = newId('apr');
    this.run('INSERT INTO approvals(id, session_id, tool, description, input, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', id, input.sessionId, input.tool, input.description, JSON.stringify(input.input), 'pending', nowIso());
    return this.getApproval(id)!;
  }
  getApproval(id: string): Approval | undefined {
    const row = this.get('SELECT * FROM approvals WHERE id = ?', id);
    return row ? mapApproval(row) : undefined;
  }
  resolveApproval(id: string, status: 'approved' | 'denied', resolution: string): Approval {
    this.run("UPDATE approvals SET status = ?, resolved_at = ?, resolution = ? WHERE id = ? AND status = 'pending'", status, nowIso(), resolution, id);
    return this.getApproval(id)!;
  }
  pendingApprovals(sessionId?: string): Approval[] {
    const rows = sessionId
      ? this.all(`SELECT * FROM approvals WHERE status = 'pending' AND session_id IN (${VISIBLE_SESSIONS}) AND session_id = ? ORDER BY created_at ASC, rowid ASC`, sessionId)
      : this.all(`SELECT * FROM approvals WHERE status = 'pending' AND session_id IN (${VISIBLE_SESSIONS}) ORDER BY created_at ASC, rowid ASC`);
    return rows.map(mapApproval);
  }
  bootstrapApprovals(resolvedLimit: number): Approval[] {
    const pending = this.pendingApprovals();
    const resolved = this.all(`SELECT * FROM approvals WHERE status <> 'pending' AND session_id IN (${VISIBLE_SESSIONS}) ORDER BY rowid DESC LIMIT ?`, resolvedLimit).reverse().map(mapApproval);
    return [...resolved, ...pending];
  }
  /** One session's share of `bootstrapApprovals`: every pending approval (never capped) plus its rows among the newest `resolvedLimit` resolved ones. */
  sessionBootstrapApprovals(sessionId: string, resolvedLimit: number): Approval[] {
    const recent = this.all(`SELECT id, session_id FROM approvals WHERE status <> 'pending' AND session_id IN (${VISIBLE_SESSIONS}) ORDER BY rowid DESC LIMIT ?`, resolvedLimit)
      .filter((row) => row.session_id === sessionId).map((row) => row.id as string);
    const resolved = recent.length
      ? this.all(`SELECT * FROM approvals WHERE id IN (${recent.map(() => '?').join(',')}) ORDER BY rowid DESC`, ...recent).reverse().map(mapApproval)
      : [];
    return [...resolved, ...this.pendingApprovals(sessionId)];
  }

  // settings
  getSettings(): AppSettings {
    const settings: AppSettings = { ...DEFAULT_SETTINGS };
    for (const row of this.all('SELECT key, value FROM settings')) {
      if ((row.key as string) in settings) (settings as unknown as Record<string, unknown>)[row.key as string] = JSON.parse(row.value as string);
    }
    return settings;
  }
  updateSettings(patch: Partial<AppSettings>): AppSettings {
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined || !(key in DEFAULT_SETTINGS)) continue;
      this.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value));
    }
    return this.getSettings();
  }

  providerUpdateDismissed(provider: string, version: string): boolean {
    return this.all('SELECT 1 AS found FROM provider_update_dismissals WHERE provider = ? AND version = ?', provider, version).length > 0;
  }
  dismissProviderUpdate(provider: string, version: string): void {
    this.run('INSERT INTO provider_update_dismissals(provider, version, dismissed_at) VALUES (?, ?, ?) ON CONFLICT(provider,version) DO UPDATE SET dismissed_at=excluded.dismissed_at', provider, version, new Date().toISOString());
    this.run('DELETE FROM provider_update_dismissals WHERE provider=? AND version NOT IN (SELECT version FROM provider_update_dismissals WHERE provider=? ORDER BY dismissed_at DESC LIMIT 8)', provider, provider);
  }
  getProviderUpdateChecks(): Record<string, unknown> {
    return Object.fromEntries(this.all('SELECT provider, data_json FROM provider_update_checks').map((row) => [row.provider as string, JSON.parse(row.data_json as string)]));
  }
  saveProviderUpdateCheck(provider: string, data: unknown): void {
    const checkedAt = typeof data === 'object' && data && 'checkedAt' in data ? String((data as { checkedAt: unknown }).checkedAt) : new Date().toISOString();
    this.run('INSERT INTO provider_update_checks(provider,data_json,checked_at) VALUES (?,?,?) ON CONFLICT(provider) DO UPDATE SET data_json=excluded.data_json, checked_at=excluded.checked_at', provider, JSON.stringify(data), checkedAt);
  }

  // tasks
  private depsOf(taskId: string): string[] {
    return this.all('SELECT depends_on FROM task_deps WHERE task_id = ? ORDER BY rowid ASC', taskId).map((r) => r.depends_on as string);
  }
  private mapTask(r: Row): Task {
    return {
      id: r.id as string, projectId: r.project_id as string, title: r.title as string, description: r.description as string,
      acceptanceCriteria: r.acceptance_criteria as string, sessionId: (r.session_id as string | null) ?? null, dependsOn: this.depsOf(r.id as string),
      source: this.getTaskSource(r.id as string), status: r.status as TaskStatus, createdAt: r.created_at as string, updatedAt: r.updated_at as string,
    };
  }
  getTaskSource(taskId: string): TaskSource | undefined {
    const row = this.get('SELECT data FROM task_sources WHERE task_id = ?', taskId);
    return row ? JSON.parse(row.data as string) as TaskSource : undefined;
  }
  findSourcedTask(projectId: string, key: string): Task | undefined {
    const row = this.get('SELECT t.* FROM tasks t JOIN task_sources s ON s.task_id = t.id WHERE s.project_id = ? AND s.source_key = ?', projectId, key);
    return row ? this.mapTask(row) : undefined;
  }
  setTaskSource(taskId: string, source: TaskSource): void {
    const task = this.getTask(taskId);
    if (!task) throw new Error('Task not found');
    this.run('INSERT INTO task_sources(task_id,project_id,source_key,data) VALUES (?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET source_key=excluded.source_key,data=excluded.data', taskId, task.projectId, source.key, JSON.stringify(source));
  }
  getProjectContext(projectId: string): ProjectContext | undefined {
    const row = this.get('SELECT data FROM project_context WHERE project_id = ?', projectId);
    return row ? JSON.parse(row.data as string) as ProjectContext : undefined;
  }
  setProjectContext(projectId: string, context: ProjectContext): void {
    this.run('INSERT INTO project_context(project_id,data) VALUES (?,?) ON CONFLICT(project_id) DO UPDATE SET data=excluded.data', projectId, JSON.stringify(context));
  }
  insertTask(input: NewTask): Task {
    const id = input.id ?? newId('tsk');
    const now = nowIso();
    this.run('INSERT INTO tasks(id, project_id, title, description, acceptance_criteria, session_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', id, input.projectId, input.title, input.description, input.acceptanceCriteria, input.sessionId, input.status, now, now);
    for (const dep of input.dependsOn) this.run('INSERT INTO task_deps(task_id, depends_on) VALUES (?, ?)', id, dep);
    return this.getTask(id)!;
  }
  getTask(id: string): Task | undefined {
    const row = this.get(`SELECT * FROM tasks WHERE id = ? AND project_id IN (${VISIBLE_PROJECTS})`, id);
    return row ? this.mapTask(row) : undefined;
  }
  listTasks(projectId?: string): Task[] {
    const rows = projectId ? this.all(`SELECT * FROM tasks WHERE project_id = ? AND project_id IN (${VISIBLE_PROJECTS}) ORDER BY created_at ASC, rowid ASC`, projectId) : this.all(`SELECT * FROM tasks WHERE project_id IN (${VISIBLE_PROJECTS}) ORDER BY created_at ASC, rowid ASC`);
    return rows.map((r) => this.mapTask(r));
  }
  updateTask(id: string, patch: { title?: string; description?: string; acceptanceCriteria?: string; sessionId?: string | null; status?: TaskStatus; dependsOn?: string[] }): Task {
    const sets: string[] = ['updated_at = ?'];
    const params: SQLInputValue[] = [nowIso()];
    const columns: Array<[keyof typeof patch, string]> = [['title', 'title'], ['description', 'description'], ['acceptanceCriteria', 'acceptance_criteria'], ['sessionId', 'session_id'], ['status', 'status']];
    for (const [key, column] of columns) {
      if (patch[key] === undefined) continue;
      sets.push(`${column} = ?`);
      params.push(patch[key] as SQLInputValue);
    }
    this.run(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`, ...params, id);
    if (patch.dependsOn) {
      this.run('DELETE FROM task_deps WHERE task_id = ?', id);
      for (const dep of patch.dependsOn) this.run('INSERT INTO task_deps(task_id, depends_on) VALUES (?, ?)', id, dep);
    }
    return this.getTask(id)!;
  }
  dependentsOf(taskId: string): Task[] {
    return this.all(`SELECT t.* FROM tasks t JOIN task_deps d ON d.task_id = t.id WHERE d.depends_on = ? AND t.project_id IN (${VISIBLE_PROJECTS}) ORDER BY t.rowid ASC`, taskId).map((r) => this.mapTask(r));
  }
  tasksInStatus(status: TaskStatus): Task[] {
    return this.all(`SELECT * FROM tasks WHERE status = ? AND project_id IN (${VISIBLE_PROJECTS})`, status).map((r) => this.mapTask(r));
  }
  unassignTasksOfSession(sessionId: string): Task[] {
    const tasks = this.all('SELECT * FROM tasks WHERE session_id = ?', sessionId).map((r) => this.mapTask(r));
    this.run('UPDATE tasks SET session_id = NULL, updated_at = ? WHERE session_id = ?', nowIso(), sessionId);
    return tasks;
  }

  counts(): { projects: number; sessions: number; tasks: number; events: number; pendingApprovals: number } {
    const n = (sql: string) => Number((this.get(sql) as Row).n);
    return {
      projects: n('SELECT COUNT(*) AS n FROM projects WHERE archived_at IS NULL'),
      sessions: n(`SELECT COUNT(*) AS n FROM sessions WHERE id IN (${VISIBLE_SESSIONS})`),
      tasks: n(`SELECT COUNT(*) AS n FROM tasks WHERE project_id IN (${VISIBLE_PROJECTS})`),
      // Events are append-only (enforced by triggers), so the newest id is the total without a scan.
      events: n('SELECT COALESCE(MAX(id), 0) AS n FROM events'),
      pendingApprovals: n(`SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending' AND session_id IN (${VISIBLE_SESSIONS})`),
    };
  }

  close(): void {
    try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* ignore */ }
    this.db.close();
  }
}
