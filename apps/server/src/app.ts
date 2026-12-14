import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { ZodError } from 'zod';
import { type ConfigOptions, type ServerConfig, resolveConfig } from './config.ts';
import { openDatabase } from './db.ts';
import { seedExampleWorkspace } from './example.ts';
import { HandoffService } from './handoffs.ts';
import { Hub } from './hub.ts';
import { ProviderService } from './provider-service.ts';
import { ProviderUpdateService } from './provider-update/service.ts';
import { buildRouter, type Services } from './routes.ts';
import { SessionRuntime, type RuntimeOptions } from './runtime.ts';
import { Security } from './security.ts';
import { REMOTE_ACCESS_LOGIN_KEY, RemoteAccess, type RemoteAccessSecurity } from './remote-access.ts';
import { serveStatic } from './static.ts';
import { Store } from './store.ts';
import { TaskService } from './tasks.ts';
import { TerminalManager, type TerminalOptions } from './terminal.ts';
import type { Logger, ProviderRuntime } from './types.ts';
import { HttpError, errorMessage } from './util.ts';
import { reconcileWorktreeReservations, WorkspaceService } from './workspace.ts';
import { resolveRunConfig } from './session-config.ts';
import { ImportService } from './imports.ts';
import { DirectoryService } from './directories.ts';
import { ProjectSources } from './project-sources.ts';
import { BrowserService } from './browser/service.ts';
import { BrowserError } from './browser/errors.ts';
import { ProjectIntelligenceService } from './project-intelligence/service.ts';
import { RepositoryService } from './repository/service.ts';
import { BrowserMcpBridge } from './browser-mcp.ts';
import { GroupService } from './groups/service.ts';
import { TeamMcpBridge } from './team-mcp.ts';
import { ProgressMcpBridge } from './progress-mcp.ts';
import { closeAntigravityInstall } from './antigravity-install.ts';
import { closeAntigravityAuth } from './antigravity-auth.ts';
import { AttachmentService } from './attachments/service.ts';
import { handleAttachmentRequest } from './attachments/router.ts';
import { AccountService } from './account/service.ts';
import { RecoveryService } from './recovery/service.ts';
import { DistributedWorkspaceService } from './distributed/service.ts';
import { ProjectCollaborationService, type ProjectInvitationEmailSender } from './project-collaboration/service.ts';
import { RequestRemoteDelegationSchema } from '../../../packages/contracts/src/remote-execution.ts';
import { TeamChatService } from './team-chat/service.ts';
import { createTeamOrchestration, type TeamOrchestrationDeviceSideFactory } from './team-orchestration/index.ts';
import { createDeviceSide } from './team-orchestration/device/index.ts';
import { SessionResumeService } from './session-resume.ts';
import { SessionWorkflowService } from './session-workflow/service.ts';
import { sessionScopeOf } from './session-snapshot.ts';
import { MAX_SCOPED_SESSIONS } from '@mingle/contracts';
import { WORKFLOW_RESTART_MESSAGE, workflowOwnsRun } from './session-workflow/ownership.ts';
import { DelegatedSubagentService } from './delegated-subagents.ts';
import { SubagentMcpBridge } from './subagent-mcp.ts';
import { ProjectMemoryService } from './project-memory/service.ts';
import { ProjectMemoryMcpBridge } from './project-memory/mcp.ts';
import { ProjectMemoryTeamSync } from './project-memory/sync.ts';

export interface ApplicationOptions extends ConfigOptions {
  /** Provider adapters and detection. Inject a fake in tests; the CLI entry passes ./providers/index.ts. */
  providers: ProviderRuntime;
  env?: NodeJS.ProcessEnv;
  log?: Logger;
  /** Explicitly create the labelled example fixture (default false). */
  exampleWorkspace?: boolean;
  /** Probe provider executables in the background after start (default true). */
  detectOnStart?: boolean;
  runtime?: RuntimeOptions;
  terminal?: TerminalOptions;
  /** Injectable clock for durable group cooldown and restart-recovery behavior. */
  groupNow?: () => number;
  /** Injectable sender boundary for invitation tests; credentials remain in the cloud function. */
  projectCollaboration?: { emailSender?: ProjectInvitationEmailSender };
  /** Optional owner-side orchestration executor factory; injected while that implementation is developed independently. */
  teamOrchestrationDeviceSideFactory?: TeamOrchestrationDeviceSideFactory;
}

