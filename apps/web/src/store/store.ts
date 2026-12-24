import { create } from 'zustand';
import { MAX_SCOPED_SESSIONS, type Bootstrap, type GroupSnapshot, type Message, type MessageContextRef, type Project, type ServerEvent, type ClientEvent, type Session, type TeamSessionRef } from '@mingle/contracts';
import { api, errorMessage } from '../lib/api';
import { terminalBus } from './terminalBus';
import { resolveTab, useBrowserStore } from './browser';
import { activeMembers, findGroupForSession, groupChildSessionIds } from '../lib/groups';
import { dispatchTeamUpdate } from '../lib/team-live-updates';
import { applySessionSnapshot, applyStreamDelta, findById, pendingOptimisticMessages, pruneStreams, reconcileBootstrap, validateSessionSnapshot } from './bootstrapState';
import { createRefreshCoordinator, type ScopedOutcome } from './refreshCoordinator';

export type View = 'workspace' | 'tasks' | 'activity' | 'map' | 'team-structure' | 'settings';
export type SettingsSection = 'account' | 'general' | 'project' | 'agents' | 'team' | 'providers' | 'usage' | 'browser' | 'appearance' | 'remote';
export type TeamWorkspaceTab = 'people' | 'projects' | 'devices' | 'agents' | 'conversation' | 'recovery' | 'transfers';
export type ContextTab = 'overview' | 'files' | 'changes' | 'memory' | 'browser';
export type Scope = 'session' | 'project';
export type Connection = 'connecting' | 'online' | 'offline';
export type TerminalStatus = 'idle' | 'starting' | 'running' | 'exited' | 'lost';

export type Dialog =
  | { kind: 'project' }
  | { kind: 'task' }
  | { kind: 'handoff'; taskId?: string; fromSessionId?: string }
  | { kind: 'settings' }
  | { kind: 'palette' }
  | { kind: 'rename'; sessionId: string }
  | { kind: 'delete-session'; sessionId: string }
  | { kind: 'delete-group'; groupId: string }
  | { kind: 'import' }
  | { kind: 'shortcuts' }
  | { kind: 'add-agent'; sessionId: string }
  | { kind: 'group-mode'; groupId: string }
  | { kind: 'member-settings'; groupId: string; memberId: string }
  | { kind: 'project-collaboration'; projectId: string };

export interface Toast { id: number; tone: 'info' | 'success' | 'error'; text: string }
export interface StreamEntry { sessionId: string; base: string; text: string }

export interface TerminalState {
  status: TerminalStatus;
  terminalId: string | null;
  exitCode: number | null;
  projectId: string | null;
  sessionId: string | null;
  label: string;
  note: string | null;
}

/** Events a bootstrap carries; live appends are trimmed to the same window. */
const EVENT_WINDOW = 500;
/**
 * The sessions a `state.changed` frame confines its change to, or null for a full change. A frame whose event names a
 * different session than its scope, or that names too many, is not trusted to be narrow.
 */
function scopedSessionIds(ev: Extract<ServerEvent, { type: 'state.changed' }>): string[] | null {
  const ids = ev.scope?.sessionIds;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_SCOPED_SESSIONS || ids.some((id) => typeof id !== 'string' || !id)) return null;
  if (ev.event && (!ev.event.sessionId || !ids.includes(ev.event.sessionId))) return null;
  return ids;
}
/** Minimum spacing between published stream updates; React renders at most this often while text streams in. */
const STREAM_PUBLISH_MS = 32;
const LS = 'relay.ui.v2';
interface Persisted {
  activeProjectId?: string; sessionByProject?: Record<string, string>; selectedTeamSessionByProject?: Record<string, string>;
  teamSessionAutoSelectByProject?: Record<string, boolean>; view?: View; contextTab?: ContextTab;
  contextOpen?: boolean; terminalOpen?: boolean; terminalHeight?: number; scope?: Scope;
}
/** The Preview tab became the shared Browser tab; keep a saved selection pointing at it. */
const migratePersisted = (saved: Persisted): Persisted =>
  (saved.contextTab as string | undefined) === 'preview' ? { ...saved, contextTab: 'browser' } : saved;
const loadPersisted = (): Persisted => {
  try {
    const current = localStorage.getItem(LS);
    if (current) return migratePersisted(JSON.parse(current) as Persisted);
    const previous = JSON.parse(localStorage.getItem('relay.ui.v1') ?? '{}') as Persisted;
    // Keep the user's project/session selection while starting the simpler layout with optional panels closed.
    return { activeProjectId: previous.activeProjectId, sessionByProject: previous.sessionByProject, scope: previous.scope };
  } catch {
    return {};
  }
};
const persisted = loadPersisted();

/**
 * Debounces refresh requests while enforcing a floor between bootstraps. A continuous event stream cannot postpone
 * the refresh forever: the wait is bounded from the first request that is still pending.
 */
export function createRefreshScheduler(refresh: () => void, getLastRefreshAt: () => number = () => Number.NEGATIVE_INFINITY) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastScheduledRefreshAt = Number.NEGATIVE_INFINITY;
  let pendingSince: number | undefined;
  const intervalMs = 1_000;
  const debounceMs = 160;
  const maxWaitMs = 2_000;
  const run = () => {
    timer = undefined;
    const now = Date.now();
    const lastRefreshAt = Math.max(lastScheduledRefreshAt, getLastRefreshAt());
    const remaining = intervalMs - (now - lastRefreshAt);
    if (remaining > 0) {
      timer = setTimeout(run, remaining);
      return;
    }
    pendingSince = undefined;
    lastScheduledRefreshAt = now;
    refresh();
  };
  return {
    schedule() {
      if (timer) clearTimeout(timer);
      const now = Date.now();
      pendingSince ??= now;
      const lastRefreshAt = Math.max(lastScheduledRefreshAt, getLastRefreshAt());
      const untilNextAllowed = Math.max(0, intervalMs - (now - lastRefreshAt));
      const settled = Math.max(debounceMs, untilNextAllowed);
      const ceiling = Math.max(pendingSince + maxWaitMs - now, untilNextAllowed);
      timer = setTimeout(run, Math.min(settled, ceiling));
    },
    cancel() {
      if (timer) clearTimeout(timer);
      timer = undefined;
      pendingSince = undefined;
    },
  };
}

