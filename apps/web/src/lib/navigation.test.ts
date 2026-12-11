import { expect, it } from 'vitest';
import type { GroupSnapshot, Session } from '@mingle/contracts';
import { navigationSessionStatuses } from './navigation';

const session = (id: string, status: Session['status']): Session => ({
  id, projectId: 'p1', name: id, provider: 'codex', model: 'example', effort: 'medium', status, policy: 'supervised',
  isolated: false, worktreePath: '/example', branch: null, providerSessionId: null, createdAt: '2026-01-01', updatedAt: '2026-01-01',
  error: null, inputTokens: 0, outputTokens: 0, costUsd: null, pinned: false, unread: false,
});

const group: GroupSnapshot = {
  group: { id: 'g1', projectId: 'p1', title: 'Example', anchorSessionId: 'anchor', mode: 'cowork', orchestratorMemberId: null,
    paused: false, pauseReason: null, maxParallel: 2, maxTurns: 3, maxHops: 3, createdAt: '2026-01-01', updatedAt: '2026-01-01' },
  members: [
    { id: 'm1', groupId: 'g1', sessionId: 'anchor', joinedAt: '2026-01-01', removedAt: null, handle: 'lead', role: 'peer' },
    { id: 'm2', groupId: 'g1', sessionId: 'worker', joinedAt: '2026-01-01', removedAt: null, handle: 'worker', role: 'peer' },
    { id: 'm3', groupId: 'g1', sessionId: 'retired', joinedAt: '2026-01-01', removedAt: '2026-02-01', handle: 'retired', role: 'peer' },
  ], messages: [], requests: [], deliveries: [], assignments: [],
};

it('uses active group member status for palette search and display', () => {
  const statuses = navigationSessionStatuses([session('anchor', 'idle'), session('worker', 'running'), session('retired', 'waiting')], [group]);
  expect(statuses.get('anchor')).toBe('running');
  expect(statuses.get('worker')).toBe('running');
  expect(statuses.get('retired')).toBe('waiting');
});

it('handles missing members and preserves non-group session status', () => {
  expect(navigationSessionStatuses([session('solo', 'error')], [group]).get('solo')).toBe('error');
});
