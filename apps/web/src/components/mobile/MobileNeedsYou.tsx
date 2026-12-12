import { useEffect, useRef, useState } from 'react';
import { CircleHelp, X } from 'lucide-react';
import type { Approval, Provider, UserQuestion } from '@mingle/contracts';
import type { Speaker } from '../../lib/groupTimeline';
import { ApprovalCard, UserQuestionCard } from '../ConversationParts';
import './MobileNeedsYou.css';

/** A single mobile surface for the real, actionable approval and question cards. */
export function MobileNeedsYou({ approvals, questions, speakers, providers }: {
  approvals: readonly Approval[];
  questions: readonly UserQuestion[];
  speakers?: ReadonlyMap<string, Speaker>;
  providers?: ReadonlyMap<string, Provider>;
}) {
  const [open, setOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const count = approvals.length + questions.length;
  useEffect(() => { if (!count) setOpen(false); }, [count]);
  useEffect(() => {
    const media = window.matchMedia('(max-width: 640px)');
    const closeIfDesktop = () => { if (!media.matches) setOpen(false); };
    media.addEventListener('change', closeIfDesktop);
    return () => media.removeEventListener('change', closeIfDesktop);
  }, []);
  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    if (open && !node.open) node.showModal();
    else if (!open && node.open) node.close();
  }, [open]);
  if (!count) return null;
  return <>
    <button type="button" className="mobile-needs-you" onClick={() => setOpen(true)} aria-haspopup="dialog">
      <span>Needs you</span><strong>{count} item{count === 1 ? '' : 's'}</strong><span>Review</span>
      <span className="sr-only">{approvals.length} approvals and {questions.length} questions</span>
    </button>
    <dialog ref={dialog} className="mobile-needs-sheet" aria-labelledby="mobile-needs-title"
      onCancel={(event) => { event.preventDefault(); setOpen(false); }}
      onClick={(event) => { if (event.target === event.currentTarget) setOpen(false); }}
      onClose={() => setOpen(false)}>
      {open ? <>
      <header className="mobile-needs-sheet__header">
        <div><h2 id="mobile-needs-title">Needs you</h2><p>{count} pending item{count === 1 ? '' : 's'}</p></div>
        <button type="button" className="mobile-needs-sheet__close" aria-label="Close Needs you" onClick={() => setOpen(false)}><X size={19} /></button>
      </header>
      <div className="mobile-needs-sheet__body">
        {approvals.map((approval) => <section className="mobile-needs-sheet__item" key={`approval:${approval.id}`}>
          <div className="mobile-needs-sheet__source"><span>{speakers?.get(approval.sessionId)?.handle
            ? `@${speakers.get(approval.sessionId)!.handle}` : providers?.get(approval.sessionId) ?? 'Session'}</span><span>·</span><span>{approval.tool}</span></div>
          <ApprovalCard approval={approval} speaker={speakers?.get(approval.sessionId)} provider={providers?.get(approval.sessionId)} />
        </section>)}
        {questions.map((question) => <section className="mobile-needs-sheet__question" key={`question:${question.id}`}>
          <div className="mobile-needs-sheet__source">
            <CircleHelp size={14} aria-hidden="true" /><span>{speakers?.get(question.sessionId)?.handle
              ? `@${speakers.get(question.sessionId)!.handle}` : providers?.get(question.sessionId) ?? question.provider}</span>
          </div>
          <UserQuestionCard question={question} speaker={speakers?.get(question.sessionId)} />
        </section>)}
      </div>
      </> : null}
    </dialog>
  </>;
}
