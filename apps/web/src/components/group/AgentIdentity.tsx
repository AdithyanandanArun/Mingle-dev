import type { CSSProperties } from 'react';
import type { Provider } from '@mingle/contracts';
import { cx } from '../../lib/format';
import { useMingle } from '../../store/store';
import { previewAgentColor, recordedAgentColor } from '../../lib/agentColors';
import { PROVIDER_NAMES } from '../../lib/providers';
import { ProviderLogo } from '../ProviderMarks';

export function AgentIdentity({
  handle, identityKey, provider, role, removed = false, className, prefix = true,
}: { handle: string; identityKey: string; provider?: Provider | null; role?: string; removed?: boolean; className?: string; prefix?: boolean }) {
  const group = useMingle((state) => state.boot?.groups?.find((snapshot) => snapshot.members.some((member) => member.sessionId === identityKey || member.id === identityKey)));
  const member = group?.members.find((entry) => entry.sessionId === identityKey || entry.id === identityKey);
  const sessionId = member?.sessionId ?? identityKey;
  const recordedProvider = useMingle((state) => state.boot?.sessions.find((session) => session.id === sessionId)?.provider);
  const effectiveProvider = recordedProvider ?? provider;
  const color = recordedAgentColor(group, sessionId) ?? previewAgentColor(identityKey);
  return (
    <span className={cx('agent-identity', className)} style={{ '--agent-color-dark': color.dark, '--agent-color-light': color.light } as CSSProperties}>
      {effectiveProvider ? <span className="agent-identity__provider" role="img" aria-label={`${PROVIDER_NAMES[effectiveProvider]} provider`} title={PROVIDER_NAMES[effectiveProvider]}><ProviderLogo provider={effectiveProvider} className="agent-identity__logo" /></span> : null}
      <strong className="agent-identity__name">{prefix ? '@' : ''}{handle}</strong>
      {role ? <span className="agent-identity__role">{role}{removed ? ' · removed' : ''}</span> : removed ? <span className="agent-identity__role">Removed</span> : null}
    </span>
  );
}
