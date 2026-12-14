import { describe, expect, it } from 'vitest';
import type { SessionRun } from '@mingle/contracts';
import { stopPhase, stopPhaseDetail, stopPhaseLabel } from './stop-phase';

const run = (patch: Partial<SessionRun> = {}): SessionRun => ({
  id: 'run-1', sessionId: 'session-1', userMessageId: 'message-1', provider: 'claude', model: 'claude-sonnet-5-5',
  status: 'running', startedAt: '2026-01-01T00:00:00Z', finishedAt: null, durationMs: null, toolCount: 0, toolCounts: {},
  ...patch,
});

describe('stop phases', () => {
  it('shows the in-flight request before the server has acknowledged it', () => {
    expect(stopPhase(undefined, true)).toBe('requested');
    expect(stopPhase(run({ stopRequestedAt: '2026-01-01T00:00:01Z' }), true)).toBe('requested');
  });

  it('shows Stopping while the acknowledged run is still live', () => {
    const phase = stopPhase(run({ stopRequestedAt: '2026-01-01T00:00:01Z' }), false);
    expect(phase).toBe('stopping');
    expect(stopPhaseLabel(phase!)).toBe('Stopping…');
    expect(stopPhaseDetail(phase!, 'Claude')).toBe('Waiting for Claude to exit');
  });

  it('settles to Stopped for the finalized interrupted run and stays idle otherwise', () => {
    const phase = stopPhase(run({ status: 'interrupted', finishedAt: '2026-01-01T00:00:02Z', stopRequestedAt: '2026-01-01T00:00:01Z' }), false);
    expect(phase).toBe('stopped');
    expect(stopPhaseLabel(phase!)).toBe('Stopped');
    expect(stopPhaseDetail(phase!, 'Claude')).toBeUndefined();
    expect(stopPhase(run({ status: 'interrupted', finishedAt: '2026-01-01T00:00:02Z' }), false)).toBeNull();
    expect(stopPhase(run({ status: 'completed', finishedAt: '2026-01-01T00:00:02Z' }), false)).toBeNull();
  });
});
