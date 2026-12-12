import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { BookOpen, FileCode2, FolderTree, GitBranch, Globe, ListTodo, Network, SquareTerminal, X, ChevronLeft } from 'lucide-react';
import { useMingle } from '../store/store';
import { isDirty, useEditor } from '../store/editor';
import { cx } from '../lib/format';
import { usePresence } from '../lib/motion';
import { Boundary, Badge, Spinner } from '../components/ui';
import { SessionPane } from '../components/Chat';
import { ContextPane } from '../components/ContextPane';
import '../styles/mobile-tools.css';

const EditorPane = lazy(() => import('../components/EditorPane'));
const TerminalPanel = lazy(() => import('../components/TerminalPanel'));

function CenterTabs() {
  const tabs = useEditor((s) => s.tabs);
  const centerTab = useMingle((s) => s.centerTab);
  const sessions = useMingle((s) => s.boot?.sessions);
  if (tabs.length === 0) return null;
  return (
    <div className="ctabs" role="tablist" aria-label="Open views">
      <button type="button" role="tab" aria-selected={centerTab === 'session'} className={cx('ctabs__tab', centerTab === 'session' && 'is-active')} onClick={() => useMingle.getState().setCenterTab('session')}>Session</button>
      {tabs.map((t) => {
        const scope = t.sessionId ? sessions?.find((s) => s.id === t.sessionId)?.name : undefined;
        return (
          <div key={t.key} className={cx('ctabs__tab ctabs__tab--file', centerTab === t.key && 'is-active')} role="presentation">
            <button type="button" role="tab" aria-selected={centerTab === t.key} onClick={() => useMingle.getState().setCenterTab(t.key)} title={scope ? `${t.path} — ${scope}` : t.path}>
              <FileCode2 size={13} aria-hidden="true" />{t.label}{isDirty(t) ? <i className="dirty" aria-label="unsaved changes" /> : null}
            </button>
            <button type="button" className="ctabs__x" aria-label={`Close ${t.path}`} onClick={() => useEditor.getState().close(t.key)}><X size={12} /></button>
          </div>
        );
      })}
    </div>
  );
}

