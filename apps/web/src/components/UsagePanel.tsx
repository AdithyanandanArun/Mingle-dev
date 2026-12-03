import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import type { Session } from '@mingle/contracts';
import { useRetainedPresence } from '../lib/motion';
import { UsageOverview } from './UsageOverview';

function tokenCount(value: number): string {
  return Number.isFinite(value) ? Math.max(0, value).toLocaleString() : 'Not reported';
}

function cost(value: number | null): string {
  return value === null || !Number.isFinite(value) ? 'Not reported' : new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: 6 }).format(value);
}

function SessionFacts({ session }: { session: Session }) {
  return <section className="usage-section usage-section--session">
    <header><div><h2>This session</h2><p>Cumulative conversation totals for this Mingle session; these are not current context occupancy.</p></div></header>
    <dl className="usage__facts usage__facts--session">
      <div><dt>Input tokens</dt><dd>{tokenCount(session.inputTokens)}</dd></div>
      <div><dt>Output tokens</dt><dd>{tokenCount(session.outputTokens)}</dd></div>
      <div><dt>Cost</dt><dd>{cost(session.costUsd)}</dd></div>
    </dl>
  </section>;
}

function Dialog({ session, onClose, open, closing }: { session: Session; onClose: () => void; open: boolean; closing: boolean }) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeRef.current?.focus();
    const keyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); onCloseRef.current(); return; }
      if (event.key !== 'Tab' || !dialogRef.current) return;
      const focusable = Array.from(dialogRef.current.querySelectorAll<HTMLElement>('button:not([disabled]), summary, [href], [tabindex]:not([tabindex="-1"])'));
      if (!focusable.length) return;
      const first = focusable[0]!;
      const last = focusable.at(-1)!;
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', keyDown);
    return () => {
      document.removeEventListener('keydown', keyDown);
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, [open]);

  return createPortal(
    <div className={`usage-backdrop${closing ? ' is-closing' : ''}`} role="presentation" aria-hidden={closing || undefined} inert={closing} onMouseDown={(event) => { if (!closing && event.target === event.currentTarget) onCloseRef.current(); }}>
      <section ref={dialogRef} className="usage-dialog" role="dialog" aria-modal="true" aria-labelledby="usage-title">
        <header className="usage-dialog__head">
          <div><h1 id="usage-title">Usage</h1><p>{session.name}</p></div>
          <button ref={closeRef} type="button" className="usage-close" aria-label="Close usage" onClick={onClose}><X size={16} /></button>
        </header>
        <div className="usage-dialog__body">
          <SessionFacts session={session} />
          <UsageOverview active={open} selected={session.provider} />
        </div>
      </section>
    </div>,
    document.body,
  );
}

export function UsagePanel({ session, onClose }: { session: Session | null; onClose: () => void }) {
  const identity = session ? `${session.id}:${session.provider}:${session.model}` : null;
  const { present, closing, key } = useRetainedPresence(identity);
  const retainedSession = useRef(session);
  if (session) retainedSession.current = session;
  const displayedSession = session ?? retainedSession.current;
  return present && displayedSession ? <Dialog key={key} session={displayedSession} open={Boolean(session)} closing={closing} onClose={onClose} /> : null;
}