export interface MingleApplication {
  readonly config: ServerConfig;
  readonly store: Store;
  readonly server: Server;
  readonly runtime: SessionRuntime;
  readonly groups: GroupService;
  readonly terminals: TerminalManager;
  readonly hub: Hub;
  readonly providers: ProviderService;
  readonly providerUpdates: ProviderUpdateService;
  readonly workflows: SessionWorkflowService;
  readonly browser: BrowserService;
  readonly intelligence: ProjectIntelligenceService;
  readonly repository: RepositoryService;
  readonly attachments: AttachmentService;
  readonly recovery: RecoveryService;
  readonly distributed: DistributedWorkspaceService;
  readonly projectCollaboration: ProjectCollaborationService;
  readonly teamChat: TeamChatService;
  readonly teamOrchestration: ReturnType<typeof createTeamOrchestration>;
  /** Runs recovery-independent async setup (workspace initialization). Called by listen(); safe to call repeatedly. */
  initialize(): Promise<void>;
  listen(): Promise<{ host: string; port: number; url: string }>;
  address(): { host: string; port: number; url: string };
  /** Aborts runs, kills PTYs, closes sockets, the HTTP server and the database. Idempotent. */
  close(): Promise<void>;
}

const defaultLogger: Logger = (level, message, detail) => {
  const line = `[mingle] ${message}${detail ? ` ${errorMessage(detail)}` : ''}`;
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
};

function interruptedRunMessage(store: Store, sessionId: string, runId?: string): string {
  if (runId && workflowOwnsRun(store.db, runId)) return WORKFLOW_RESTART_MESSAGE;
  if (store.isTeamProxySession(sessionId)) return 'Mingle was closed while this remote team delivery was active. It must be resumed by its owner device.';
  if (runId && store.isTeamDeviceDeliveryRun(runId)) return 'Mingle was closed while this owner-device team delivery was active. It was interrupted because the host delivery could not be confirmed.';
  if (store.isGroupSession(sessionId)) return 'Mingle was closed while this group delivery was active. The delivery is retained for group recovery.';
  return store.getSettings().autoResumeOnRestart === false
    ? 'Mingle was closed while this run was active. Resume it manually when you are ready.'
    : 'Mingle was closed while this run was active. Resuming automatically…';
}

