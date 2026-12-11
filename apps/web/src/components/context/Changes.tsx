import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, FileCode2, GitBranch, RefreshCw, Search, ChevronLeft, ChevronDown } from 'lucide-react';
import type { GitStatus } from '@mingle/contracts';
import { api, errorMessage } from '../../lib/api';
import { useActiveSession, useMingle } from '../../store/store';
import { useEditor } from '../../store/editor';
import { parseDiff, type DiffFile } from '../../lib/diff';
import { cx } from '../../lib/format';
import { usePresence } from '../../lib/motion';
import { Badge, EmptyState, IconButton, InlineError, Spinner } from '../ui';
import { ScopeSwitch, useScopeIds } from './scope';
import { matchingChangedPaths, nextDiffPath } from './changesNavigation';

const LINE_CAP = 1500;

const statusTone = (s: string): 'ok' | 'warn' | 'err' | 'info' | 'neutral' => {
  const c = s.trim()[0] ?? '';
  return c === 'A' || c === '?' ? 'ok' : c === 'D' ? 'err' : c === 'M' ? 'warn' : c === 'R' ? 'info' : 'neutral';
};

const DiffBlock = memo(function DiffBlock({ file, projectId, sessionId, defaultOpen, reviewTarget }: { file: DiffFile; projectId: string; sessionId: string | null; defaultOpen: boolean; reviewTarget: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  useEffect(() => { if (reviewTarget) setOpen(true); }, [reviewTarget]);
  const { present: bodyPresent, closing: bodyClosing } = usePresence(open);
  const [all, setAll] = useState(false);
  const shown = all ? file.lines : file.lines.slice(0, LINE_CAP);
  return (
    <section className={cx('diff', reviewTarget && 'is-review-target')} id={`diff-${encodeURIComponent(file.path)}`}>
      <header className="diff__head">
        <button type="button" className="diff__toggle" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          <ChevronRight size={13} className={cx('trow__chev', open && 'is-open')} aria-hidden="true" />
          <span className="diff__path" title={file.path}>{file.path}</span>
        </button>
        <span className="diff__stat"><b className="add">+{file.adds}</b> <b className="del">−{file.dels}</b></span>
        <IconButton label={`Open ${file.path} in editor`} onClick={() => { useMingle.getState().setView('workspace'); useEditor.getState().open(projectId, sessionId, file.path); }}><FileCode2 size={13} /></IconButton>
      </header>
      {bodyPresent ? (
        <div className={cx('diff__body-frame', bodyClosing && 'is-closing')} aria-hidden={bodyClosing || undefined} inert={bodyClosing}>
          <div className="diff__body" role="table" aria-label={`Diff for ${file.path}`}>
            {file.binary ? <p className="muted small pane-pad">Binary file changed.</p> : null}
            {shown.map((l, i) => (
              <div key={i} role="row" className={cx('dl', `dl--${l.kind}`)}>
                <span className="dl__no" aria-hidden="true">{l.oldNo ?? ''}</span>
                <span className="dl__no" aria-hidden="true">{l.newNo ?? ''}</span>
                <span className="dl__sign" aria-hidden="true">{l.kind === 'add' ? '+' : l.kind === 'del' ? '−' : ''}</span>
                <code className="dl__text">{l.text || ' '}</code>
              </div>
            ))}
            {!all && file.lines.length > LINE_CAP ? <button type="button" className="link-btn pane-pad" onClick={() => setAll(true)}>Show {file.lines.length - LINE_CAP} more lines</button> : null}
          </div>
        </div>
      ) : null}
    </section>
  );
});

export function Changes({ active }: { active: boolean }) {
  const ids = useScopeIds();
  const rev = useActiveSession()?.updatedAt;
  const [git, setGit] = useState<GitStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [filter, setFilter] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [allOpen, setAllOpen] = useState(true);
  const [reviewPath, setReviewPath] = useState<string | null>(null);
  const requestId = useRef(0);

  const load = useCallback(async () => {
    if (!ids.projectId) return;
    const currentRequest = ++requestId.current;
    setLoading(true);
    try {
      const result = await api.git(ids.projectId, ids.sessionId);
      if (currentRequest !== requestId.current) return;
      setGit(result); setError(null);
    } catch (e) {
      if (currentRequest === requestId.current) setError(errorMessage(e));
    } finally {
      if (currentRequest === requestId.current) setLoading(false);
    }
  }, [ids.projectId, ids.sessionId]);

  useEffect(() => { requestId.current++; setGit(null); setError(null); setLoading(false); setFilter(null); setQuery(''); setReviewPath(null); }, [ids.projectId, ids.sessionId]);
  useEffect(() => { if (active) void load(); }, [active, load, rev]);

  const files = useMemo(() => parseDiff(git?.diff ?? ''), [git?.diff]);
  const visibleChangedPaths = matchingChangedPaths((git?.files ?? []).map((file) => file.path), query)
    .filter((path) => !filter || path === filter);
  const visibleDiffPaths = new Set(matchingChangedPaths(files.map((file) => file.path), query)
    .filter((path) => !filter || path === filter));
  const visibleFiles = files.filter((file) => visibleDiffPaths.has(file.path));
  const reviewIndex = reviewPath ? visibleFiles.findIndex((file) => file.path === reviewPath) : -1;
  const jump = (direction: number) => {
    const path = nextDiffPath(visibleFiles.map((file) => file.path), reviewIndex >= 0 ? reviewPath : null, direction as -1 | 1);
    if (!path) return;
    setReviewPath(path);
    requestAnimationFrame(() => {
      const target = document.getElementById(`diff-${encodeURIComponent(path)}`);
      const panel = target?.closest('.panel-scroll');
      if (!target || !panel) return;
      const toolbar = panel.querySelector<HTMLElement>('.changes__review-tools');
      const visibleTop = toolbar?.getBoundingClientRect().bottom ?? panel.getBoundingClientRect().top;
      panel.scrollTo({ top: panel.scrollTop + target.getBoundingClientRect().top - visibleTop - 8, behavior: 'smooth' });
    });
  };

  return (
    <div className="panel-col changes-panel">
      <div className="panel-tools">
        <ScopeSwitch />
        <IconButton label="Refresh changes" onClick={() => void load()}><RefreshCw size={13} className={loading ? 'spin' : ''} /></IconButton>
      </div>
      <div className="panel-scroll">
        {error ? <div className="pane-pad"><InlineError onRetry={() => void load()}>{error}</InlineError></div> : null}
        {!git && !error ? <div className="pane-pad"><Spinner label="Loading changes" /></div> : null}
        {git && !git.isRepo ? (
          <EmptyState title="Not a Git repository" icon={<GitBranch size={20} />}>Changes are read from Git. This folder is not a repository, so there is nothing to diff.</EmptyState>
        ) : null}
        {git?.isRepo ? (
          <>
            <div className="changes__summary">
              <span className="chip chip--mono"><GitBranch size={12} aria-hidden="true" />{git.branch || 'detached'}</span>
              <span className="muted small">{git.files.length === 0 ? 'Clean working tree' : `${git.files.length} changed file${git.files.length === 1 ? '' : 's'}`}</span>
              <span className="changes__summary-spacer" />
              {filter ? <button type="button" className="link-btn small" onClick={() => setFilter(null)}>Clear file</button> : null}
            </div>
            {git.files.length ? <div className="changes__review-tools">
              <label className="changes__search"><Search size={13} aria-hidden="true" /><input aria-label="Filter changed files" placeholder="Filter files…" value={query} onChange={(event) => { setQuery(event.target.value); setFilter(null); setReviewPath(null); }} /><span>{visibleFiles.length}/{files.length} diffs · {visibleChangedPaths.length}/{git.files.length} files</span></label>
              <div className="changes__review-actions">
                <button type="button" className="link-btn small" onClick={() => setAllOpen((value) => !value)}><ChevronDown size={13} className={allOpen ? '' : 'is-collapsed'} />{allOpen ? 'Collapse all' : 'Expand all'}</button>
                <span className="changes__position" aria-live="polite">{reviewIndex >= 0 ? reviewIndex + 1 : '—'}/{visibleFiles.length}</span>
                <button type="button" className="link-btn small" onClick={() => jump(-1)} disabled={visibleFiles.length < 2} aria-label="Previous diff file"><ChevronLeft size={13} />Prev</button>
                <button type="button" className="link-btn small" onClick={() => jump(1)} disabled={visibleFiles.length < 2} aria-label="Next diff file">Next<ChevronRight size={13} /></button>
              </div>
            </div> : null}
            {git.files.length === 0 ? (
              <EmptyState title="No changes yet">Edits from the session or the editor will appear here. Use the Git controls below the composer to commit or push changes.</EmptyState>
            ) : (
              <>
              {query && visibleChangedPaths.length === 0 ? <p className="muted small pane-pad">No changed files match “{query}”.</p> : null}
              {!query && visibleFiles.length === 0 ? <p className="muted small pane-pad">Changed files have no textual diff available.</p> : null}
              <ul className="flist">
                {git.files.map((f) => (
                  <li key={f.path} hidden={!matchingChangedPaths([f.path], query).length}>
                    <button type="button" className={cx('flist__row', filter === f.path && 'is-active', reviewPath === f.path && 'is-review-target')} onClick={() => { setFilter(filter === f.path ? null : f.path); setReviewPath(f.path); }} title={f.path}>
                      <Badge tone={statusTone(f.status)}>{f.status.trim() || '·'}</Badge>
                      <span>{f.path}</span>
                      {!files.some((d) => d.path === f.path) ? <em title="No textual diff available (for example an untracked file)">no diff</em> : null}
                    </button>
                  </li>
                ))}
              </ul>
              </>
            )}
            {ids.projectId ? visibleFiles.map((f) => <DiffBlock key={`${f.path}-${allOpen}`} file={f} projectId={ids.projectId!} sessionId={ids.sessionId} defaultOpen={allOpen} reviewTarget={reviewPath === f.path} />) : null}
          </>
        ) : null}
      </div>
    </div>
  );
}
