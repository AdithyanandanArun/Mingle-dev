import type { Session, SessionRun, SessionWorkflow } from '@mingle/contracts';
import { useRetainedPresence } from '../../lib/motion';
import { PROVIDER_NAME } from '../ui';
import { StatusBar } from '../status-bar/StatusBar';
import { activeStep, type StatusBarState } from '../status-bar/deriveStatusBarState';
import { stopPhase, stopPhaseDetail, stopPhaseLabel } from '../status-bar/stop-phase';
import { SessionWorkflowPanel } from './SessionWorkflowPanel';
import '../composer/composer-surface.css';

/** Progress, checklist and workflow controls stay with the prompt. */
export function SessionProgress({ session, workflow, state, helperCount = 0, onStop, stopRun, stopPending = false }: {
  session: Session; workflow?: SessionWorkflow; state?: StatusBarState | null;
  helperCount?: number; onStop?: () => void | Promise<void>;
  /** The newest run for this session, used to show the acknowledged stop phase. */
  stopRun?: SessionRun; stopPending?: boolean;
}) {
  const activeWorkflow = workflow?.state === 'running' || workflow?.state === 'paused' ? workflow : undefined;
  const phase = stopPhase(stopRun, stopPending);
  const stopState: StatusBarState | null = phase ? {
    primary: stopPhaseLabel(phase), secondary: stopPhaseDetail(phase, PROVIDER_NAME[session.provider]),
    activity: 'waiting', running: phase !== 'stopped', steps: [],
  } : null;
  const repeatsChat = state?.live?.primary.replace(/…$/, '').trim() === state?.primary.replace(/…$/, '').trim();
  const progress = stopState ?? (state && (!repeatsChat || state.steps.length || state.secondary || helperCount) ? state : null);
  const { value, present, closing } = useRetainedPresence(
    progress || activeWorkflow ? { state: progress, workflow: activeWorkflow, helperCount } : null, 180,
  );
  if (!present || !value) return null;
  const current = value.state && activeStep(value.state.steps)?.step;
  return <div className={`composer-activity${closing ? ' is-closing' : ''}`} aria-hidden={closing || undefined} inert={closing}>
    <div className="composer-activity__inner">
      {value.workflow ? <SessionWorkflowPanel key={value.workflow.id} workflow={value.workflow} session={session} compact totalHelpers={value.helperCount} currentTask={current?.title} activity={value.state ?? undefined}>
        <StatusBar state={value.state ?? null} embedded />
      </SessionWorkflowPanel> : <StatusBar state={value.state} helperCount={value.helperCount} onStop={onStop}
        stopLabel={phase ? stopPhaseLabel(phase) : undefined} stopDisabled={phase === 'requested' || phase === 'stopping'} />}
    </div>
  </div>;
}