/** Recovery for state left behind by a process that died or was stopped mid-run. */
export function recoverInterruptedState(store: Store, log: Logger, recovery?: RecoveryService): { sessions: number; approvals: number; tasks: number; messages: number } {
  let interruptedSessions: ReturnType<Store['sessionsInStatus']> = [];
  const result = store.tx(() => {
    const activeRuns = store.activeRuns();
    const sessionsWithActiveRuns = new Set(activeRuns.map((run) => run.sessionId));
    for (const run of activeRuns) store.enqueueSessionResume({ runId: run.id, sessionId: run.sessionId, reason: 'server-restarted', taskId: store.taskIdForRun(run.id) });
    store.recoverRuns();
    // A send-now prompt marked before its replacement run was durable is still queued; release it to the front.
    const releasedDispatches = store.recoverDispatchingQueuedMessages();
    if (releasedDispatches) log('warn', `Restored ${releasedDispatches} queued message(s) whose send-now did not start before the restart`);
    store.cancelPendingUserQuestions('The server restarted while the provider was waiting for input.');
    store.interruptExecutingPlans();
    const approvals = store.pendingApprovals();
    const sessionsWithPendingApprovals = new Set(approvals.map((approval) => approval.sessionId));
    for (const approval of approvals) {
      const session = store.getSession(approval.sessionId, true);
      store.resolveApproval(approval.id, 'denied', 'expired: server restarted');
      store.recordEvent({ projectId: session?.projectId ?? null, sessionId: approval.sessionId, type: 'approval.expired', summary: `Approval expired after restart: ${approval.tool}`, payload: { approvalId: approval.id, reason: 'server restarted' } });
    }
    const sessions = store.sessionsInStatus(['running', 'waiting']);
    interruptedSessions = sessions;
    for (const session of sessions) {
      if (sessionsWithActiveRuns.has(session.id) || sessionsWithPendingApprovals.has(session.id)) {
        store.updateSession(session.id, { status: 'interrupted', error: 'Mingle closed while this run was active.' });
        store.insertMessage({ sessionId: session.id, role: 'system', kind: 'info', content: interruptedRunMessage(store, session.id, activeRuns.find((run) => run.sessionId === session.id)?.id) });
        store.recordEvent({ projectId: session.projectId, sessionId: session.id, type: 'session.run.interrupted', summary: `Run interrupted by restart: ${session.name}`, payload: { reason: 'server restarted' } });
      } else {
        store.updateSession(session.id, {
          status: 'interrupted',
          error: session.error ?? 'The server restarted during native context compaction; its outcome may be uncertain.',
        });
        store.insertMessage({ sessionId: session.id, role: 'system', kind: 'info', content: 'The Mingle server restarted during native context compaction or another untracked provider operation. Its outcome is uncertain; inspect the native conversation before continuing.' });
        store.recordEvent({ projectId: session.projectId, sessionId: session.id, type: 'session.compaction.interrupted', summary: `Native context compaction interrupted by restart: ${session.name}`, payload: { reason: 'server restarted', outcome: 'unknown' } });
      }
    }
    const messages = store.finalizeStreamingMessages('partial');
    const tasks = store.tasksInStatus('running');
    for (const task of tasks) {
      store.updateTask(task.id, { status: 'ready' });
      store.recordEvent({ projectId: task.projectId, sessionId: task.sessionId, type: 'task.run.stopped', summary: `Task run interrupted by restart: ${task.title}`, payload: { taskId: task.id, outcome: 'interrupted' } });
    }
    if (approvals.length || sessions.length || tasks.length) log('warn', `Recovered from an unclean stop: ${sessions.length} active sessions, ${approvals.length} approvals, ${tasks.length} tasks`);
    return { sessions: sessions.length, approvals: approvals.length, tasks: tasks.length, messages };
  });
  for (const session of interruptedSessions) {
    void recovery?.capture(session.id, 'Server restarted while this session was active').catch((error) => log('warn', `Restart recovery checkpoint failed for ${session.id}`, error));
  }
  return result;
}

/**
 * Builds the whole local runtime (database, services, HTTP + WebSocket server) without listening, so tests can pass a
 * temporary `dataDir`, a fake `providers` implementation and `port: 0`.
 */