interface MingleState {
  explicitSessionOpenVersion: number;
  boot: Bootstrap | null;
  bootError: string | null;
  bootLoading: boolean;
  staleError: string | null;
  connection: Connection;
  attempt: number;
  nextRetryAt: number | null;

  activeProjectId: string | null;
  teamSessionsByProject: Record<string, { teamSession: TeamSessionRef | null; hostIsThisDevice: boolean }>;
  selectedTeamSessionByProject: Record<string, string>;
  /** Keeps an invited member on the shared conversation when its host creates it later. Explicit agent selection cancels it. */
  teamSessionAutoSelectByProject: Record<string, boolean>;
  sessionByProject: Record<string, string>;
  view: View;
  settingsReturnView: Exclude<View, 'settings'>;
  settingsSection: SettingsSection;
  settingsProjectId: string | null;
  settingsTeamTab: TeamWorkspaceTab;
  contextTab: ContextTab;
  contextOpen: boolean;
  terminalOpen: boolean;
  terminalHeight: number;
  sidebarOpen: boolean;
  creatingSession: boolean;
  scope: Scope;
  dialog: Dialog | null;
  selectedTaskId: string | null;
  groupMembersOpenId: string | null;
  groupActionBusyId: string | null;
  centerTab: string;
  mapSelection: string | null;

  streams: Record<string, StreamEntry>;
  drafts: Record<string, string>;
  contextDrafts: Record<string, MessageContextRef[]>;
  toasts: Toast[];
  terminal: TerminalState;

  init(): void;
  refreshNow(): Promise<void>;
  reconnect(): void;
  setView(view: View): void;
  openSettings(options?: { section?: SettingsSection; projectId?: string; teamTab?: TeamWorkspaceTab }): void;
  setSettingsSection(section: SettingsSection): void;
  closeSettings(): void;
  setContextTab(tab: ContextTab): void;
  setGroupMembersOpen(groupId: string | null): void;
  setGroupActionBusy(groupId: string | null): void;
  toggleContext(open?: boolean): void;
  toggleTerminal(open?: boolean): void;
  setTerminalHeight(h: number): void;
  setSidebarOpen(open: boolean): void;
  setScope(scope: Scope): void;
  openDialog(d: Dialog): void;
  closeDialog(): void;
  selectProject(id: string): void;
  preferTeamSession(projectId: string): void;
  /** Initialize the legacy default only after authenticated remote team structure is known. */
  preferTeamSessionIfUnset(projectId: string): void;
  setTeamSessionInfo(projectId: string, teamSession: TeamSessionRef | null, hostIsThisDevice: boolean): void;
  restoreTeamSessionSelection(projectId: string, sessionId: string): void;
  openTeamSession(projectId: string, sessionId: string): void;
  selectSession(id: string): void;
  createSession(): Promise<void>;
  organizeSession(id: string, changes: Partial<Pick<Session, 'pinned' | 'unread'>>): Promise<void>;
  /** Merge a group snapshot returned by a group mutation without waiting for the next bootstrap. */
  applyGroup(snapshot: GroupSnapshot): void;
  /** Remove successfully archived records locally while the next bootstrap is pending. */
  applyArchivedSessions(sessionIds: string[], groupId?: string): void;
  /** A same-id restore was confirmed by the server: responses requested from now on may show the session again. */
  confirmSessionRestored(sessionId: string): void;
  selectTask(id: string | null): void;
  setCenterTab(key: string): void;
  setMapSelection(id: string | null): void;
  setDraft(sessionId: string, text: string): void;
  setContextDraft(sessionId: string, refs: MessageContextRef[]): void;
  toast(tone: Toast['tone'], text: string): void;
  dismissToast(id: number): void;
  startTerminal(cols: number, rows: number): void;
  stopTerminal(): void;
  sendTerminalInput(data: string): void;
  resizeTerminal(cols: number, rows: number): void;
}

/** Choose valid selections without disturbing choices that are still valid. */
function resolveSelection(s: Pick<MingleState, 'boot' | 'activeProjectId' | 'sessionByProject' | 'teamSessionsByProject' | 'selectedTeamSessionByProject'>, boot: Bootstrap): Pick<MingleState, 'activeProjectId' | 'sessionByProject'> {
  let projectId = s.activeProjectId;
  const realProjects = boot.projects.filter((project) => !project.isExample);
  // Example workspaces can be selected deliberately, but must never be restored from
  // the previous process or auto-selected as the default project.
  const selectedExampleStillExists = Boolean(s.boot && projectId && boot.projects.some((project) => project.id === projectId && project.isExample));
  // Electron reserves a new loopback port each launch. Restore the durable device selection
  // on first load, then leave navigation in this window alone during background refreshes.
  if (!s.boot && realProjects.some((project) => project.id === boot.lastProjectId)) projectId = boot.lastProjectId!;
  if (!projectId || (!realProjects.some((project) => project.id === projectId) && !selectedExampleStillExists)) {
    const recentSession = [...boot.sessions].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .find((session) => realProjects.some((project) => project.id === session.projectId));
    projectId = recentSession?.projectId ?? realProjects[realProjects.length - 1]?.id ?? null;
  }
  const map = { ...s.sessionByProject };
  let changed = false;
  const children = groupChildSessionIds(boot.groups);
  for (const p of boot.projects) {
    // Member sessions are reached through their group's anchor, so they are never a selection of their own.
    const sessions = boot.sessions.filter((x) => x.projectId === p.id && !children.has(x.id));
    const cur = map[p.id];
    if (cur && sessions.some((x) => x.id === cur)) continue;
    const teamInfo = s.teamSessionsByProject[p.id];
    const isKnownRemoteTeamSession = Boolean(teamInfo && !teamInfo.hostIsThisDevice && teamInfo.teamSession?.sessionId === cur);
    if (cur && (isKnownRemoteTeamSession || s.selectedTeamSessionByProject[p.id] === cur)) continue;
    const group = findGroupForSession(boot.groups, cur);
    const anchor = group && sessions.find((x) => x.id === group.group.anchorSessionId);
    if (anchor) { map[p.id] = anchor.id; changed = true; continue; }
    if (!cur && p.id !== projectId) continue;
    const pick = sessions.find(session => boot.providers.some(provider => provider.id === session.provider && provider.available)) ?? sessions[0];
    if (pick) map[p.id] = pick.id;
    else delete map[p.id];
    changed = true;
  }
  return { activeProjectId: projectId, sessionByProject: changed ? map : s.sessionByProject };
}

