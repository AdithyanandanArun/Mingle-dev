import { useMingle } from '../../store/store';
import { api, errorMessage } from '../../lib/api';
import type { Session } from '@mingle/contracts';
import { useRetainedPresence } from '../../lib/motion';
import { StatusBar } from '../status-bar/StatusBar';
import type { StatusBarState } from '../status-bar/deriveStatusBarState';
import { SessionWorkflowPanel } from './SessionWorkflowPanel';
import '../composer/composer-surface.css';

/** Live activity follows the newest transcript content. */
export function SessionProgress({ session, state, helperCount = 0 }: {
  session: Session; state: StatusBarState | null;
  helperCount?: number;
}) {
  const workflow = useMingle((store) => store.boot?.workflows?.find((item) => item.sessionId === session.id));
  const activeWorkflow = workflow?.state === 'running' || workflow?.state === 'paused' ? workflow : undefined;
  const { value, present, closing } = useRetainedPresence(
    state || activeWorkflow ? { state, workflow: activeWorkflow, helperCount } : null, 180,
  );
  if (!present || !value) return null;
  const current = value.state?.steps.find(step => step.status === 'in_progress') ?? value.state?.steps.find(step => step.status === 'pending' || step.status === 'blocked');
  const stop = async () => {
    try { await api.interrupt(session.id); void useMingle.getState().refreshNow(); }
    catch (error) { useMingle.getState().toast('error', errorMessage(error)); }
  };
  return <div className={`chat-activity${closing ? ' is-closing' : ''}`} aria-hidden={closing || undefined} inert={closing}>
    <div className="chat-activity__inner">
      {value.workflow ? <SessionWorkflowPanel key={value.workflow.id} workflow={value.workflow} session={session} compact totalHelpers={value.helperCount} currentTask={current?.title} activity={value.state ?? undefined}>
        <StatusBar state={value.state ?? null} embedded />
      </SessionWorkflowPanel> : <StatusBar state={value.state ?? null} helperCount={value.helperCount} onStop={stop} />}
    </div>
  </div>;
}