export function Workspace() {
  const [mobileTool, setMobileTool] = useState<string | null>(null);
  const [workbenchOpen, setWorkbenchOpen] = useState(false);
  const centerTab = useMingle((s) => s.centerTab);
  const tabs = useEditor((s) => s.tabs);
  const terminalOpen = useMingle((s) => s.terminalOpen);
  const { present: terminalPresent, closing: terminalClosing } = usePresence(terminalOpen);
  const termHeight = useMingle((s) => s.terminalHeight);
  const contextOpen = useMingle((s) => s.contextOpen);
  const editorActive = centerTab !== 'session' && tabs.some((t) => t.key === centerTab);
  const mobileToolMode = Boolean(mobileTool || contextOpen || terminalOpen || editorActive);
  const drag = useRef<{ y: number; h: number } | null>(null);
  const wasTerminalOpen = useRef(terminalOpen);
  const terminalFocusFrame = useRef<number | null>(null);

  useEffect(() => {
    if (centerTab !== 'session' && !tabs.some((t) => t.key === centerTab)) useMingle.getState().setCenterTab('session');
  }, [centerTab, tabs]);
  useEffect(() => {
    if (editorActive && mobileTool === 'files' && window.matchMedia('(max-width: 640px)').matches) {
      setMobileTool('editor');
      useMingle.getState().toggleContext(false);
    }
  }, [editorActive, mobileTool]);
  useEffect(() => {
    if (!contextOpen && !terminalOpen && !editorActive && mobileTool) setMobileTool(null);
  }, [contextOpen, terminalOpen, editorActive, mobileTool]);
  useEffect(() => {
    if (terminalOpen) {
      wasTerminalOpen.current = true;
      if (terminalFocusFrame.current !== null) window.cancelAnimationFrame(terminalFocusFrame.current);
      terminalFocusFrame.current = null;
      return;
    }
    if (!wasTerminalOpen.current) return;
    wasTerminalOpen.current = false;
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || (!active.closest('.workspace__term') && active !== document.body)) return;
    terminalFocusFrame.current = window.requestAnimationFrame(() => {
      terminalFocusFrame.current = null;
      if (!useMingle.getState().terminalOpen) {
        const target = window.matchMedia('(max-width: 640px)').matches
          ? document.querySelector<HTMLButtonElement>('.mobile-workbench__trigger')
          : document.querySelector<HTMLButtonElement>('.header__actions button[aria-label="Show terminal"]');
        target?.focus({ preventScroll: true });
      }
    });
  }, [terminalOpen]);
  useEffect(() => () => { if (terminalFocusFrame.current !== null) window.cancelAnimationFrame(terminalFocusFrame.current); }, []);

  const onDrag = useCallback((e: PointerEvent) => {
    if (!drag.current) return;
    const h = Math.max(140, Math.min(window.innerHeight * 0.7, drag.current.h + (drag.current.y - e.clientY)));
    useMingle.getState().setTerminalHeight(Math.round(h));
  }, []);
  const endDrag = useCallback(() => {
    drag.current = null;
    window.removeEventListener('pointermove', onDrag);
    window.removeEventListener('pointerup', endDrag);
    document.body.style.userSelect = '';
  }, [onDrag]);

  return (
    <div className={cx('workspace', contextOpen && 'has-context', mobileToolMode && 'mobile-tool-mode')}>
      <nav className="mobile-workbench" aria-label="Session workbench">
        {mobileToolMode ? <button type="button" className="mobile-workbench__back" onClick={() => {
          if (mobileTool === 'editor') {
            useMingle.getState().setCenterTab('session'); setMobileTool('files'); useMingle.getState().setContextTab('files'); return;
          }
          setMobileTool(null); setWorkbenchOpen(false); useMingle.getState().toggleContext(false); useMingle.getState().toggleTerminal(false); useMingle.getState().setCenterTab('session');
        }}><ChevronLeft size={16} /> {mobileTool === 'editor' ? 'Files' : 'Session'}</button> : <button type="button" className="mobile-workbench__trigger" aria-expanded={workbenchOpen} onClick={() => setWorkbenchOpen((open) => !open)}><span><FolderTree size={15} /> Workbench</span><span className="mobile-workbench__hint">Files, Git, terminal & more</span></button>}
        {!mobileToolMode && workbenchOpen ? <div className="mobile-workbench__tools">
          <button type="button" onClick={() => { setMobileTool('files'); setWorkbenchOpen(false); useMingle.getState().setContextTab('files'); }}><FolderTree size={15} />Files</button>
          <button type="button" onClick={() => { setMobileTool('git'); setWorkbenchOpen(false); useMingle.getState().setContextTab('changes'); }}><GitBranch size={15} />Git</button>
          <button type="button" onClick={() => { setMobileTool('terminal'); setWorkbenchOpen(false); useMingle.getState().toggleTerminal(true); }}><SquareTerminal size={15} />Terminal</button>
          <button type="button" onClick={() => { setMobileTool('browser'); setWorkbenchOpen(false); useMingle.getState().setContextTab('browser'); }}><Globe size={15} />Browser</button>
          <button type="button" onClick={() => { setMobileTool('memory'); setWorkbenchOpen(false); useMingle.getState().setContextTab('memory'); }}><BookOpen size={15} />Memory</button>
          <button type="button" onClick={() => useMingle.getState().setView('tasks')}><ListTodo size={15} />Tasks</button>
          <button type="button" onClick={() => useMingle.getState().setView('team-structure')}><Network size={15} />Team</button>
        </div> : null}
        {mobileToolMode ? <span className="mobile-workbench__title">{mobileTool === 'git' ? 'Git changes' : mobileTool === 'files' ? 'Files' : mobileTool === 'browser' ? 'Browser' : mobileTool === 'memory' ? 'Project memory' : mobileTool === 'terminal' ? 'Terminal' : editorActive ? 'Editor' : 'Session'}</span> : null}
      </nav>
      <div className="workspace__center">
        <CenterTabs />
        <div className="workspace__main">
          <div className="workspace__pane" hidden={editorActive}><SessionPane /></div>
          {tabs.length > 0 ? (
            <div className="workspace__pane" hidden={!editorActive}>
              {editorActive ? (
                <Boundary label="Editor">
                  <Suspense fallback={<div className="editor__state"><Spinner label="Loading editor" /><span className="muted small">Loading editor…</span></div>}>
                    <EditorPane tabKey={centerTab} />
                  </Suspense>
                </Boundary>
              ) : null}
            </div>
          ) : null}
        </div>
        {terminalPresent ? (
          <div className={cx('workspace__term', terminalClosing && 'is-closing')} aria-hidden={terminalClosing || undefined} inert={terminalClosing} style={{ height: terminalClosing ? 0 : termHeight }}>
            <div
              className="resizer" role="separator" aria-orientation="horizontal" aria-label="Resize terminal" tabIndex={0}
              onPointerDown={(e) => {
                drag.current = { y: e.clientY, h: termHeight };
                document.body.style.userSelect = 'none';
                window.addEventListener('pointermove', onDrag);
                window.addEventListener('pointerup', endDrag);
                e.preventDefault();
              }}
              onKeyDown={(e) => {
                if (e.key === 'ArrowUp') useMingle.getState().setTerminalHeight(Math.min(termHeight + 24, Math.round(window.innerHeight * 0.7)));
                if (e.key === 'ArrowDown') useMingle.getState().setTerminalHeight(Math.max(140, termHeight - 24));
              }}
            />
            <Boundary label="Terminal">
              <Suspense fallback={<div className="editor__state"><Spinner label="Loading terminal" /><Badge>Loading terminal…</Badge></div>}><TerminalPanel active={terminalOpen} /></Suspense>
            </Boundary>
          </div>
        ) : null}
      </div>
      <ContextPane />
      <button type="button" className={cx('context-scrim', contextOpen && 'is-open')} aria-label="Close context pane" aria-hidden={!contextOpen} inert={!contextOpen} tabIndex={-1} onClick={() => useMingle.getState().toggleContext(false)} />
    </div>
  );
}
