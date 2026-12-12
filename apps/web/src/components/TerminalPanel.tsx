import { useCallback, useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { ChevronDown, ChevronUp, Eraser, RotateCw, Search, Square, X, ArrowDown, ArrowLeft, ArrowRight, ArrowUp, CornerDownLeft } from 'lucide-react';
import { useMingle } from '../store/store';
import { terminalBus } from '../store/terminalBus';
import { Button, IconButton } from './ui';
import { ScopeSwitch } from './context/scope';
import { findTerminalMatches, MAX_TERMINAL_MATCHES, type TerminalMatch } from '../lib/terminalSearch';
import '../styles/terminal-search.css';

// The terminal sets its font size in JS, so it scales with the same setting as the CSS text sizes (14 is the 1x base).
const scaledTerminalFont = (setting: number | undefined): number => Math.round(12.5 * ((setting ?? 14) / 14));

const css = (name: string): string => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

export default function TerminalPanel({ active }: { active: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const term = useRef<Terminal | null>(null);
  const activeRef = useRef(active);
  const alive = useRef(true);
  const setupFrame = useRef<number | null>(null);
  const disposeTerminal = useRef<(() => void) | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const searchQueryRef = useRef('');
  const refreshSearchRef = useRef<() => void>(() => {});
  const scheduleSearchRef = useRef<() => void>(() => {});
  const searchOpenRef = useRef(false);
  const searchTimer = useRef<number | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [matches, setMatches] = useState<TerminalMatch[]>([]);
  const [matchIndex, setMatchIndex] = useState(0);
  activeRef.current = active;
  const status = useMingle((s) => s.terminal.status);
  const exitCode = useMingle((s) => s.terminal.exitCode);
  const label = useMingle((s) => s.terminal.label);
  const note = useMingle((s) => s.terminal.note);
  const connection = useMingle((s) => s.connection);
  const theme = useMingle((s) => s.boot?.settings.theme);
  const fontSize = useMingle((s) => s.boot?.settings.fontSize ?? 14);
  const hasProject = useMingle((s) => Boolean(s.activeProjectId));

  const refreshSearch = useCallback(() => {
    const t = term.current;
    const query = searchQueryRef.current;
    if (!searchOpenRef.current || !t) return;
    if (!query) { setMatches([]); setMatchIndex(0); t.clearSelection(); return; }
    const buffer = t.buffer.active;
    const lines = Array.from({ length: buffer.length }, (_, row) => {
      const line = buffer.getLine(row);
      let text = '';
      const columns: number[] = [];
      const cellWidths: number[] = [];
      for (let column = 0; column < t.cols; column += 1) {
        const cell = line?.getCell(column);
        if (!cell) continue;
        const chars = cell.getChars();
        const width = cell.getWidth();
        if (width === 0) continue;
        const value = chars || ' ';
        text += value;
        for (let index = 0; index < value.length; index += 1) { columns.push(column); cellWidths.push(width); }
      }
      const continuesOnNextVisualRow = buffer.getLine(row + 1)?.isWrapped ?? false;
      while (!continuesOnNextVisualRow && text.endsWith(' ')) { text = text.slice(0, -1); columns.pop(); cellWidths.pop(); }
      return { text, columns, cellWidths, isWrapped: line?.isWrapped ?? false };
    });
    setMatches(findTerminalMatches(lines, query, t.cols));
  }, []);
  refreshSearchRef.current = refreshSearch;

  const scheduleSearchRefresh = useCallback(() => {
    if (!searchOpenRef.current || !searchQueryRef.current) return;
    if (searchTimer.current !== null) window.clearTimeout(searchTimer.current);
    searchTimer.current = window.setTimeout(() => { searchTimer.current = null; refreshSearchRef.current(); }, 100);
  }, []);
  scheduleSearchRef.current = scheduleSearchRefresh;

  useEffect(() => {
    searchQueryRef.current = searchQuery;
    refreshSearch();
    setMatchIndex(0);
  }, [searchQuery, refreshSearch]);

  useEffect(() => {
    searchOpenRef.current = searchOpen;
    if (searchOpen) refreshSearch();
    else { setMatches([]); setMatchIndex(0); term.current?.clearSelection(); }
  }, [searchOpen, refreshSearch]);
  useEffect(() => () => { if (searchTimer.current !== null) window.clearTimeout(searchTimer.current); }, []);

  useEffect(() => {
    const current = matches[matchIndex];
    const t = term.current;
    if (!searchOpen || !current || !t) { if (searchOpen && !matches.length) t?.clearSelection(); return; }
    t.scrollToLine(current.row);
    t.select(current.column, current.row, current.length);
  }, [matches, matchIndex, searchOpen]);
  useEffect(() => {
    if (matchIndex !== 0 && (!matches.length || matchIndex >= matches.length)) setMatchIndex(0);
  }, [matches, matchIndex]);

  useEffect(() => {
    if (searchOpen) requestAnimationFrame(() => searchInput.current?.focus());
  }, [searchOpen]);

  const closeSearch = () => {
    setSearchOpen(false);
    setSearchQuery('');
    term.current?.focus();
  };
  const moveMatch = (direction: number) => setMatchIndex((current) => matches.length ? (current + direction + matches.length) % matches.length : 0);
  const sendKey = (data: string) => { term.current?.input(data); term.current?.focus(); };

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (setupFrame.current !== null) window.cancelAnimationFrame(setupFrame.current);
      setupFrame.current = null;
      disposeTerminal.current?.();
      disposeTerminal.current = null;
    };
  }, []);

  useEffect(() => {
    if (!active || term.current || setupFrame.current !== null) return;
    const el = host.current;
    if (!el) return;
    let cancelled = false;
    let cleanup: (() => void) | null = null;

    // Opening on the next frame avoids xterm touching a renderer that StrictMode tears down immediately.
    const frame = window.requestAnimationFrame(() => {
      setupFrame.current = null;
      if (cancelled || !alive.current || !activeRef.current) return;
      const t = new Terminal({
        fontFamily: 'JetBrains Mono, ui-monospace, SF Mono, Menlo, Consolas, monospace', fontSize: scaledTerminalFont(useMingle.getState().boot?.settings.fontSize), lineHeight: 1.25, cursorBlink: true,
        scrollback: 5000, theme: { background: css('--bg-inset'), foreground: css('--fg-0'), cursor: css('--accent'), selectionBackground: css('--accent-soft') },
      });
      const fit = new FitAddon();
      t.loadAddon(fit);
      t.open(el);
      t.attachCustomKeyEventHandler((event) => {
        if (event.type === 'keydown' && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
          event.preventDefault();
          setSearchOpen(true);
          return false;
        }
        return true;
      });
      fitRef.current = fit;
      term.current = t;
      const safeFit = () => { if (alive.current && activeRef.current && term.current === t) { try { fit.fit(); } catch { /* host not measurable yet */ } } };
      safeFit();

      const snapshot = terminalBus.snapshot();
      if (snapshot) t.write(snapshot, () => refreshSearchRef.current());
      const off = terminalBus.subscribe((d) => {
        if (d === null) t.reset();
        else t.write(d, () => scheduleSearchRef.current());
        if (d === null) requestAnimationFrame(() => scheduleSearchRef.current());
      });
      const dataSub = t.onData((d) => useMingle.getState().sendTerminalInput(d));
      const resizeSub = t.onResize(({ cols, rows }) => { useMingle.getState().resizeTerminal(cols, rows); scheduleSearchRef.current(); });
      const ro = new ResizeObserver(() => safeFit());
      ro.observe(el);

      const s = useMingle.getState();
      if (s.terminal.status === 'idle' && s.connection === 'online' && s.activeProjectId) s.startTerminal(t.cols, t.rows);

      cleanup = () => {
        ro.disconnect(); off(); dataSub.dispose(); resizeSub.dispose(); t.dispose();
        term.current = null; fitRef.current = null;
      };
      disposeTerminal.current = cleanup;
    });
    setupFrame.current = frame;

    return () => {
      if (setupFrame.current !== frame) return;
      cancelled = true;
      window.cancelAnimationFrame(frame);
      setupFrame.current = null;
    };
  }, [active]);

  useEffect(() => {
    const t = term.current;
    if (!t) return;
    t.options.fontSize = scaledTerminalFont(fontSize);
    try { fitRef.current?.fit(); } catch { /* host not measurable yet */ }
  }, [fontSize]);

  useEffect(() => {
    if (term.current) term.current.options.theme = { background: css('--bg-inset'), foreground: css('--fg-0'), cursor: css('--accent'), selectionBackground: css('--accent-soft') };
  }, [theme]);

  const restart = () => {
    const s = useMingle.getState();
    s.stopTerminal();
    const t = term.current;
    if (t) { fitRef.current?.fit(); s.startTerminal(t.cols, t.rows); t.focus(); }
  };

  const dead = status === 'exited' || status === 'lost' || status === 'idle';
  const why = note ? note : status === 'exited' ? `Process exited with code ${exitCode ?? '?'}` : status === 'lost' ? (connection === 'online' ? 'Terminal could not start' : 'Connection lost — the shell was closed by the server') : 'Terminal is stopped';

  return (
    <section className="term" aria-label="Terminal">
      <header className="term__bar">
        <strong>Terminal</strong>
        <span className="term__label" title={label}>{label || 'not started'}</span>
        <span className="spacer" />
        <IconButton label="Search terminal output" title="Find in terminal · Ctrl/⌘ F" onClick={() => searchOpen ? closeSearch() : setSearchOpen(true)}><Search size={14} /></IconButton>
        <ScopeSwitch compact />
        <IconButton label="Clear terminal output" title="Clear local output without stopping the shell" onClick={() => { terminalBus.clear(); term.current?.focus(); }}><Eraser size={14} /></IconButton>
        <IconButton label="Restart terminal in current scope" onClick={restart} disabled={connection !== 'online' || !hasProject} why={connection !== 'online' ? 'Disconnected' : 'No project'}><RotateCw size={14} /></IconButton>
        <IconButton label="Stop terminal" onClick={() => useMingle.getState().stopTerminal()} disabled={dead} why="Not running"><Square size={13} /></IconButton>
        <IconButton label="Hide terminal" onClick={() => useMingle.getState().toggleTerminal(false)}><X size={15} /></IconButton>
      </header>
      <div className="term-mobile-keys" role="toolbar" aria-label="Terminal keyboard shortcuts">
        <button type="button" onClick={() => sendKey('\u001b')} aria-label="Send Escape">Esc</button>
        <button type="button" onClick={() => sendKey('\t')} aria-label="Send Tab">Tab</button>
        <button type="button" onClick={() => sendKey('\u0003')} aria-label="Send Ctrl+C">Ctrl+C</button>
        <button type="button" onClick={() => sendKey('\u001b[A')} aria-label="Send Up arrow"><ArrowUp size={16} /></button>
        <button type="button" onClick={() => sendKey('\u001b[B')} aria-label="Send Down arrow"><ArrowDown size={16} /></button>
        <button type="button" onClick={() => sendKey('\u001b[D')} aria-label="Send Left arrow"><ArrowLeft size={16} /></button>
        <button type="button" onClick={() => sendKey('\u001b[C')} aria-label="Send Right arrow"><ArrowRight size={16} /></button>
        <button type="button" onClick={() => sendKey('\r')} aria-label="Send Enter"><CornerDownLeft size={16} /></button>
      </div>
      {searchOpen ? <div className="term-search" role="search" aria-label="Find in terminal output">
        <Search size={14} aria-hidden="true" />
        <input ref={searchInput} aria-label="Search terminal output" placeholder="Find in terminal…" value={searchQuery} onChange={(event) => setSearchQuery(event.target.value)} onKeyDown={(event) => {
          if (event.key === 'Enter') { event.preventDefault(); moveMatch(event.shiftKey ? -1 : 1); }
          else if (event.key === 'Escape') { event.preventDefault(); closeSearch(); }
        }} />
        <span className="term-search__count" aria-live="polite">{searchQuery ? (matches.length ? `${Math.min(matchIndex + 1, matches.length)} of ${matches.length}${matches.length === MAX_TERMINAL_MATCHES ? '+' : ''}` : 'No matches') : 'Type to search'}</span>
        {searchQuery ? <IconButton label="Clear search" onClick={() => { setSearchQuery(''); searchInput.current?.focus(); }}><Eraser size={14} /></IconButton> : null}
        <IconButton label="Previous match" disabled={!matches.length} onClick={() => moveMatch(-1)}><ChevronUp size={14} /></IconButton>
        <IconButton label="Next match" disabled={!matches.length} onClick={() => moveMatch(1)}><ChevronDown size={14} /></IconButton>
        <IconButton label="Close search" onClick={closeSearch}><X size={14} /></IconButton>
      </div> : null}
      <div className="term__body">
        <div ref={host} className="term__host" />
        {dead ? (
          <div className="term__overlay" role="status">
            <p>{why}</p>
            <Button size="sm" variant="primary" onClick={restart} disabled={connection !== 'online' || !hasProject} why={connection !== 'online' ? 'Waiting for the server connection' : 'No project'}>Start new terminal</Button>
          </div>
        ) : null}
      </div>
    </section>
  );
}