let socket: WebSocket | null = null;
let retryTimer: number | undefined;
let cancelScheduledRefresh: () => void = () => undefined;
let toastSeq = 1;
let pendingInput = '';
let pendingResize: { cols: number; rows: number } | null = null;
let terminalStartSeq = 0;
/** The one start request whose replies still matter; replies to any other are stale. */
let terminalStartId: string | null = null;
let started = false;

const stripAnsi = (v: string): string => v.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '').trim();
const wsUrl = (): string => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
const send = (event: ClientEvent): boolean => {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(event));
  return true;
};

export const useMingle = create<MingleState>((set, get) => {
  /** Last server payload after reconciliation, without local optimistic rows; the next fetch is compared against it. */
  let lastServerBoot: Bootstrap | null = null;
  let lastPersistedText: string | null = null;
  /** Stream buffers computed from deltas but not yet published, so a burst costs one store update. */
  let pendingStreams: Record<string, StreamEntry> | null = null;
  let streamFlushTimer: ReturnType<typeof setTimeout> | undefined;
  let lastStreamPublishAt = Number.NEGATIVE_INFINITY;
  let lastBootstrapStartedAt = Number.NEGATIVE_INFINITY;
  let savedProjectId: string | null = null;
  let projectSave = Promise.resolve();
  /**
   * Workspace requests take an increasing number when they are issued. An archive records the number current at that
   * moment, so a response is stale for an archived session only if its request was issued before the archive completed.
   */
  let requestSeq = 0;
  /** Sessions archived in this window, keyed to the request number at archive time. */
  const recentlyArchived = new Map<string, { mark: number; at: number }>();
  /** Memory bound only: a tombstone normally ends at `confirmSessionRestored` or when a later request answers. */
  const ARCHIVE_TOMBSTONE_MS = 30_000;
  /** Whether a response issued as request `issuedAt` predates an unconfirmed archive of `id`, so it must not show that session. */
  const predatesArchive = (id: string, issuedAt: number): boolean => {
    const tombstone = recentlyArchived.get(id);
    if (!tombstone) return false;
    if (Date.now() - tombstone.at > ARCHIVE_TOMBSTONE_MS) { recentlyArchived.delete(id); return false; }
    return issuedAt < tombstone.mark;
  };
  const withoutRecentlyArchived = (next: Bootstrap, issuedAt: number): Bootstrap => {
    if (!recentlyArchived.size) return next;
    const hidden = new Set([...recentlyArchived.keys()].filter((id) => predatesArchive(id, issuedAt)));
    if (!hidden.size) return next;
    const gone = (row: { sessionId: string }): boolean => hidden.has(row.sessionId);
    return { ...next, sessions: next.sessions.filter((row) => !hidden.has(row.id)), messages: next.messages.filter((row) => !gone(row)),
      runs: next.runs.filter((row) => !gone(row)), toolCalls: next.toolCalls.filter((row) => !gone(row)),
      ...(next.queuedMessages ? { queuedMessages: next.queuedMessages.filter((row) => !gone(row)) } : {}) };
  };
  /** A scoped refresh may stand in for a bootstrap only for a known standalone session; everything shared reloads whole. */
  const isScopedEligible = (id: string): boolean => {
    const s = get();
    if (!s.boot || !lastServerBoot || !findById(s.boot.sessions, id) || !findById(lastServerBoot.sessions, id)) return false;
    const session = findById(s.boot.sessions, id)!;
    if (session.parentSessionId || findGroupForSession(s.boot.groups, id)) return false;
    if (Object.values(s.teamSessionsByProject).some((info) => info.teamSession?.sessionId === id)) return false;
    return !Object.values(s.selectedTeamSessionByProject).includes(id);
  };
  const refreshCoordinator = createRefreshCoordinator({
    full: () => fullRefresh(),
    session: (id) => sessionRefresh(id),
    eligible: isScopedEligible,
  });
  const refreshScheduler = createRefreshScheduler(() => { void refreshCoordinator.flush(); }, () => lastBootstrapStartedAt);
  cancelScheduledRefresh = refreshScheduler.cancel;
  const savePersisted = (): void => {
    const s = get();
    const data: Persisted = {
      activeProjectId: s.activeProjectId ?? undefined, sessionByProject: s.sessionByProject,
      selectedTeamSessionByProject: s.selectedTeamSessionByProject, teamSessionAutoSelectByProject: s.teamSessionAutoSelectByProject,
      view: s.view, contextTab: s.contextTab,
      contextOpen: s.contextOpen, terminalOpen: s.terminalOpen, terminalHeight: s.terminalHeight, scope: s.scope,
    };
    try {
      const text = JSON.stringify(data);
      if (text !== lastPersistedText) {
        localStorage.setItem(LS, text);
        lastPersistedText = text;
      }
    } catch {
      /* storage may be unavailable */
    }
    const projectId = s.activeProjectId;
    const isPopout = typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('browserPopout');
    if (projectId && projectId !== savedProjectId && !isPopout
      && s.boot?.projects.some((project) => project.id === projectId && !project.isExample)) {
      savedProjectId = projectId;
      // Only navigation writes this preference; serialize quick switches so an older
      // request cannot overwrite the last project after a newer request completes.
      projectSave = projectSave.then(async () => {
        if (get().activeProjectId !== projectId) return;
        try { await api.rememberProject(projectId); }
        catch { if (savedProjectId === projectId) savedProjectId = null; }
      });
    }
  };
  const patch = (p: Partial<MingleState>): void => {
    set(p);
    savePersisted();
  };

  async function fullRefresh(): Promise<void> {
    lastBootstrapStartedAt = Date.now();
    try {
      const issuedAt = ++requestSeq;
      const next = withoutRecentlyArchived(await api.bootstrap(), issuedAt);
      flushStreams();
      const s = get();
      // One structural pass against the previous server payload replaces serializing and comparing the whole body.
      const serverBoot = reconcileBootstrap(lastServerBoot, next);
      if (lastServerBoot && serverBoot === lastServerBoot) {
        if (s.bootLoading || s.bootError || s.staleError) set({ bootError: null, staleError: null, bootLoading: false });
        return;
      }
      lastServerBoot = serverBoot;
      const pendingOptimistic = pendingOptimisticMessages(s.boot?.messages, serverBoot.messages);
      // Everything in `serverBoot` is already canonical, so this pass is mostly reference checks.
      const boot = reconcileBootstrap(s.boot, pendingOptimistic.length
        ? { ...serverBoot, messages: [...serverBoot.messages, ...pendingOptimistic] }
        : serverBoot);
      const sel = resolveSelection(s, boot);
      const streams = pruneStreams(s.streams, boot);
      const update: Partial<MingleState> = { boot, bootError: null, staleError: null, bootLoading: false, streams, ...sel };
      // Publish only what differs so an equal payload (for example one the live events already applied) notifies nobody.
      const changes = Object.fromEntries(Object.entries(update).filter(([key, value]) => s[key as keyof MingleState] !== value));
      if (Object.keys(changes).length) set(changes);
      savePersisted();
    } catch (e) {
      const msg = errorMessage(e);
      if (get().boot) set({ staleError: msg, bootLoading: false });
      else set({ bootError: msg, bootLoading: false });
    }
  }

  /**
   * Reloads one standalone session's slice. Throws (so the coordinator escalates) on any failure, including a snapshot that
   * is not exactly the requested session's. The caller serializes requests, so this response is newer than anything applied.
   */
  async function sessionRefresh(id: string): Promise<ScopedOutcome> {
    if (!get().boot) return 'needs-full';
    if (!findById(get().boot!.sessions, id)) return 'discarded';
    if (!isScopedEligible(id)) return 'needs-full';
    lastBootstrapStartedAt = Date.now();
    const issuedAt = ++requestSeq;
    const snapshot = validateSessionSnapshot(await api.sessionSnapshot(id), id);
    flushStreams();
    const s = get();
    // Archived or removed while the request was in flight: never bring it back. Became shared: only a full refresh is honest.
    if (!s.boot || !findById(s.boot.sessions, id)) return 'discarded';
    if (predatesArchive(id, issuedAt)) return 'discarded';
    if (!isScopedEligible(id)) return 'needs-full';
    const server = applySessionSnapshot(lastServerBoot!, snapshot);
    if (!server) return 'needs-full';
    lastServerBoot = server;
    const kept = pendingOptimisticMessages(s.boot.messages, snapshot.messages).filter((message) => message.sessionId === id);
    const boot = applySessionSnapshot(s.boot, snapshot, kept);
    if (!boot) return 'discarded';
    const update: Partial<MingleState> = { boot, bootError: null, staleError: null, bootLoading: false, streams: pruneStreams(s.streams, boot) };
    const changes = Object.fromEntries(Object.entries(update).filter(([key, value]) => s[key as keyof MingleState] !== value));
    if (Object.keys(changes).length) set(changes);
    return 'applied';
  }

  const scheduleRefresh = (): void => refreshScheduler.schedule();

  const flushStreams = (): void => {
    clearTimeout(streamFlushTimer);
    streamFlushTimer = undefined;
    if (!pendingStreams) return;
    const updates = pendingStreams;
    pendingStreams = null;
    lastStreamPublishAt = Date.now();
    set({ streams: { ...get().streams, ...updates } });
  };
  const discardPendingStreams = (): void => {
    clearTimeout(streamFlushTimer);
    streamFlushTimer = undefined;
    pendingStreams = null;
  };
  /** The first delta after a quiet period publishes at once; the rest of a burst shares one trailing publish. */
  const publishStreams = (): void => {
    const wait = STREAM_PUBLISH_MS - (Date.now() - lastStreamPublishAt);
    if (wait <= 0) flushStreams();
    else streamFlushTimer ??= setTimeout(flushStreams, wait);
  };

  const markTerminalLost = (): void => {
    const t = get().terminal;
    if (t.status === 'running' || t.status === 'starting') {
      set({ terminal: { ...t, status: 'lost', terminalId: null } });
    }
    pendingInput = '';
    terminalStartId = null;
  };

  const scheduleReconnect = (): void => {
    window.clearTimeout(retryTimer);
    const attempt = get().attempt + 1;
    const delay = Math.min(500 * 2 ** (attempt - 1), 15_000) + Math.random() * 250;
    set({ attempt, nextRetryAt: Date.now() + delay, connection: 'offline' });
    retryTimer = window.setTimeout(connect, delay);
  };

  const handleServerEvent = (ev: ServerEvent): void => {
    switch (ev.type) {
      case 'browser.changed': {
        window.dispatchEvent(new CustomEvent('mingle:browser-changed', { detail: ev.sessionId }));
        break;
      }
      case 'browser.opened': {
        // Surface the run's actual tab without stealing focus or changing a human's current tab.
        const { activeProjectId, sessionByProject, view } = get();
        const selectedSessionId = activeProjectId ? sessionByProject[activeProjectId] : undefined;
        const selectedGroup = findGroupForSession(get().boot?.groups, selectedSessionId);
        const belongsToSelection = selectedSessionId === ev.sessionId || Boolean(selectedGroup && findGroupForSession([selectedGroup], ev.sessionId) === selectedGroup);
        if (view === 'workspace' && selectedSessionId && belongsToSelection) {
          const browser = useBrowserStore.getState();
          const viewerId = browser.viewerSessions[selectedSessionId] ?? selectedSessionId;
          if (viewerId !== ev.sessionId && resolveTab(browser.states[viewerId], browser.selected[viewerId])?.control.holderId) break;
          const current = resolveTab(browser.states[ev.sessionId], browser.selected[ev.sessionId]);
          if (!current?.controlOwner) browser.select(ev.sessionId, ev.tabId);
          browser.requestOpen(ev.sessionId, selectedSessionId);
        }
        break;
      }
      case 'state.changed': {
        const incoming = ev.event;
        if (incoming?.type === 'provider.updates.updated') window.dispatchEvent(new Event('mingle:provider-updates-changed'));
        if (incoming?.type === 'team.agent.activity.updated') {
          window.dispatchEvent(new CustomEvent('mingle:team-activity-updated', { detail: incoming.payload }));
          break;
        }
        const boot = get().boot;
        if (incoming && boot && !boot.events.some((e) => e.id === incoming.id)) {
          // Scoped refreshes never reload the event list, so keep it to the window a bootstrap carries.
          const events = [...boot.events, incoming];
          set({ boot: { ...boot, events: events.length > EVENT_WINDOW ? events.slice(-EVENT_WINDOW) : events } });
        }
        const sessionIds = scopedSessionIds(ev);
        if (sessionIds) refreshCoordinator.requestSessions(sessionIds);
        else refreshCoordinator.requestFull();
        scheduleRefresh();
        window.dispatchEvent(new Event('mingle:state-changed'));
        if (incoming) dispatchTeamUpdate(incoming);
        break;
      }
      case 'session.delta': {
        const existing = pendingStreams?.[ev.messageId] ?? get().streams[ev.messageId];
        const snapshot = findById(get().boot?.messages, ev.messageId)?.content ?? '';
        const entry = applyStreamDelta(existing, snapshot, ev);
        if (!entry) { refreshCoordinator.requestFull(); scheduleRefresh(); break; }
        (pendingStreams ??= {})[ev.messageId] = entry;
        publishStreams();
        break;
      }
      case 'terminal.error': {
        if (ev.requestId && ev.requestId !== terminalStartId) break;
        const terminal = get().terminal;
        if (terminal.status === 'starting') {
          set({ terminal: { ...terminal, status: 'lost', terminalId: null, exitCode: -1, note: ev.message } });
          pendingInput = '';
        }
        get().toast('error', ev.message);
        break;
      }
      case 'terminal.ready': {
        const t = get().terminal;
        if (ev.requestId !== terminalStartId || t.status !== 'starting') {
          // A start we already gave up on (restart/stop while starting): release the orphaned PTY.
          send({ type: 'terminal.stop', terminalId: ev.terminalId });
          break;
        }
        set({ terminal: { ...t, status: 'running', terminalId: ev.terminalId } });
        if (pendingResize) send({ type: 'terminal.resize', terminalId: ev.terminalId, ...pendingResize });
        if (pendingInput) send({ type: 'terminal.input', terminalId: ev.terminalId, data: pendingInput });
        pendingInput = '';
        break;
      }
      case 'terminal.output': {
        const t = get().terminal;
        if (t.terminalId === ev.terminalId) terminalBus.push(ev.data);
        else if (t.status === 'starting' && !t.terminalId) {
          // The server reports a failed start as output + exit on an id that never got a ready frame.
          set({ terminal: { ...t, terminalId: ev.terminalId, note: `${t.note ?? ''}${stripAnsi(ev.data)}`.trim() } });
        }
        break;
      }
      case 'terminal.exit': {
        const t = get().terminal;
        if (t.terminalId === ev.terminalId) {
          set({ terminal: { ...t, status: t.status === 'starting' ? 'lost' : 'exited', exitCode: ev.exitCode } });
        }
        break;
      }
    }
  };

  const connect = (): void => {
    window.clearTimeout(retryTimer);
    if (socket && socket.readyState <= WebSocket.OPEN) return;
    set({ connection: 'connecting', nextRetryAt: null });
    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl());
    } catch {
      scheduleReconnect();
      return;
    }
    socket = ws;
    ws.onopen = () => {
      if (socket !== ws) return;
      // Deltas missed while disconnected would leave gaps, so rebuild from the server snapshot.
      discardPendingStreams();
      set({ connection: 'online', attempt: 0, nextRetryAt: null, streams: {} });
      // Notifications missed while disconnected cannot be scoped: forget scoped failures and rebuild everything.
      refreshCoordinator.reset();
      void get().refreshNow();
    };
    ws.onmessage = (msg) => {
      if (typeof msg.data !== 'string') return;
      try {
        handleServerEvent(JSON.parse(msg.data) as ServerEvent);
      } catch {
        /* ignore malformed frames */
      }
    };
    ws.onclose = () => {
      if (socket !== ws) return;
      socket = null;
      markTerminalLost();
      scheduleReconnect();
    };
    ws.onerror = () => {
      /* close follows; reconnect handled there */
    };
  };

  const addOptimisticSessionMessage = (event: Event): void => {
    const message = (event as CustomEvent<{ message?: Message }>).detail?.message;
    if (!message || !message.id.startsWith('optimistic:')) return;
    set((s) => s.boot && !s.boot.messages.some((row) => row.id === message.id)
      ? { boot: { ...s.boot, messages: [...s.boot.messages, message] } } : {});
  };
  const removeOptimisticSessionMessage = (event: Event): void => {
    const messageId = (event as CustomEvent<{ messageId?: string }>).detail?.messageId;
    if (!messageId) return;
    set((s) => s.boot?.messages.some((row) => row.id === messageId)
      ? { boot: { ...s.boot, messages: s.boot.messages.filter((row) => row.id !== messageId) } } : {});
  };
  const addOptimisticGroupMessage = (event: Event): void => {
    const detail = (event as CustomEvent<{ groupId?: string; message?: import('@mingle/contracts').GroupMessage }>).detail;
    if (!detail?.groupId || !detail.message) return;
    set((s) => {
      if (!s.boot) return {};
      const groups = s.boot.groups ?? [];
      if (!groups.some((group) => group.group.id === detail.groupId)) return {};
      return { boot: { ...s.boot, groups: groups.map((group) => group.group.id === detail.groupId
        ? { ...group, messages: [...group.messages, detail.message!] } : group) } };
    });
  };
  const removeOptimisticGroupMessage = (event: Event): void => {
    const detail = (event as CustomEvent<{ groupId?: string; messageId?: string }>).detail;
    if (!detail?.groupId || !detail.messageId) return;
    set((s) => s.boot?.groups?.some((group) => group.group.id === detail.groupId && group.messages.some((message) => message.id === detail.messageId))
      ? { boot: { ...s.boot!, groups: s.boot!.groups!.map((group) => group.group.id === detail.groupId
        ? { ...group, messages: group.messages.filter((message) => message.id !== detail.messageId) } : group) } } : {});
  };

  const initialTerminal: TerminalState = { status: 'idle', terminalId: null, exitCode: null, projectId: null, sessionId: null, label: '', note: null };

  return {
    explicitSessionOpenVersion: 0,
    boot: null,
    bootError: null,
    bootLoading: true,
    staleError: null,
    connection: 'connecting',
    attempt: 0,
    nextRetryAt: null,

    activeProjectId: persisted.activeProjectId ?? null,
    teamSessionsByProject: {},
    selectedTeamSessionByProject: persisted.selectedTeamSessionByProject ?? {},
    teamSessionAutoSelectByProject: persisted.teamSessionAutoSelectByProject ?? {},
    sessionByProject: persisted.sessionByProject ?? {},
    view: persisted.view ?? 'workspace',
    settingsReturnView: 'workspace',
    settingsSection: 'general',
    settingsProjectId: persisted.activeProjectId ?? null,
    settingsTeamTab: 'people',
    contextTab: persisted.contextTab ?? 'files',
    contextOpen: persisted.contextOpen ?? false,
    terminalOpen: persisted.terminalOpen ?? false,
    terminalHeight: persisted.terminalHeight ?? 260,
    sidebarOpen: false,
    creatingSession: false,
    scope: persisted.scope ?? 'session',
    dialog: null,
    selectedTaskId: null,
    groupMembersOpenId: null,
    groupActionBusyId: null,
    centerTab: 'session',
    mapSelection: null,

    streams: {},
    drafts: {},
    contextDrafts: {},
    toasts: [],
    terminal: initialTerminal,

    init() {
      if (started) return;
      started = true;
      window.addEventListener('mingle:optimistic-session-message', addOptimisticSessionMessage);
      window.addEventListener('mingle:optimistic-session-remove', removeOptimisticSessionMessage);
      window.addEventListener('mingle:optimistic-group-message', addOptimisticGroupMessage);
      window.addEventListener('mingle:optimistic-group-remove', removeOptimisticGroupMessage);
      window.addEventListener('mingle:optimistic-group-accepted', (event) => {
        const snapshot = (event as CustomEvent<{ snapshot?: GroupSnapshot }>).detail?.snapshot;
        if (snapshot) get().applyGroup(snapshot);
      });
      connect();
      void get().refreshNow();
      window.addEventListener('online', handleOnline);
      document.addEventListener('visibilitychange', handleVisibility);
      window.addEventListener('pageshow', handlePageShow);
    },

    refreshNow() {
      refreshCoordinator.requestFull();
      return refreshCoordinator.flush();
    },

    reconnect() {
      window.clearTimeout(retryTimer);
      if (socket && socket.readyState === WebSocket.OPEN) {
        void get().refreshNow();
        return;
      }
      if (socket) {
        socket.onclose = null;
        socket.close();
        socket = null;
      }
      set({ attempt: 0 });
      connect();
      void get().refreshNow();
    },

    setView: (view) => {
      if (view === 'settings') { get().openSettings(); return; }
      patch({ view, sidebarOpen: false, dialog: null });
    },
    openSettings(options) {
      const view = get().view;
      patch({ view: 'settings', settingsReturnView: view === 'settings' ? get().settingsReturnView : view,
        settingsSection: options?.section ?? 'general', settingsProjectId: options?.projectId ?? get().activeProjectId,
        settingsTeamTab: options?.teamTab ?? 'people',
        dialog: null, sidebarOpen: false });
      window.requestAnimationFrame(() => document.getElementById('settings-title')?.focus());
    },
    setSettingsSection: (settingsSection) => set({ settingsSection }),
    closeSettings() { patch({ view: get().settingsReturnView, dialog: null }); },
    setContextTab: (contextTab) => patch({ contextTab, contextOpen: true }),
    toggleContext: (open) => patch({ contextOpen: open ?? !get().contextOpen }),
    toggleTerminal: (open) => patch({ terminalOpen: open ?? !get().terminalOpen, view: 'workspace' }),
    setTerminalHeight: (terminalHeight) => patch({ terminalHeight }),
    setSidebarOpen: (sidebarOpen) => set({ sidebarOpen }),
    setScope: (scope) => patch({ scope }),
    openDialog: (dialog) => { if (dialog.kind === 'settings') get().openSettings(); else set({ dialog }); },
    closeDialog: () => set({ dialog: null }),
    setGroupMembersOpen: (groupMembersOpenId) => set({ groupMembersOpenId }),
    setGroupActionBusy: (groupActionBusyId) => set({ groupActionBusyId }),

    selectProject(id) {
      const { boot, sessionByProject, teamSessionsByProject, selectedTeamSessionByProject, teamSessionAutoSelectByProject } = get();
      if (!boot?.projects.some((p) => p.id === id)) return;
      const children = groupChildSessionIds(boot.groups);
      const sessions = boot.sessions.filter((s) => s.projectId === id && !children.has(s.id));
      const remembered = sessionByProject[id];
      const teamInfo = teamSessionsByProject[id];
      const rememberedRemoteTeamSessionId = remembered && selectedTeamSessionByProject[id] === remembered ? remembered : null;
      let remoteTeamSessionId = rememberedRemoteTeamSessionId;
      if (teamInfo) {
        remoteTeamSessionId = !teamInfo.hostIsThisDevice && teamInfo.teamSession
          && (teamSessionAutoSelectByProject[id] || teamInfo.teamSession.sessionId === selectedTeamSessionByProject[id])
          ? teamInfo.teamSession.sessionId : null;
      }
      const pick = sessions.find((s) => s.id === remembered) ?? sessions[0];
      const nextSelectedTeam = remoteTeamSessionId
        ? { ...selectedTeamSessionByProject, [id]: remoteTeamSessionId }
        : selectedTeamSessionByProject;
      patch({
        activeProjectId: id, settingsProjectId: id, centerTab: 'session', sidebarOpen: false,
        sessionByProject: remoteTeamSessionId ? { ...sessionByProject, [id]: remoteTeamSessionId } : pick ? { ...sessionByProject, [id]: pick.id } : sessionByProject,
        selectedTeamSessionByProject: nextSelectedTeam,
      });
      if (!remoteTeamSessionId && pick?.unread && get().view === 'workspace') void get().organizeSession(pick.id, { unread: false }).catch(() => {});
    },
    preferTeamSession(projectId) {
      if (!get().boot?.projects.some((project) => project.id === projectId)) return;
      patch({ teamSessionAutoSelectByProject: { ...get().teamSessionAutoSelectByProject, [projectId]: true } });
      const state = get();
      const teamInfo = state.teamSessionsByProject[projectId];
      if (state.activeProjectId === projectId && teamInfo && !teamInfo.hostIsThisDevice && teamInfo.teamSession) {
        get().openTeamSession(projectId, teamInfo.teamSession.sessionId);
      }
    },
    preferTeamSessionIfUnset(projectId) {
      const state = get();
      const teamInfo = state.teamSessionsByProject[projectId];
      if (!state.boot?.projects.some((project) => project.id === projectId) || !teamInfo || teamInfo.hostIsThisDevice
        || state.teamSessionAutoSelectByProject[projectId] !== undefined) return;
      patch({ teamSessionAutoSelectByProject: { ...state.teamSessionAutoSelectByProject, [projectId]: true } });
    },
    setTeamSessionInfo(projectId, teamSession, hostIsThisDevice) {
      set((state) => {
        const old = state.teamSessionsByProject[projectId];
        if (old?.teamSession?.sessionId === teamSession?.sessionId && old?.teamSession?.groupId === teamSession?.groupId && old?.teamSession?.title === teamSession?.title && old?.hostIsThisDevice === hostIsThisDevice) return {};
        const selected = { ...state.selectedTeamSessionByProject };
        if (!teamSession || hostIsThisDevice) {
          if (selected[projectId] === old?.teamSession?.sessionId) delete selected[projectId];
        } else {
          if (selected[projectId] && selected[projectId] !== teamSession.sessionId) delete selected[projectId];
          if (state.sessionByProject[projectId] === teamSession.sessionId) selected[projectId] = teamSession.sessionId;
        }
        return {
          teamSessionsByProject: { ...state.teamSessionsByProject, [projectId]: { teamSession, hostIsThisDevice } },
          selectedTeamSessionByProject: selected,
        };
      });
    },
    restoreTeamSessionSelection(projectId, sessionId) {
      const state = get();
      const selected = state.selectedTeamSessionByProject[projectId] === sessionId;
      const automatic = state.teamSessionAutoSelectByProject[projectId] === true;
      if (state.activeProjectId !== projectId || (!selected && !automatic) || state.sessionByProject[projectId] === sessionId) return;
      patch({ sessionByProject: { ...state.sessionByProject, [projectId]: sessionId },
        selectedTeamSessionByProject: { ...state.selectedTeamSessionByProject, [projectId]: sessionId } });
    },
    openTeamSession(projectId, sessionId) {
      const project = get().boot?.projects.find((item) => item.id === projectId);
      if (!project) return;
      const current = get();
      const ref = current.teamSessionsByProject[projectId]?.teamSession;
      if (!ref || ref.sessionId !== sessionId) return;
      patch({
        explicitSessionOpenVersion: current.explicitSessionOpenVersion + 1,
        activeProjectId: projectId, settingsProjectId: projectId, view: 'workspace', centerTab: 'session', sidebarOpen: false, dialog: null,
        sessionByProject: { ...current.sessionByProject, [projectId]: sessionId },
        selectedTeamSessionByProject: { ...current.selectedTeamSessionByProject, [projectId]: sessionId },
      });
    },
    selectSession(id) {
      const boot = get().boot;
      // Choosing any member of a group opens the group through its anchor session.
      const group = findGroupForSession(boot?.groups, id);
      const s = boot?.sessions.find((x) => x.id === (group?.group.anchorSessionId ?? id));
      if (!boot || !s) return;
      patch({
        explicitSessionOpenVersion: get().explicitSessionOpenVersion + 1,
        activeProjectId: s.projectId, sessionByProject: { ...get().sessionByProject, [s.projectId]: s.id },
        selectedTeamSessionByProject: Object.fromEntries(Object.entries(get().selectedTeamSessionByProject).filter(([projectId]) => projectId !== s.projectId)),
        teamSessionAutoSelectByProject: { ...get().teamSessionAutoSelectByProject, [s.projectId]: false },
        view: 'workspace', centerTab: 'session', sidebarOpen: false,
      });
      const toRead = group ? activeMembers(group).map((member) => boot.sessions.find((x) => x.id === member.sessionId)).filter((x): x is Session => Boolean(x?.unread)) : s.unread ? [s] : [];
      for (const session of toRead) void get().organizeSession(session.id, { unread: false }).catch(() => {});
    },
    applyGroup(snapshot) {
      set((s) => {
        if (!s.boot) return {};
        const groups = s.boot.groups ?? [];
        const next = groups.some((g) => g.group.id === snapshot.group.id) ? groups.map((g) => (g.group.id === snapshot.group.id ? snapshot : g)) : [...groups, snapshot];
        return { boot: { ...s.boot, groups: next } };
      });
    },
    applyArchivedSessions(sessionIds, groupId) {
      flushStreams();
      const ids = new Set(sessionIds);
      for (const id of ids) recentlyArchived.set(id, { mark: requestSeq + 1, at: Date.now() });
      const terminalSessionId = get().terminal.sessionId;
      if (terminalSessionId && ids.has(terminalSessionId)) get().stopTerminal();
      set((s) => {
        if (!s.boot) return {};
        const boot: Bootstrap = {
          ...s.boot,
          sessions: s.boot.sessions.filter((session) => !ids.has(session.id)),
          ...(groupId ? { groups: (s.boot.groups ?? []).filter((group) => group.group.id !== groupId) } : {}),
        };
        const streams = Object.fromEntries(Object.entries(s.streams).filter(([, stream]) => !ids.has(stream.sessionId)));
        const drafts = { ...s.drafts };
        const contextDrafts = { ...s.contextDrafts };
        for (const id of ids) delete drafts[id];
        for (const id of ids) delete contextDrafts[id];
        return {
          boot, streams, drafts, contextDrafts,
          ...(groupId && s.groupMembersOpenId === groupId ? { groupMembersOpenId: null } : {}),
          ...(groupId && s.groupActionBusyId === groupId ? { groupActionBusyId: null } : {}),
          ...resolveSelection(s, boot),
        };
      });
    },
    confirmSessionRestored(sessionId) { recentlyArchived.delete(sessionId); },
    async organizeSession(id, changes) {
      try {
        const updated = await api.updateSession(id, changes);
        // Merge only organization flags: a provider run may have advanced while this request was in flight.
        set((s) => ({ boot: s.boot ? { ...s.boot, sessions: s.boot.sessions.map((session) => session.id === id ? { ...session, pinned: updated.pinned, unread: updated.unread } : session) } : null }));
        await get().refreshNow();
      } catch (error) {
        get().toast('error', errorMessage(error));
        throw error;
      }
    },
    async createSession() {
      const { activeProjectId, creatingSession, connection } = get();
      if (creatingSession) return;
      if (!activeProjectId) { get().toast('error', 'Open a project first.'); return; }
      if (connection !== 'online') { get().toast('error', 'Reconnect to the server to create a session.'); return; }
      set({ creatingSession: true });
      try {
        const session = await api.createSession({ projectId: activeProjectId });
        await get().refreshNow();
        // Keep the server result usable even if the subsequent bootstrap request failed.
        set((s) => ({ boot: s.boot ? { ...s.boot, sessions: [...s.boot.sessions.filter((x) => x.id !== session.id), session] } : s.boot }));
        get().selectSession(session.id);
        window.requestAnimationFrame(() => document.getElementById(`composer-${session.id}`)?.focus());
      } catch (error) {
        get().toast('error', errorMessage(error));
      } finally {
        set({ creatingSession: false });
      }
    },
    selectTask: (selectedTaskId) => set({ selectedTaskId }),
    setCenterTab: (centerTab) => set({ centerTab }),
    setMapSelection: (mapSelection) => set({ mapSelection }),
    setDraft: (sessionId, text) => set((s) => ({ drafts: { ...s.drafts, [sessionId]: text } })),
    setContextDraft: (sessionId, refs) => set((s) => ({ contextDrafts: { ...s.contextDrafts, [sessionId]: refs.slice(0, 10) } })),

    toast(tone, text) {
      const id = toastSeq++;
      set((s) => ({ toasts: [...s.toasts.slice(-3), { id, tone, text }] }));
      window.setTimeout(() => get().dismissToast(id), tone === 'error' ? 8000 : 4000);
    },
    dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),

    startTerminal(cols, rows) {
      const s = get();
      if (s.terminal.status === 'starting' || s.terminal.status === 'running') return;
      const project = s.boot?.projects.find((p) => p.id === s.activeProjectId);
      if (!project) return;
      const session = s.scope === 'session' ? s.boot?.sessions.find((x) => x.id === s.sessionByProject[project.id]) : undefined;
      terminalBus.reset();
      pendingInput = '';
      pendingResize = { cols, rows };
      terminalStartId = `start-${Date.now()}-${++terminalStartSeq}`;
      const ok = send({ type: 'terminal.start', projectId: project.id, sessionId: session?.id, cols, rows, requestId: terminalStartId });
      set({
        terminal: {
          status: ok ? 'starting' : 'lost', terminalId: null, exitCode: null, projectId: project.id, sessionId: session?.id ?? null,
          label: session ? `${session.name} · ${session.isolated ? 'worktree' : 'project folder'}` : `${project.name} · project folder`,
          note: ok ? null : 'Not connected to the server.',
        },
      });
    },
    stopTerminal() {
      const t = get().terminal;
      terminalStartId = null;
      if (t.terminalId) send({ type: 'terminal.stop', terminalId: t.terminalId });
      set({ terminal: { ...initialTerminal } });
    },
    sendTerminalInput(data) {
      const t = get().terminal;
      if (t.status === 'running' && t.terminalId) send({ type: 'terminal.input', terminalId: t.terminalId, data });
      else if (t.status === 'starting') pendingInput += data;
    },
    resizeTerminal(cols, rows) {
      pendingResize = { cols, rows };
      const t = get().terminal;
      if (t.status === 'running' && t.terminalId) send({ type: 'terminal.resize', terminalId: t.terminalId, cols, rows });
    },
  };
});

