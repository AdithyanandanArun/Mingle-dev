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

const LINE_CAP = 1500;

const statusTone = (s: string): 'ok' | 'warn' | 'err' | 'info' | 'neutral' => {
  const c = s.trim()[0] ?? '';
  return c === 'A' || c === '?' ? 'ok' : c === 'D' ? 'err' : c === 'M' ? 'warn' : c === 'R' ? 'info' : 'neutral';
};

const DiffBlock = memo(function DiffBlock({ file, projectId, sessionId, defaultOpen }: { file: DiffFile; projectId: string; sessionId: string | null; defaultOpen: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const { present: bodyPresent, closing: bodyClosing } = usePresence(open);
  const [all, setAll] = useState(false);
  const shown = all ? file.lines : file.lines.slice(0, LINE_CAP);
  return (
    <section className="diff" id={`diff-${encodeURIComponent(file.path)}`}>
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

  useEffect(() => { requestId.current++; setGit(null); setError(null); setLoading(false); setFilter(null); setQuery(''); }, [ids.projectId, ids.sessionId]);
  useEffect(() => { if (active) void load(); }, [active, load, rev]);

  const files = useMemo(() => parseDiff(git?.diff ?? ''), [git?.diff]);
  const visibleFiles = files.filter((f) => f.path.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const visible = filter ? visibleFiles.filter((f) => f.path === filter) : visibleFiles;
  const jump = (direction: number) => {
    if (!visible.length) return;
    const panel = document.querySelector('.changes__review-tools')?.closest('.panel-scroll');
    const top = panel?.getBoundingClientRect().top ?? 0;
    const current = visible.reduce((best, file, index) => {
      const element = document.getElementById(`diff-${encodeURIComponent(file.path)}`);
      const distance = element ? Math.abs(element.getBoundingClientRect().top - top) : Number.POSITIVE_INFINITY;
      return distance < best.distance ? { index, distance } : best;
    }, { index: 0, distance: Number.POSITIVE_INFINITY }).index;
    const next = (current + direction + visible.length) % visible.length;
    const target = document.getElementById(`diff-${encodeURIComponent(visible[next]!.path)}`);
    if (target && panel) panel.scrollTo({ top: panel.scrollTop + target.getBoundingClientRect().top - top - 8, behavior: 'smooth' });
  };

  return (
    <div className="panel-col">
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
              <label className="changes__search"><Search size={13} aria-hidden="true" /><input aria-label="Filter changed files" placeholder="Filter files…" value={query} onChange={(event) => { setQuery(event.target.value); setFilter(null); }} /><span>{visible.length}/{files.length}</span></label>
              <div className="changes__review-actions">
                <button type="button" className="link-btn small" onClick={() => setAllOpen((value) => !value)}><ChevronDown size={13} className={allOpen ? '' : 'is-collapsed'} />{allOpen ? 'Collapse all' : 'Expand all'}</button>
                <button type="button" className="link-btn small" onClick={() => jump(-1)} disabled={!visible.length} aria-label="Previous diff file"><ChevronLeft size={13} />Prev</button>
                <button type="button" className="link-btn small" onClick={() => jump(1)} disabled={!visible.length} aria-label="Next diff file">Next<ChevronRight size={13} /></button>
              </div>
            </div> : null}
            {git.files.length === 0 ? (
              <EmptyState title="No changes yet">Edits from the session or the editor will appear here. Use the Git controls below the composer to commit or push changes.</EmptyState>
            ) : (
              <>
              {query && visibleFiles.length === 0 ? <p className="muted small pane-pad">No changed files match “{query}”.</p> : null}
              <ul className="flist">
                {git.files.map((f) => (
                  <li key={f.path} hidden={!f.path.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())}>
                    <button type="button" className={cx('flist__row', filter === f.path && 'is-active')} onClick={() => { setFilter(filter === f.path ? null : f.path); }} title={f.path}>
                      <Badge tone={statusTone(f.status)}>{f.status.trim() || '·'}</Badge>
                      <span>{f.path}</span>
                      {!files.some((d) => d.path === f.path) ? <em title="No textual diff available (for example an untracked file)">no diff</em> : null}
                    </button>
                  </li>
                ))}
              </ul>
              </>
            )}
            {ids.projectId ? visible.map((f) => <DiffBlock key={`${f.path}-${allOpen}`} file={f} projectId={ids.projectId!} sessionId={ids.sessionId} defaultOpen={allOpen} />) : null}
          </>
        ) : null}
      </div>
    </div>
  );
}
