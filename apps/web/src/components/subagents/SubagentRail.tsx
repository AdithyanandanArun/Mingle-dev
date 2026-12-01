import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { DelegatedSubagent, Provider } from '@mingle/contracts';
import { ChevronDown, ChevronUp, LoaderCircle, Users, X } from 'lucide-react';
import { PROVIDER_NAMES } from '../../lib/providers';
import { subagentStatusLabel, type SubagentRun } from '../../lib/subagents';
import { cx } from '../../lib/format';
import { AgentIdentity } from '../group/AgentIdentity';
import './SubagentStyles.css';

/** Reading column (824px) plus a 340px gutter on each side: the panel docks there without touching the text. */
const DOCKED_MIN_WIDTH = 824 + 2 * 340;
/** Below this width the collapsed pill moves into a slim in-flow row above the transcript instead of floating. */
const IN_FLOW_BELOW_WIDTH = 1180;
export type SubagentHistorySection = 'finished' | 'unsuccessful';

export function SubagentRail({
  subagents, delegated = [], provider, onOpen, onOpenDelegated, onCancel, userChoice = null, onUserChoice,
  openHistory, onHistoryToggle,
}: {
  subagents: readonly SubagentRun[];
  delegated?: readonly DelegatedSubagent[];
  provider: Provider;
  onOpen: (subagentId: string) => void;
  onOpenDelegated?: (subagent: DelegatedSubagent) => void;
  onCancel?: (subagent: DelegatedSubagent) => void;
  /** Expanded state from the session pane: true after a new summon or the person expanding it, false or null otherwise (collapsed). */
  userChoice?: boolean | null;
  onUserChoice?: (expanded: boolean) => void;
  openHistory?: ReadonlySet<SubagentHistorySection>;
  onHistoryToggle: (section: SubagentHistorySection, open: boolean) => void;
}) {
  const panel = useRef<HTMLElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const [width, setWidth] = useState(0);
  const total = subagents.length + delegated.length;

  // The transcript area is the parent: its width decides between the docked gutter, a floating overlay and an in-flow row.
  useLayoutEffect(() => {
    const container = panel.current?.parentElement;
    if (!container) return;
    const update = () => setWidth(container.clientWidth);
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(update);
    observer.observe(container);
    return () => observer.disconnect();
  }, [total > 0]);

  const liveNative = subagents.filter((item) => item.status === 'running');
  const liveDelegated = delegated.filter((item) => item.status === 'running');
  const liveTotal = liveNative.length + liveDelegated.length;
  const docked = width >= DOCKED_MIN_WIDTH;
  const inFlow = width > 0 && width < IN_FLOW_BELOW_WIDTH;
  // Collapsed unless the parent says otherwise: the parent expands it when a subagent is newly summoned, or on the person's own choice.
  const expanded = total > 0 && userChoice === true;
  const setExpanded = (next: boolean) => onUserChoice?.(next);

  useEffect(() => {
    // Overlays close on an outside press or focus; the docked panel sits beside the text and stays open.
    if (!expanded || docked) return;
    const dismiss = (event: PointerEvent | FocusEvent) => {
      if (event.target instanceof Node && !panel.current?.contains(event.target)) onUserChoice?.(false);
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('focusin', dismiss);
    };
  }, [expanded, docked, onUserChoice]);

  if (total === 0) return null;
  const history = [
    { id: 'finished' as const, label: 'Finished', native: subagents.filter((item) => item.status === 'completed'), delegated: delegated.filter((item) => item.status === 'completed') },
    { id: 'unsuccessful' as const, label: 'Cancelled / failed', native: subagents.filter((item) => item.status === 'failed' || item.status === 'interrupted'), delegated: delegated.filter((item) => item.status === 'failed' || item.status === 'cancelled') },
  ];
  const announcement = `${liveTotal} live subagents. ${history.map((section) => `${section.native.length + section.delegated.length} ${section.label.toLowerCase()}`).join('. ')}.`;
  const renderRows = (nativeItems: readonly SubagentRun[], delegatedItems: readonly DelegatedSubagent[]) => <>
        {delegatedItems.map((item) => {
          const status = item.status === 'running' ? 'Running' : item.status === 'completed' ? 'Done' : item.status === 'failed' ? 'Failed' : 'Cancelled';
          const elapsed = Math.max(0, Math.floor(((item.endedAt ? Date.parse(item.endedAt) : Date.now()) - Date.parse(item.startedAt)) / 1000));
          return <li key={`delegated:${item.id}`} className={`agent-presence__row is-${item.status}`}>
            <div className="agent-presence__open" role="group" aria-label={`@${item.name}, ${PROVIDER_NAMES[item.provider]} ${item.model}, ${status}`}>
              <button type="button" className="agent-presence__identity" onClick={() => onOpenDelegated?.(item)} aria-label={`Open @${item.name} subagent session`}>
                <AgentIdentity handle={item.name} identityKey={item.childSessionId} provider={item.provider} />
              </button>
              <span className="agent-presence__state">{item.status === 'running' ? <LoaderCircle size={12} className="single-subagents__spinner" aria-hidden="true" /> : null}<span>{status}</span></span>
              <small className="agent-presence__model" title={`${PROVIDER_NAMES[item.provider]} · ${item.model}`}>{PROVIDER_NAMES[item.provider]} · {item.model} · {elapsed}s</small>
              {item.resultPreview ? <small className="single-subagents__preview">{item.resultPreview}</small> : null}
              {item.status === 'running' && onCancel ? <button type="button" className="single-subagents__cancel" onClick={() => onCancel(item)} aria-label={`Cancel @${item.name}`}><X size={12} /> Cancel</button> : null}
            </div>
          </li>;
        })}
        {nativeItems.map((subagent) => {
          const status = subagentStatusLabel(subagent.status);
          return <li key={subagent.id} className={`agent-presence__row is-${subagent.status}`}>
            <button type="button" className="agent-presence__open" aria-label={`Open @${subagent.handle} subagent chat, ${status}`} onClick={() => { setExpanded(false); trigger.current?.focus(); onOpen(subagent.id); }}>
              <div className="agent-presence__identity" title={subagent.label}>
                <AgentIdentity handle={subagent.handle} identityKey={subagent.id} provider={provider} />
              </div>
              <span className="agent-presence__state">
                {subagent.status === 'running' ? <LoaderCircle size={12} className="single-subagents__spinner" aria-hidden="true" /> : null}
                <span className={subagent.status === 'running' ? 'activity-shimmer' : undefined}>{status}</span>
              </span>
              <small className="agent-presence__model" title={`${PROVIDER_NAMES[provider]} · ${subagent.model}`}>
                {PROVIDER_NAMES[provider]} · {subagent.model}
              </small>
              <small className="single-subagents__elapsed">{Math.max(0, Math.floor(((subagent.endedAt ? Date.parse(subagent.endedAt) : Date.now()) - Date.parse(subagent.startedAt)) / 1000))}s</small>
              {subagent.finalResult ? <small className="single-subagents__preview">{subagent.finalResult}</small> : null}
            </button>
          </li>;
        })}
  </>;

  return (
    <section ref={panel} className={cx('single-subagents', docked ? 'is-docked' : inFlow ? 'is-inline' : 'is-floating', expanded && 'is-expanded', liveTotal > 0 && 'is-live')} aria-label="Subagents"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !expanded) return;
        event.preventDefault();
        event.stopPropagation();
        setExpanded(false);
        trigger.current?.focus();
      }}>
      <span className="sr-only" role="status">{announcement}</span>
      <button ref={trigger} type="button" className="single-subagents__toggle" aria-label={expanded ? 'Collapse subagents' : 'Expand subagents'} aria-expanded={expanded} aria-controls={listId} onClick={() => setExpanded(!expanded)}>
        <Users size={14} aria-hidden="true" />
        <span className="single-subagents__title">Subagents</span>
        {liveTotal ? <span className="single-subagents__live">{liveTotal} live</span> : expanded ? null : <span className="single-subagents__count">{total}</span>}
        {expanded ? <ChevronUp size={13} aria-hidden="true" className="single-subagents__chevron" /> : <ChevronDown size={13} aria-hidden="true" className="single-subagents__chevron" />}
      </button>
      <div className="single-subagents__panel" id={listId} hidden={!expanded}>
        {liveTotal ? <ul className="single-subagents__rows" aria-label="Live subagents">{renderRows(liveNative, liveDelegated)}</ul> : null}
        {history.map((section) => {
          const count = section.native.length + section.delegated.length;
          const open = openHistory?.has(section.id) ?? false;
          return count ? <details key={section.id} className="single-subagents__history" open={open}>
            <summary onClick={(event) => { event.preventDefault(); onHistoryToggle(section.id, !open); }}>{section.label}{' '}<span>{count}</span></summary>
            <ul className="single-subagents__rows" aria-label={`${section.label} subagents`}>{renderRows(section.native, section.delegated)}</ul>
          </details> : null;
        })}
      </div>
    </section>
  );
}
