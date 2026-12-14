import { Ban, Brain, Check, ChevronDown, Circle, CircleDot, Clock3, Database, File, FilePenLine, FileText, Globe, ListTodo, MessageCircle, MessageCircleQuestion, Search, ShieldCheck, SquareTerminal, Users, Workflow, Wrench, type LucideIcon } from 'lucide-react';
import { useId, useState } from 'react';
import { MingleGlyph } from '../ui';
import type { ActivityKind, StatusBarState, StatusBarStepStatus } from './deriveStatusBarState';
import './status-bar.css';

const STATUS_LABEL: Record<StatusBarStepStatus, string> = { pending: 'Pending', in_progress: 'In progress', done: 'Done', blocked: 'Blocked' };
const ACTIVITY_ICONS: Record<Exclude<ActivityKind, 'mingle-browser'>, LucideIcon> = {
  thinking: Brain, response: MessageCircle, command: SquareTerminal, browser: Globe, search: Search,
  read: FileText, edit: FilePenLine, file: File, subagent: Workflow, team: Users, memory: Database,
  tool: Wrench, question: MessageCircleQuestion, approval: ShieldCheck, plan: ListTodo, progress: CircleDot, waiting: Clock3,
};

export function ActivityGlyph({ activity, running }: { activity: ActivityKind; running: boolean }) {
  const Icon = activity === 'mingle-browser' ? MingleGlyph : ACTIVITY_ICONS[activity];
  const animate = running && !['question', 'approval', 'waiting'].includes(activity);
  return <span className="status-bar__glyph" data-activity={activity} data-running={animate} aria-hidden="true"><Icon size={16} /></span>;
}

/** The transcript shows the current action as a single line. */
export function LiveRunStatus({ state }: { state: StatusBarState | null }) {
  if (!state?.live) return null;
  const { activity } = state.live;
  const animate = !['question', 'approval', 'waiting'].includes(activity);
  const primary = state.live.primary.replace(/…$/, '');
  return <span className="chat-live-status status-bar__message" aria-atomic="true">
    <ActivityGlyph activity={activity} running={animate} />
    <span className="status-bar__primary" data-activity={activity} data-running={animate} title={primary}>{primary}</span>
  </span>;
}

function StepIcon({ status }: { status: StatusBarStepStatus }) {
  if (status === 'done') return <Check size={13} aria-hidden="true" />;
  if (status === 'in_progress') return <CircleDot size={13} aria-hidden="true" />;
  if (status === 'blocked') return <Ban size={13} aria-hidden="true" />;
  return <Circle size={13} aria-hidden="true" />;
}

export function StatusBar({ state, onStop, stopLabel, stopDisabled = false, helperCount = 0, embedded = false }: {
  state: StatusBarState | null; onStop?: () => void | Promise<void>; stopLabel?: string; stopDisabled?: boolean;
  helperCount?: number; embedded?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const checklistId = useId();
  if (!state && !embedded) return null;
  state ??= { primary: '', running: false, steps: [] };
  const hasChecklist = state.steps.length > 0;
  const doneCount = state.steps.filter((step) => step.status === 'done').length;
  const activity = state.activity ?? (hasChecklist ? 'plan' : 'progress');
  const primary = state.primary.replace(/…$/, '');
  const detail = [primary, state.secondary, helperCount ? `${helperCount} active helpers` : null].filter(Boolean).join(' · ');
  const message = <>
    <ActivityGlyph activity={activity} running={false} />
    <span className="status-bar__primary" title={detail}>{primary}</span>
  </>;

  const steps = <ul className="status-bar__steps" id={!embedded ? checklistId : undefined} aria-label="Task checklist" hidden={!embedded && !expanded}>
    {state.steps.map(step => <li key={step.id} className={`status-bar__step is-${step.status}`} aria-current={step.status === 'in_progress' ? 'step' : undefined}>
      <StepIcon status={step.status} /><span className="status-bar__step-title" title={step.title}>{step.title}</span><span className="status-bar__step-state">{STATUS_LABEL[step.status]}</span>
    </li>)}
  </ul>;
  if (embedded) return hasChecklist ? <div className="session-progress__details">{steps}</div> : null;
  return (
    <div className={`status-bar${expanded ? ' is-expanded' : ''}`} onKeyDown={(event) => { if (event.key === 'Escape' && expanded) { event.preventDefault(); setExpanded(false); } }}>
      <div className="status-bar__row">
        {hasChecklist ? <button type="button" className="status-bar__toggle" aria-expanded={expanded} aria-controls={checklistId}
          aria-label={`${expanded ? 'Collapse' : 'Expand'} task checklist, ${doneCount} of ${state.steps.length} complete${helperCount ? `, ${helperCount} helpers` : ''}`} onClick={() => setExpanded((value) => !value)}>
          {message}
          <span className="status-bar__task-count">{doneCount}/{state.steps.length}</span>
          {helperCount ? <span className="status-bar__task-count">{helperCount} active</span> : null}
          <span className="status-bar__task-progress" aria-hidden="true">
            {state.steps.map((step) => <i key={step.id} className={`is-${step.status}`} />)}
          </span>
          <ChevronDown className="status-bar__chevron" size={14} aria-hidden="true" />
        </button> : <div className="status-bar__message">{message}</div>}
        {state.running && onStop ? <button type="button" className="status-bar__stop" disabled={stopDisabled} onClick={() => void onStop()}>{stopLabel ?? 'Stop'}</button> : null}
      </div>
      {state.secondary && (!hasChecklist || expanded) ? <p className="status-bar__secondary">{state.secondary}</p> : null}
      {hasChecklist ? steps : null}
    </div>
  );
}
