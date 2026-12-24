import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hub, MAX_WS_BUFFERED } from './hub.ts';
import type { Security } from './security.ts';

const fakeSocket = () => ({ OPEN: 1, readyState: 1, bufferedAmount: 0, sent: [] as string[], send(payload: string) { this.sent.push(payload); } });

afterEach(() => vi.useRealTimers());

describe('hub broadcast backpressure', () => {
  it('stops buffering for a stalled client and resyncs it once drained', () => {
    vi.useFakeTimers();
    const hub = new Hub({} as Security, () => undefined);
    const slow = fakeSocket();
    const fast = fakeSocket();
    const clients = (hub as unknown as { clients: Set<unknown> }).clients;
    clients.add(slow);
    clients.add(fast);

    slow.bufferedAmount = MAX_WS_BUFFERED + 1;
    hub.broadcast({ type: 'browser.changed' } as never);
    hub.broadcast({ type: 'browser.changed' } as never);
    expect(slow.sent).toHaveLength(0);
    expect(fast.sent).toHaveLength(2);

    vi.advanceTimersByTime(1_000);
    expect(slow.sent).toHaveLength(0);
    slow.bufferedAmount = 0;
    vi.advanceTimersByTime(1_000);
    expect(slow.sent).toEqual([JSON.stringify({ type: 'state.changed' })]);

    hub.broadcast({ type: 'browser.changed' } as never);
    expect(slow.sent).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});
