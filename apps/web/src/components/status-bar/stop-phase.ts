import type { SessionRun } from '@mingle/contracts';

export type StopPhase = 'requested' | 'stopping' | 'stopped';

const STOP_LABEL: Record<StopPhase, string> = {
  requested: 'Stop requested',
  stopping: 'Stopping…',
  stopped: 'Stopped',
};

/**
 * The three user-visible stop phases. `requested` covers the local round trip to the server, `stopping` is the durable
 * acknowledgement while the provider is still exiting, and `stopped` is the finalized interrupted run.
 */
export function stopPhase(run: SessionRun | undefined, requestPending: boolean): StopPhase | null {
  if (requestPending) return 'requested';
  if (!run?.stopRequestedAt) return null;
  return run.status === 'running' ? 'stopping' : 'stopped';
}

export function stopPhaseLabel(phase: StopPhase): string {
  return STOP_LABEL[phase];
}

/** Names the provider while the acknowledged stop is still waiting for it to exit. */
export function stopPhaseDetail(phase: StopPhase, providerName: string): string | undefined {
  return phase === 'stopping' ? `Waiting for ${providerName} to exit` : undefined;
}