export function createApplication(options: ApplicationOptions): MingleApplication {
  const log = options.log ?? defaultLogger;
  const config = resolveConfig(options, options.env);
  const store = new Store(openDatabase(path.join(config.dataDir, 'relay.sqlite')));
  const recovery = new RecoveryService(store);
  const account = new AccountService(config.dataDir, options.env ?? process.env, () => store.touch());
  const setupLifecycle = new AbortController();
  for (const { entry, outcome } of store.recoverStartingSessionResumes()) {
    // A 'starting' row that outlived its process never inserted a run, so retry it until the claim limit is reached.
    const requeued = outcome === 'requeued';
    store.recordEvent({ projectId: store.getSession(entry.sessionId, true)?.projectId ?? null, sessionId: entry.sessionId,
      type: requeued ? 'session.run.resume-requeued' : 'session.run.resume-skipped',
      summary: requeued ? 'Automatic resume requeued after restart' : 'Automatic resume skipped (resume-claim-limit)',
      payload: { interruptedRunId: entry.runId, reason: requeued ? 'resume-process-restarted' : 'resume-claim-limit', claims: entry.claims } });
  }
  recoverInterruptedState(store, log, recovery);

  let boundPort = config.port;
  const security = new Security({ getPort: () => boundPort, webDevPort: config.webDevPort, extraOrigins: config.allowedOrigins });
  const hub = new Hub(security, log);
  const tasks = new TaskService(store);
  const providers = new ProviderService(options.providers, () => store.getSettings(), log, () => store.touch());
  const browser = new BrowserService({ dataDir: config.dataDir, getSettings: () => store.getSettings(), onChange: (sessionId) => hub.broadcast({ type: 'browser.changed', sessionId }), log, sessionExists: (id) => Boolean(store.getSession(id)) });
  const browserMcp = new BrowserMcpBridge(browser, store, () => boundPort, (sessionId, tabId) => hub.broadcast({ type: 'browser.opened', sessionId, tabId }), () => config.host);
  const progressMcp = new ProgressMcpBridge(store, () => boundPort, () => config.host);
  const localUser = () => {
    const state = account.snapshot();
    return state.status === 'signed-in' && state.user ? { accountId: state.user.id, displayName: state.user.name ?? state.user.email } : { accountId: null, displayName: null };
  };
  const projectMemory = new ProjectMemoryService(store, { log, localUser });
  const memoryMcp = new ProjectMemoryMcpBridge(store, projectMemory, () => boundPort, () => config.host);
  let memorySync: ProjectMemoryTeamSync | null = null;
  const intelligence = new ProjectIntelligenceService({ store, tasks, log });
  const runtime = new SessionRuntime(store, hub, options.providers, tasks, log, options.runtime, (session) => {
    repository.assertSessionAvailable(session);
    resolveRunConfig(providers.cached()?.find((row) => row.id === session.provider), session, { effort: true, policy: true, serviceTier: true });
  }, browserMcp, intelligence, recovery, (session, skillIds) => {
    if (!skillIds.length) return undefined;
    return async () => {
      const catalog = await providers.catalog(session, true);
      const skills = skillIds.map((id) => catalog.skills.find((skill) => skill.id === id && skill.enabled));
      if (skills.some((skill) => !skill)) throw new Error('A selected skill is no longer available. Refresh the skill picker and select it again.');
      const latest = store.getSession(session.id);
      if (!latest || latest.provider !== session.provider || latest.model !== session.model || latest.worktreePath !== session.worktreePath) throw new Error('Session settings changed while loading skills. Send the message again.');
      return skills as import('@mingle/contracts').ProviderSkill[];
    };
  });
  const providerUpdates = new ProviderUpdateService(store, providers, runtime, { managedRoot: path.join(config.dataDir, 'provider-clis') });
  runtime.setProgressMcp(progressMcp);
  runtime.setProjectMemory(projectMemory, memoryMcp);
  const terminals = new TerminalManager(store, hub, log, options.terminal);
  const workspace = new WorkspaceService(store, config.dataDir, runtime, () => providers.cached());
  const subagents = new DelegatedSubagentService(store,workspace,runtime,()=>providers.cached(),(id)=>Boolean(groups?.forSession(id)));
  const subagentMcp = new SubagentMcpBridge(store,subagents,()=>providers.cached(),()=>boundPort,()=>config.host);
  runtime.setSubagentMcp(subagentMcp);
  const repository = new RepositoryService({ store, workspace, runtime, log, getAccountIdentity: () => {
    const accountState = account.snapshot();
    return accountState.status === 'signed-in' ? { name: accountState.user?.name, email: accountState.user?.email } : null;
  } });
  const handoffs = new HandoffService(store);
  const attachments = new AttachmentService(store, config.dataDir, log);
  runtime.setAttachments(attachments);
  const groups = new GroupService({
    store, workspace, tasks, handoffs, runtime, log, attachments, providers: () => providers.cached() ?? [],
    catalog: (session, refresh) => providers.catalog(session, refresh), recovery, now: options.groupNow,
  });
  const workflows = new SessionWorkflowService({ store, runtime, tasks, recovery, groups, log });
  const sessionResume = new SessionResumeService(store, runtime, providers, groups, log, workflows);
  const teamMcp = new TeamMcpBridge(groups, store, () => boundPort, () => config.host);
  runtime.setGroupServices(groups, teamMcp);

  groups.recover();
  if (store.getSettings().autoResumeOnRestart === false) subagents.recover();
  const distributed = new DistributedWorkspaceService({ store, account, runtime, providers, recovery, groups, repository, dataDir: config.dataDir });
  const projectCollaboration = new ProjectCollaborationService({ store, account, distributed, workspace, providers, ...options.projectCollaboration });
  const teamChat = new TeamChatService({ store, account, distributed, collaboration: projectCollaboration });
  memorySync = new ProjectMemoryTeamSync({
    store, service: projectMemory, transport: distributed.transport, log,
    authority: {
      authorizeTeam: (input) => distributed.authorizeTeam(input),
      members: async (projectId) => (await projectCollaboration.snapshot(projectId)).members.map((member) => ({ accountId: member.accountId })),
      localAccountId: () => localUser().accountId,
    },
  });
  const teamOrchestration = createTeamOrchestration({
    deliveryWorktreeRoot: path.join(config.dataDir, 'team-worktrees'),
    store, runtime, hub, transport: distributed.transport, account, distributed, collaboration: projectCollaboration,
    groups, teamChat, teamMcp, recovery, changed: () => store.touch(), providers: () => providers.cached(),
    integrateTeamArtifact: (input) => distributed.integrateTeamArtifact(input),
    // Every device can contribute agents, so the owner-side executor is on by default; tests may substitute it.
    deviceSideFactory: options.teamOrchestrationDeviceSideFactory ?? (() => createDeviceSide({
      deliveryWorktreeRoot: path.join(config.dataDir, 'team-worktrees'),
      store, runtime, transport: distributed.transport, account, distributed, collaboration: projectCollaboration, teamChat, hub, changed: () => store.touch(), providers: () => providers.cached(),
    })),
  });
  runtime.setTeamProxyService(teamOrchestration.host);
  groups.setTeamDispatchGuard((sessionId, groupId) => teamOrchestration.host.guardGroupDispatch(sessionId, groupId));
  groups.setTeamRunFinishedHook((input) => teamOrchestration.host.onGroupRunFinished(input));
  teamChat.setOrchestration(teamOrchestration.host);
  teamChat.setSharedGroupSnapshotProvider(async (projectId) => {
    // Publishing metadata must not synchronize the roster or acquire the host's
    // mutation queue. TeamChatService fences the verified leader/device on both
    // sides of this read; the join selects only its current host-owned group.
    const current = store.db.prepare(`SELECT h.group_id FROM mingle_team_host_projects h
      JOIN mingle_project_collaboration_sources s ON s.local_project_id=h.local_project_id
        AND s.team_id=h.team_id AND s.shared_project_id=h.shared_project_id
        AND s.owner_id=h.owner_account_id AND s.leader_device_id=h.host_device_id
      WHERE h.local_project_id=? AND h.group_id!=''`).get(projectId) as { group_id: string } | undefined;
    return current ? groups.get(current.group_id) : null;
  });
  teamMcp.setDistributedTools({
    recoveryShape: RequestRemoteDelegationSchema.shape,
    members: async (context, sessionId) => {
      const session = store.getSession(sessionId);
      if (!session || groups.forSession(sessionId)?.group.id !== context.groupId) throw new HttpError(403, 'Remote agents are scoped to the current group.');
      const snapshot = await distributed.execution.snapshot();
      const bindings = snapshot.bindings.filter((binding) => binding.localProjectId === session.projectId);
      return { localFirst: true, agents: snapshot.agents.filter((agent) => bindings.some((binding) => binding.teamId === agent.teamId && binding.sharedProjectId === agent.sharedProjectId)) };
    },
    recover: async (context, sessionId, input) => {
      const roster = groups.members(context) as { canAssign?: boolean };
      if (roster.canAssign !== true) throw new HttpError(403, 'Only the current group planner may propose remote recovery.');
      const parsed = RequestRemoteDelegationSchema.parse(input);
      if (parsed.mode !== 'provider-failure') throw new HttpError(403, 'Recovery of unpublished work requires an explicit human request.');
      const source = store.getSession(parsed.sourceSessionId);
      const caller = store.getSession(sessionId);
      if (!source || !caller || source.projectId !== caller.projectId || groups.forSession(source.id)?.group.id !== context.groupId) throw new HttpError(403, 'The failed source must belong to this group and project.');
      const snapshot = await distributed.execution.snapshot(parsed.teamId);
      if (!snapshot.bindings.some((binding) => binding.sharedProjectId === parsed.sharedProjectId && binding.localProjectId === source.projectId)) throw new HttpError(403, 'The shared project is not bound to this group project.');
      const suggestion = await distributed.execution.suggestFallback({ teamId: parsed.teamId, sharedProjectId: parsed.sharedProjectId, sourceSessionId: parsed.sourceSessionId, taskId: parsed.taskId });
      if (!suggestion.eligible || !suggestion.candidates.some((agent) => agent.id === parsed.agentId)) throw new HttpError(409, 'Automatic recovery proposals require a currently eligible agent with known available quota.');
      if ((groups.members(context) as { canAssign?: boolean }).canAssign !== true) throw new HttpError(403, 'The group planning authority changed while recovery was being checked.');
      return distributed.execution.requestDelegation({ ...parsed, allowUnverifiedTarget: false });
    },
  });
  const services: Services = {
    config, store, hub, runtime, tasks, terminals, providers, providerUpdates, workflows, browser, intelligence, repository, groups, handoffs, workspace, attachments, account, recovery, distributed, projectCollaboration, teamChat, projectMemory, memorySync: () => memorySync, teamOrchestration, subagents, setupSignal: setupLifecycle.signal,
    imports: new ImportService(store, options.providers, providers, runtime), directories: new DirectoryService(), projectSources: new ProjectSources(workspace), startedAt: Date.now(), getPort: () => boundPort,
  };
  hub.bind({ onMessage: (socket, raw) => terminals.handleMessage(socket, raw), onClose: (socket) => terminals.releaseSocket(socket) });

  // Coalesce delta-free state notifications; events are forwarded immediately and carry their record. A burst of
  // session-confined touches announces just those sessions; any other touch widens the window to a full change.
  let pendingNotify: NodeJS.Timeout | null = null;
  let pendingGlobal = false;
  const pendingSessions = new Set<string>();
  store.subscribe((event, sessionId) => {
    if (event) return hub.notify(event, sessionScopeOf(event));
    if (sessionId && !pendingGlobal) {
      pendingSessions.add(sessionId);
      if (pendingSessions.size > MAX_SCOPED_SESSIONS) { pendingGlobal = true; pendingSessions.clear(); }
    } else {
      pendingGlobal = true;
      pendingSessions.clear();
    }
    if (pendingNotify) return;
    pendingNotify = setTimeout(() => {
      pendingNotify = null;
      const sessionIds = [...pendingSessions];
      const scoped = !pendingGlobal && sessionIds.length > 0;
      pendingGlobal = false;
      pendingSessions.clear();
      hub.notify(undefined, scoped ? { sessionIds } : undefined);
    }, 60);
  });

  const dispatch = buildRouter(services);

  const send = (res: ServerResponse, status: number, body: unknown) => {
    const payload = JSON.stringify(body);
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Length', Buffer.byteLength(payload));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(res.req?.method === 'HEAD' ? undefined : payload);
  };

  const handle = async (req: IncomingMessage, res: ServerResponse, remote?: RemoteAccessSecurity) => {
    try {
      if (closing) return send(res, 503, { error: 'Mingle is shutting down.' });
      if (remote) {
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        res.setHeader('Vary', 'Tailscale-User-Login');
      }
      const verdict = (remote ?? security).checkHttp(req);
      if (!verdict.ok) return send(res, 403, { error: verdict.reason ?? 'Forbidden' });
      const url = new URL(req.url ?? '/', 'http://mingle.local');
      if (url.pathname === '/api/remote-access') {
        if (remote) return req.method === 'GET'
          ? send(res, 200, { state: 'client' })
          : send(res, 403, { error: 'Change remote access on the Mingle host.' });
        if (!security.checkLocalControl(req).ok) return send(res, 403, { error: 'Open Mingle locally to manage remote access.' });
        if (req.method === 'GET') return send(res, 200, remoteAccess.snapshot());
        if (req.method === 'POST') return send(res, 200, await remoteAccess.start());
        if (req.method === 'DELETE') return send(res, 200, await remoteAccess.disable());
        return send(res, 405, { error: 'Method not allowed' });
      }
      if (remote && /^\/api\/(?:team|browser|progress|memory|subagents)\/mcp$/.test(url.pathname)) {
        return send(res, 403, { error: 'Provider tool endpoints are local to the Mingle host.' });
      }
      if (url.pathname === '/api/team/mcp') return await teamMcp.handle(req, res);
      if (url.pathname === '/api/browser/mcp') return await browserMcp.handle(req, res);
      if (url.pathname === '/api/progress/mcp') return await progressMcp.handle(req, res);
      if (url.pathname === '/api/memory/mcp') return await memoryMcp.handle(req, res);
      if (url.pathname === '/api/subagents/mcp') return await subagentMcp.handle(req,res);
      if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
        if (await handleAttachmentRequest(attachments, req, res, url, { cacheContent: !remote })) return;
        const reply = await dispatch(req, res, url);
        return send(res, reply.status, reply.body);
      }
      if (url.pathname === '/ws' || url.pathname === '/ws/browser') return send(res, 426, { error: 'WebSocket upgrade required' });
      const remoteCsp = remote && config.csp?.replace(/connect-src [^;]+/, (directive) => `${directive} ${remote.origin.replace('https:', 'wss:')}`);
      if (config.webDistDir && (await serveStatic(config.webDistDir, req, res, remoteCsp || config.csp))) return;
      if (res.headersSent) return;
      send(res, 404, { error: config.webDistDir ? 'Not found' : 'The web app is not built. Run `pnpm build` or use the Vite dev server on port 5173.' });
    } catch (error) {
      if (res.headersSent) return void res.destroy();
      if (error instanceof BrowserError) return send(res, error.status, { error: error.message });
      if (error instanceof HttpError) return send(res, error.status, { error: error.message });
      if (error instanceof ZodError) return send(res, 400, { error: error.issues[0]?.message ?? 'Invalid request' });
      if (error instanceof URIError) return send(res, 400, { error: 'Malformed URL' });
      log('error', `Unhandled error for ${req.method} ${req.url?.split('?')[0]}`, error);
      send(res, 500, { error: 'Internal server error' });
    }
  };

  const createRuntimeServer = (remote?: RemoteAccessSecurity) => {
    const listener = createServer((req, res) => { void handle(req, res, remote); });
    listener.on('upgrade', (req, socket, head) => {
      let pathname: string;
      try { pathname = new URL(req.url ?? '/', 'http://mingle.local').pathname; } catch { socket.destroy(); return; }
      if (pathname === '/ws/browser') browser.handleUpgrade(req, socket, head, remote ?? security);
      else hub.handleUpgrade(req, socket, head, remote ?? security);
    });
    listener.on('clientError', (_error, socket) => socket.destroy());
    listener.requestTimeout = 60_000;
    listener.headersTimeout = 20_000;
    return listener;
  };
  const server = createRuntimeServer();
  const remoteAccess = new RemoteAccess(createRuntimeServer, Boolean(config.webDistDir), {
    read: () => store.getMeta(REMOTE_ACCESS_LOGIN_KEY) || null,
    write: (login) => store.setMeta(REMOTE_ACCESS_LOGIN_KEY, login),
  }, options.env);
  hub.start();

  let initialized: Promise<void> | null = null;
  let closing: Promise<void> | null = null;

  const address = () => ({ host: config.host, port: boundPort, url: `http://${config.host.includes(':') ? `[${config.host}]` : config.host}:${boundPort}` });

  const app: MingleApplication = {
    config, store, server, runtime, groups, terminals, hub, providers, providerUpdates, workflows, browser, intelligence, repository, attachments, recovery, distributed, projectCollaboration, teamChat, teamOrchestration,
    initialize() {
      initialized ??= (async () => {
        // A reservation with no session row means the previous process died between worktree creation and the insert.
        await reconcileWorktreeReservations(store, config.dataDir, log);
        if (options.exampleWorkspace === true) await seedExampleWorkspace(store, config.dataDir, log);
        else {
          // Retire starter data from older versions without deleting its files or history.
          for (const project of store.listProjects()) if (project.isExample) store.removeProject(project.id);
        }
        // Only legacy automatic placeholders are eligible; manual names and conversation IDs stay intact.
        store.backfillAutomaticSessionNames();
        intelligence.start();
        attachments.start();
        distributed.start();
      })();
      return initialized;
    },
    async listen() {
      await app.initialize();
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, config.host, () => {
          server.off('error', reject);
          resolve();
        });
      });
      boundPort = (server.address() as AddressInfo).port;
      store.recordEvent({ type: 'runtime.started', summary: `Mingle server started on ${address().url}`, payload: { version: config.version, port: boundPort } });
      if (options.detectOnStart !== false) {
        providers.warm();
        providers.startUsageOverview();
        void providers.list().then(() => providerUpdates.checkAll()).catch((error) => log('warn', 'Provider update check could not start', error));
      }
      if (store.listDelegatedSubagents().some((row) => row.status === 'running')) {
        // Resuming a parent requires checked native capabilities, even on a cold diagnostics cache.
        void providers.list().then(() => { if (!setupLifecycle.signal.aborted) subagents.recover(); }).catch((error) => log('warn', 'Subagent recovery diagnostics failed', error));
      }
      sessionResume.start(setupLifecycle.signal);
      remoteAccess.restore();
      return address();
    },
    address,
    close() {
      runtime.beginShutdown();
      closing ??= (async () => {
        setupLifecycle.abort();
        await remoteAccess.close();
        providers.closeUsageOverview();
        workflows.close();
        await providerUpdates.close();
        await teamOrchestration.close();
        await memorySync?.close();
        await teamChat.close();
        await projectCollaboration.close();
        await distributed.close();
        await account.close();
        if (pendingNotify) clearTimeout(pendingNotify);
        await Promise.all([closeAntigravityInstall(config.dataDir), closeAntigravityAuth(config.dataDir)]);
        groups.close();
        for (const run of store.activeRuns()) {
          store.enqueueSessionResume({ runId: run.id, sessionId: run.sessionId, reason: 'application-closed', taskId: store.taskIdForRun(run.id) });
          const session = store.getSession(run.sessionId, true);
          if (session) store.insertMessage({ sessionId: run.sessionId, role: 'system', kind: 'info', content: interruptedRunMessage(store, run.sessionId, run.id) });
        }
        await runtime.shutdown();
        await recovery.drain();
        await attachments.close();
        await options.providers.close?.().catch((error) => log('warn', 'Provider helper cleanup failed', error));
        teamMcp.close();
        await intelligence.close();
        await repository.close();
        browserMcp.close();
        progressMcp.close();
        memoryMcp.close();
        projectMemory.close();
        subagentMcp.close();
        await browser.close();
        terminals.killAll();
        await hub.close();
        await new Promise<void>((resolve) => {
          if (!server.listening) return resolve();
          server.close(() => resolve());
          server.closeIdleConnections();
          setTimeout(() => { server.closeAllConnections(); }, 500).unref();
        });
        try { store.close(); } catch (error) { log('warn', 'Database close failed', error); }
      })();
      return closing;
    },
  };
  return app;
}

/** Alias kept for tests and embedders that think in terms of "build a server". */
export const buildServer = createApplication;
