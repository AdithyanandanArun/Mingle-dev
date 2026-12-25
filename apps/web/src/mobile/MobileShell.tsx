import { useEffect, useMemo, useRef, useState } from 'react';
import { Activity, ArrowLeft, Check, ChevronDown, Clock3, FolderOpen, MoreHorizontal, Pin, Plus, Search, Settings, SquareKanban, TerminalSquare, Users, Waypoints, X } from 'lucide-react';
import { useMingle, useActiveSession, useProject } from '../store/store';
import { relativeTime, useNow, cx } from '../lib/format';
import { Menu, MenuItem, MenuLabel, MenuSeparator, ProviderMark, PROVIDER_NAME, StatusDot } from '../components/ui';
import { SUBAGENT_RESULT_KIND, type Session } from '@mingle/contracts';
import { activeMembers, findGroupForSession, groupChildSessionIds, groupSessionStatus } from '../lib/groups';
import './MobileShell.css';

type MobileScreen = 'home' | 'conversation';

export function MobileShell({ screen, onScreenChange }: { screen: MobileScreen; onScreenChange(screen: MobileScreen): void }) {
  const boot = useMingle((s) => s.boot);
  const project = useProject();
  const session = useActiveSession();
  const teamInfo = useMingle((s) => project ? s.teamSessionsByProject[project.id] : undefined);
  const selectedSessionId = useMingle((s) => project ? s.sessionByProject[project.id] : undefined);
  const view = useMingle((s) => s.view);
  const connection = useMingle((s) => s.connection);
  const creatingSession = useMingle((s) => s.creatingSession);
  const [query, setQuery] = useState('');
  const [moreOpen, setMoreOpen] = useState(false);
  const [actionSession, setActionSession] = useState<Session | null>(null);
  const pushedMobileEntry = useRef(false);
  const sheetOpen = moreOpen || Boolean(actionSession);
  useEffect(() => {
    if (!sheetOpen) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const sheet = document.querySelector<HTMLElement>('.mobile-more');
    sheet?.querySelector<HTMLElement>('button')?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); setMoreOpen(false); setActionSession(null); return; }
      if (event.key !== 'Tab' || !sheet) return;
      const items = [...sheet.querySelectorAll<HTMLElement>('button:not(:disabled)')];
      const edge = event.shiftKey ? items[0] : items.at(-1);
      if (document.activeElement === edge || !sheet.contains(document.activeElement)) {
        event.preventDefault();
        (event.shiftKey ? items.at(-1) : items[0])?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      // Leave focus alone when the choice moved it elsewhere, for example into a dialog.
      if (opener?.isConnected && (document.activeElement === document.body || sheet?.contains(document.activeElement))) opener.focus();
    };
  }, [sheetOpen]);
  const now = useNow();
  useEffect(() => {
    if (screen !== 'conversation' || view !== 'workspace' || !window.matchMedia('(max-width: 640px)').matches) return;
    if (window.history.state?.mingleMobileScreen !== 'conversation') {
      window.history.pushState({ ...(window.history.state ?? {}), mingleMobileScreen: 'conversation' }, '');
    }
    pushedMobileEntry.current = true;
  }, [screen, view]);
  useEffect(() => {
    const onPopState = (event: PopStateEvent) => {
      if (pushedMobileEntry.current) {
        pushedMobileEntry.current = false;
        onScreenChange('home');
      }
      if (event.state?.mingleMobileScreen === 'conversation') {
        pushedMobileEntry.current = true;
        onScreenChange('conversation');
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [onScreenChange]);
  const sessions = useMemo(() => {
    const children = groupChildSessionIds(boot?.groups);
    return (boot?.sessions ?? []).filter((item) => item.projectId === project?.id && !item.parentSessionId && !children.has(item.id)).map((item) => {
      const group = findGroupForSession(boot?.groups, item.id);
      if (!group || group.group.anchorSessionId !== item.id) return item;
      const members = activeMembers(group).map((member) => boot?.sessions.find((candidate) => candidate.id === member.sessionId)).filter((candidate): candidate is Session => Boolean(candidate));
      return { ...item, status: groupSessionStatus(group, boot?.sessions ?? []), unread: members.some((candidate) => candidate.unread), updatedAt: members.reduce((latest, candidate) => candidate.updatedAt > latest ? candidate.updatedAt : latest, item.updatedAt) };
    });
  }, [boot?.sessions, boot?.groups, project?.id]);
  const latestMessages = useMemo(() => {
    const latest = new Map<string, { content: string; role: string; createdAt: string }>();
    for (const message of boot?.messages ?? []) {
      if ((message.role !== 'user' && message.role !== 'assistant') || message.kind === SUBAGENT_RESULT_KIND) continue;
      const previous = latest.get(message.sessionId);
      if (!previous || message.createdAt > previous.createdAt) latest.set(message.sessionId, message);
    }
    return latest;
  }, [boot?.messages]);
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const sharedSession = teamInfo && !teamInfo.hostIsThisDevice ? teamInfo.teamSession : null;
  const visibleSharedSession = sharedSession && (!normalizedQuery || sharedSession.title.toLocaleLowerCase().includes(normalizedQuery)) ? sharedSession : null;
  const activeSharedSession = sharedSession?.sessionId === selectedSessionId ? sharedSession : null;
  const filtered = sessions.filter((item) => !normalizedQuery || `${item.name} ${item.model} ${PROVIDER_NAME[item.provider]}`.toLocaleLowerCase().includes(normalizedQuery));
  const pinned = filtered.filter((item) => item.pinned).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const attention = filtered.filter((item) => !item.pinned && (item.status === 'waiting' || item.status === 'error')).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const running = filtered.filter((item) => !item.pinned && item.status === 'running').sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const recent = filtered.filter((item) => !item.pinned && item.status !== 'running' && item.status !== 'waiting' && item.status !== 'error').sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const navigate = (target: 'sessions' | 'activity' | 'tasks') => {
    const store = useMingle.getState();
    if (target === 'sessions') {
      onScreenChange('home');
      store.setView('workspace');
    } else {
      onScreenChange('home');
      store.setView(target);
    }
    setMoreOpen(false);
  };

  return <>
    <section className="mobile-home" aria-label="Sessions" tabIndex={-1}>
      <header className="mobile-home__top">
        <img src="/mingle.svg" width="22" height="22" alt="" aria-hidden="true" />
        <Menu width={300} trigger={(props) => <button type="button" className="mobile-project" {...props} aria-label={`Project: ${project?.name ?? 'Choose a project'}`}>
          <FolderOpen size={15} /><span>{project?.name ?? 'Choose a project'}</span><ChevronDown size={14} />
        </button>}>
          <MenuLabel>Projects</MenuLabel>
          {(boot?.projects ?? []).map((item) => <MenuItem key={item.id} selected={item.id === project?.id} onSelect={() => useMingle.getState().selectProject(item.id)} icon={<FolderOpen size={14} />} hint={item.isExample ? 'example' : undefined}>{item.name}</MenuItem>)}
          <MenuSeparator />
          <MenuItem icon={<Plus size={14} />} onSelect={() => useMingle.getState().openDialog({ kind: 'project' })}>Open project…</MenuItem>
        </Menu>
        <button className="mobile-icon-button" type="button" aria-label="Search sessions and commands" onClick={() => useMingle.getState().openDialog({ kind: 'palette' })}><Search size={18} /></button>
        <button className="mobile-icon-button" type="button" aria-label="New session" disabled={!project || creatingSession || connection !== 'online'} onClick={() => void useMingle.getState().createSession()}>{creatingSession ? <span className="mobile-spinner" /> : <Plus size={19} />}</button>
      </header>
      <div className="mobile-home__project-note">
        <div><span className="mobile-eyebrow">Workspace</span><strong>{project?.name ?? 'No project selected'}</strong>{project?.isExample ? <span className="mobile-example">Example</span> : null}</div>
        <span className={cx('mobile-connection', `is-${connection}`)}><i />{connection === 'online' ? 'Connected' : connection === 'connecting' ? 'Connecting' : 'Offline'}</span>
      </div>
      <label className="mobile-search"><Search size={16} /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Find a session" aria-label="Find a session" />{query ? <button type="button" aria-label="Clear search" onClick={() => setQuery('')}><X size={15} /></button> : null}</label>
      <div className="mobile-session-scroll">
        {!project ? <div className="mobile-empty"><FolderOpen size={22} /><strong>Choose a project to begin</strong><span>Your sessions will appear here.</span><button type="button" onClick={() => useMingle.getState().openDialog({ kind: 'project' })}>Open project</button></div> : null}
        {project && !sessions.length && !sharedSession ? <div className="mobile-empty"><TerminalSquare size={22} /><strong>Start a session</strong><span>Ask an agent to work in this project.</span><button type="button" disabled={connection !== 'online' || creatingSession} onClick={() => void useMingle.getState().createSession()}>New session</button></div> : null}
        {project && (sessions.length > 0 || sharedSession) && !filtered.length && !visibleSharedSession ? <div className="mobile-no-results">No sessions match “{query}”.</div> : null}
        {project && visibleSharedSession ? <section className="mobile-session-group">
          <h2>Shared project conversation</h2>
          <div className={cx('mobile-session-row', activeSharedSession && 'is-current')}>
            <button type="button" className="mobile-session" onClick={() => useMingle.getState().openTeamSession(project.id, visibleSharedSession.sessionId)}>
              <span className="mobile-session__mark"><Users size={16} /></span>
              <span className="mobile-session__body"><strong>{visibleSharedSession.title}</strong></span>
            </button>
          </div>
        </section> : null}
        {([['Pinned', pinned], ['Needs attention', attention], ['Running', running], ['Recent', recent]] as [string, Session[]][]).map(([title, items]) => items.length ? <section className="mobile-session-group" key={title}>
          <h2>{title}<span>{items.length}</span></h2>
          {items.map((item) => <div className={cx('mobile-session-row', item.id === session?.id && 'is-current')} key={item.id}>
            <button type="button" className="mobile-session" onClick={() => useMingle.getState().selectSession(item.id)}>
              <span className="mobile-session__mark"><ProviderMark provider={item.provider} size={16} /></span>
              <span className="mobile-session__body"><strong>{item.name}</strong><span><span>{item.branch || PROVIDER_NAME[item.provider]}</span><span>·</span><span>{relativeTime(item.updatedAt, now)}</span></span>{latestMessages.get(item.id)?.content.trim() ? <small>{latestMessages.get(item.id)!.content.trim().replace(/\s+/g, ' ').slice(0, 100)}</small> : null}</span>
              <span className="mobile-session__state">{item.pinned ? <Pin size={13} aria-label="Pinned" /> : null}<StatusDot status={item.status} label={false} /><small>{item.status === 'idle' ? '' : item.status}</small></span>
            </button>
            <button type="button" className="mobile-session__more" aria-label={`Actions for ${item.name}`} onClick={() => setActionSession(item)}><MoreHorizontal size={17} /></button>
          </div>)}
        </section> : null)}
      </div>
    </section>

    {screen === 'conversation' && view === 'workspace' ? <header className="mobile-conversation-header">
      <button type="button" className="mobile-back" onClick={() => pushedMobileEntry.current ? window.history.back() : onScreenChange('home')} aria-label="Back to sessions"><ArrowLeft size={19} /><span>Sessions</span></button>
      <div className="mobile-conversation-title"><strong>{session?.name ?? activeSharedSession?.title ?? 'Workspace'}</strong>{session ? <span><StatusDot status={session.status} label={false} />{session.status}</span> : null}</div>
      <button className="mobile-icon-button" type="button" aria-label="Session actions" onClick={() => useMingle.getState().openDialog({ kind: 'palette' })}><MoreHorizontal size={19} /></button>
    </header> : null}

    <nav className="mobile-bottom-nav" aria-label="Workspace navigation" hidden={screen === 'conversation' && view === 'workspace'}>
      <button type="button" className={cx(view === 'workspace' && 'is-active')} aria-current={view === 'workspace' ? 'page' : undefined} onClick={() => navigate('sessions')}><TerminalSquare size={19} /><span>Sessions</span></button>
      <button type="button" className={cx(view === 'activity' && 'is-active')} aria-current={view === 'activity' ? 'page' : undefined} onClick={() => navigate('activity')}><Activity size={19} /><span>Activity</span></button>
      <button type="button" className={cx(view === 'tasks' && 'is-active')} aria-current={view === 'tasks' ? 'page' : undefined} onClick={() => navigate('tasks')}><SquareKanban size={19} /><span>Tasks</span></button>
      <button type="button" className={cx(moreOpen && 'is-active')} aria-expanded={moreOpen} onClick={() => setMoreOpen((value) => !value)}><MoreHorizontal size={19} /><span>More</span></button>
    </nav>

    {moreOpen ? <><button type="button" className="mobile-more-scrim" aria-label="Close More menu" onClick={() => setMoreOpen(false)} /><section className="mobile-more" role="dialog" aria-modal="true" aria-label="More workspace destinations">
      <div className="mobile-more__handle" />
      <div className="mobile-more__title"><strong>More</strong><button type="button" className="mobile-icon-button" aria-label="Close" onClick={() => setMoreOpen(false)}><X size={17} /></button></div>
      <button type="button" onClick={() => { useMingle.getState().setView('map'); setMoreOpen(false); }}><Waypoints size={17} /><span><strong>Agent map</strong><small>View active agents</small></span></button>
      <button type="button" onClick={() => { useMingle.getState().setView('team-structure'); setMoreOpen(false); }}><Users size={17} /><span><strong>Team structure</strong><small>People and projects</small></span></button>
      <button type="button" onClick={() => { project && useMingle.getState().openSettings({ section: 'project', projectId: project.id }); setMoreOpen(false); }}><FolderOpen size={17} /><span><strong>Project tools</strong><small>Project settings and context</small></span></button>
      <button type="button" onClick={() => { useMingle.getState().openSettings(); setMoreOpen(false); }}><Settings size={17} /><span><strong>Settings</strong><small>Providers, usage, account and remote access</small></span></button>
      <button type="button" onClick={() => { useMingle.getState().openDialog({ kind: 'shortcuts' }); setMoreOpen(false); }}><Clock3 size={17} /><span><strong>Keyboard shortcuts</strong><small>See available commands</small></span></button>
      <div className="mobile-more__footer"><Check size={13} /> Local workspace · {connection === 'online' ? 'Connected' : connection === 'connecting' ? 'Connecting' : 'Offline'}</div>
    </section></> : null}
    {actionSession ? <><button type="button" className="mobile-more-scrim" aria-label="Close session actions" onClick={() => setActionSession(null)} /><section className="mobile-more mobile-session-actions" role="dialog" aria-modal="true" aria-label={`Actions for ${actionSession.name}`}>
      <div className="mobile-more__handle" /><div className="mobile-more__title"><strong>{actionSession.name}</strong><button type="button" className="mobile-icon-button" aria-label="Close" onClick={() => setActionSession(null)}><X size={17} /></button></div>
      <button type="button" onClick={() => { void useMingle.getState().organizeSession(actionSession.id, { pinned: !actionSession.pinned }); setActionSession(null); }}><Pin size={17} /><span><strong>{actionSession.pinned ? 'Unpin session' : 'Pin session'}</strong><small>Keep it near the top</small></span></button>
      <button type="button" onClick={() => { useMingle.getState().openDialog({ kind: 'rename', sessionId: actionSession.id }); setActionSession(null); }}><Settings size={17} /><span><strong>Rename session</strong><small>Change its display name</small></span></button>
      <button type="button" onClick={() => { useMingle.getState().organizeSession(actionSession.id, { unread: !actionSession.unread }); setActionSession(null); }}><Check size={17} /><span><strong>{actionSession.unread ? 'Mark as read' : 'Mark as unread'}</strong><small>Update its attention status</small></span></button>
      {findGroupForSession(boot?.groups, actionSession.id)?.group.anchorSessionId === actionSession.id
        ? <button type="button" onClick={() => { useMingle.getState().openDialog({ kind: 'add-agent', sessionId: actionSession.id }); setActionSession(null); }}><Users size={17} /><span><strong>Add agent</strong><small>Bring another agent into this group</small></span></button>
        : null}
      <button type="button" onClick={() => { useMingle.getState().openDialog({ kind: 'delete-session', sessionId: actionSession.id }); setActionSession(null); }}><X size={17} /><span><strong>Delete session…</strong><small>Remove this session from the project</small></span></button>
    </section></> : null}
  </>;
}
