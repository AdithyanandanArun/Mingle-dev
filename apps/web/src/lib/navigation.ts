import type { GroupSnapshot, Session, SessionStatus } from '@mingle/contracts';
import { activeMembers } from './groups';

const STATUS_RANK: Record<SessionStatus, number> = { idle: 0, interrupted: 1, running: 2, error: 3, waiting: 4 };

/** Status shown for each session row, with group anchors reflecting their active members. */
export function navigationSessionStatuses(sessions: readonly Session[], groups: readonly GroupSnapshot[] | undefined): Map<string, SessionStatus> {
  const statuses = new Map(sessions.map((session) => [session.id, session.status]));
  const sessionsById = new Map(sessions.map((session) => [session.id, session]));
  for (const snapshot of groups ?? []) {
    let status: SessionStatus = 'idle';
    for (const member of activeMembers(snapshot)) {
      const memberSession = sessionsById.get(member.sessionId);
      if (memberSession && STATUS_RANK[memberSession.status] > STATUS_RANK[status]) status = memberSession.status;
    }
    statuses.set(snapshot.group.anchorSessionId, status);
  }
  return statuses;
}