function handleOnline(): void { useMingle.getState().reconnect(); }
function handleVisibility(): void {
  if (document.visibilityState !== 'visible') return;
  // Catch up missed events without replacing a healthy socket (important for active terminals).
  if (socket && socket.readyState === WebSocket.OPEN) void useMingle.getState().refreshNow();
  else useMingle.getState().reconnect();
}
function handlePageShow(): void { handleVisibility(); }

// React refresh can preserve App's effect while replacing this store module. Boot its replacement explicitly.
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    window.clearTimeout(retryTimer);
    cancelScheduledRefresh();
    window.removeEventListener('online', handleOnline);
    document.removeEventListener('visibilitychange', handleVisibility);
    window.removeEventListener('pageshow', handlePageShow);
    if (socket) { socket.onclose = null; socket.close(); socket = null; }
  });
  useMingle.getState().init();
}

/* Selectors */
export const useProject = (): Project | undefined =>
  useMingle((s) => s.boot?.projects.find((p) => p.id === s.activeProjectId));
export const useActiveSession = (): Session | undefined =>
  useMingle((s) => {
    const id = s.activeProjectId ? s.sessionByProject[s.activeProjectId] : undefined;
    return id ? s.boot?.sessions.find((x) => x.id === id) : undefined;
  });
/** The group the active session anchors, when it has been converted. */
export const useActiveGroup = (): GroupSnapshot | undefined =>
  useMingle((s) => {
    const id = s.activeProjectId ? s.sessionByProject[s.activeProjectId] : undefined;
    return findGroupForSession(s.boot?.groups, id);
  });
export const useGroupById = (groupId: string): GroupSnapshot | undefined =>
  useMingle((s) => s.boot?.groups?.find((g) => g.group.id === groupId));
