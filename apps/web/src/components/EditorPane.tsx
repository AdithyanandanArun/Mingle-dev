import { useEffect, useRef, useState } from 'react';
import Editor, { type OnMount } from '@monaco-editor/react';
import { RefreshCw, Save, FileWarning, Quote } from 'lucide-react';
import type { editor as MonacoEditor } from 'monaco-editor';
import './monacoSetup';
import { useMingle } from '../store/store';
import { isDirty, useEditor } from '../store/editor';
import { Button, EmptyState, IconButton, InlineError, MOD, Spinner, isMac } from './ui';
import { appendSelectionQuote, canQuoteIntoActiveDraft, formatSelectionQuote } from './editorQuote';
import { loadDraft, saveDraft, MAX_DRAFT_CHARS } from '../lib/conversationPersistence';
import './editor-pane.css';

export default function EditorPane({ tabKey }: { tabKey: string }) {
  const tab = useEditor((s) => s.tabs.find((t) => t.key === tabKey));
  const theme = useMingle((s) => s.boot?.settings.theme ?? 'dark');
  const fontSize = useMingle((s) => s.boot?.settings.fontSize ?? 14);
  const activeProjectId = useMingle((s) => s.activeProjectId);
  const activeSessionId = useMingle((s) => s.activeProjectId ? s.sessionByProject[s.activeProjectId] ?? null : null);
  const groups = useMingle((s) => s.boot?.groups);
  const editorScale = fontSize / 14;
  const sessionName = useMingle((s) => (tab?.sessionId ? s.boot?.sessions.find((x) => x.id === tab.sessionId)?.name : undefined));
  const [selection, setSelection] = useState<{ text: string; startLine: number; endLine: number } | null>(null);
  const monacoRef = useRef<MonacoEditor.IStandaloneCodeEditor | null>(null);

  const onMount: OnMount = (instance) => {
    monacoRef.current = instance;
    const refresh = () => {
      const model = instance.getModel();
      const range = instance.getSelection();
      const text = model && range ? model.getValueInRange(range) : '';
      setSelection(text ? { text, startLine: range!.startLineNumber, endLine: range!.endLineNumber } : null);
    };
    instance.onDidChangeCursorSelection(refresh);
    instance.onDidChangeModelContent(refresh);
    refresh();
  };

  const quoteSelection = () => {
    const currentTab = useEditor.getState().tabs.find((item) => item.key === tabKey);
    const state = useMingle.getState();
    const activeSessionId = state.activeProjectId ? state.sessionByProject[state.activeProjectId] : null;
    const targetSession = activeSessionId ? state.boot?.sessions.find((item) => item.id === activeSessionId) : undefined;
    const grouped = (state.boot?.groups ?? []).some((group) => group.group.anchorSessionId === activeSessionId
      || group.members.some((member) => member.sessionId === activeSessionId));
    const instance = monacoRef.current;
    const model = instance?.getModel();
    const range = instance?.getSelection();
    const currentSelection = model && range && currentTab && model.getValue() === currentTab.draft ? model.getValueInRange(range) : '';
    const startLine = range?.startLineNumber ?? 0;
    const endLine = range && range.endLineNumber > startLine && range.endColumn === 1 ? range.endLineNumber - 1 : range?.endLineNumber ?? 0;
    if (!currentTab || !currentSelection || currentSelection.length > 10_000 || !targetSession || !canQuoteIntoActiveDraft({
      tabKey, tabProjectId: currentTab.projectId, tabSessionId: currentTab.sessionId,
      activeProjectId: state.activeProjectId, activeSessionId, centerTab: state.centerTab,
      sessionProjectId: targetSession.projectId, parentSessionId: targetSession.parentSessionId,
      isGroupAnchor: grouped,
    })) return;
    const quote = formatSelectionQuote(currentTab.path, startLine, endLine, currentSelection);
    let draft = state.drafts[targetSession.id];
    if (draft === undefined) {
      try { draft = loadDraft(targetSession.id) ?? ''; } catch { draft = ''; }
    }
    const next = appendSelectionQuote(draft, quote);
    if (next.length > MAX_DRAFT_CHARS) {
      state.toast('info', 'The session draft has reached its 20,000 character limit. Shorten the selection before quoting it.');
      return;
    }
    state.setDraft(targetSession.id, next);
    try { saveDraft(targetSession.id, next); } catch { /* The active session draft remains available in memory. */ }
    state.setCenterTab('session');
    requestAnimationFrame(() => document.getElementById(`composer-${targetSession.id}`)?.focus());
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's' && useMingle.getState().centerTab === tabKey) {
        e.preventDefault();
        void useEditor.getState().save(tabKey);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [tabKey]);

  if (!tab) return <EmptyState title="File closed" />;
  const dirty = isDirty(tab);
  const live = useMingle.getState();
  const liveSessionId = activeSessionId;
  const liveSession = liveSessionId ? live.boot?.sessions.find((item) => item.id === liveSessionId) : undefined;
  const liveGrouped = (groups ?? []).some((group) => group.group.anchorSessionId === liveSessionId
    || group.members.some((member) => member.sessionId === liveSessionId));
  const quoteEligible = Boolean(liveSession && canQuoteIntoActiveDraft({
    tabKey, tabProjectId: tab.projectId, tabSessionId: tab.sessionId, activeProjectId,
    activeSessionId: liveSessionId, centerTab: live.centerTab, sessionProjectId: liveSession.projectId,
    parentSessionId: liveSession.parentSessionId, isGroupAnchor: liveGrouped,
  }));

  return (
    <div className="editor">
      <div className="editor__bar">
        <span className="editor__path" title={tab.path}>{tab.path}</span>
        <span className="chip">{tab.sessionId ? (sessionName ? `${sessionName} scope` : 'session scope') : 'project scope'}</span>
        <span className="chip chip--mono">{tab.language}</span>
        <span className="spacer" />
        {tab.status === 'ready' && tab.sessionId && <span className="editor__quote"><Button size="sm" onClick={quoteSelection} disabled={!quoteEligible || !selection || selection.text.length > 10_000} why={!quoteEligible ? 'Open the matching root session to quote into its draft' : selection?.text.length ? 'Selection is too large to add safely' : 'Select text to add it to the active session draft'}><Quote size={13} /> Quote selection</Button></span>}
        <IconButton label="Reload from disk" onClick={() => void useEditor.getState().reload(tab.key)} disabled={tab.status === 'loading' || tab.saving} why={tab.saving ? 'Wait for the save to finish' : 'Loading'}><RefreshCw size={14} /></IconButton>
        <Button size="sm" variant="primary" busy={tab.saving} disabled={!dirty || tab.status !== 'ready'} why={tab.status !== 'ready' ? 'File is not loaded' : 'No unsaved changes'} onClick={() => void useEditor.getState().save(tab.key)}>
          <Save size={13} /> Save <span className="kbdline">{isMac ? `${MOD}S` : `${MOD}+S`}</span>
        </Button>
      </div>
      {tab.saveError ? <div className="editor__save-error"><InlineError onRetry={() => void useEditor.getState().save(tab.key)}>Could not save {tab.path}: {tab.saveError}. Your changes are still in the editor.</InlineError></div> : null}
      <div className="editor__body">
        {tab.status === 'loading' ? <div className="editor__state"><Spinner label="Loading file" /></div> : null}
        {tab.status === 'error' ? (
          <EmptyState icon={<FileWarning size={20} />} title="Can't open this file" action={<Button onClick={() => void useEditor.getState().reload(tab.key)}>Try again</Button>}>{tab.error}</EmptyState>
        ) : null}
        {tab.status === 'ready' ? (
          <Editor
            path={tab.key} language={tab.language} value={tab.draft} theme={theme === 'light' ? 'mingle-light' : 'mingle-dark'}
            onChange={(v) => useEditor.getState().edit(tab.key, v ?? '')}
            onMount={onMount}
            loading={<div className="editor__state"><Spinner label="Starting editor" /></div>}
            options={{
              minimap: { enabled: false }, fontFamily: 'JetBrains Mono, ui-monospace, SF Mono, Menlo, Consolas, monospace', fontSize: Math.round(13 * editorScale), lineHeight: Math.round(21 * editorScale),
              padding: { top: 14, bottom: 14 }, scrollBeyondLastLine: false, smoothScrolling: true, automaticLayout: true, renderLineHighlight: 'line',
              tabSize: 2, bracketPairColorization: { enabled: true }, fontLigatures: true, overviewRulerBorder: false, wordWrap: tab.language === 'markdown' || tab.language === 'plaintext' ? 'on' : 'off',
            }}
          />
        ) : null}
      </div>
    </div>
  );
}
