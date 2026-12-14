import { afterEach, expect, it } from 'vitest';
import { EXAMPLE_CLIENT_SESSION_ID } from '../example.ts';
import { startTestApp, type TestApp } from '../test-utils.ts';

// A reused group clientMessageId replays its stored message or is rejected (issue #4). Fake providers only.
const apps: TestApp[] = [];
afterEach(async () => { while (apps.length) await apps.pop()!.cleanup(); });

async function groupWithLead(t: TestApp): Promise<string> {
  await t.api('POST', '/api/providers/refresh', {});
  const created = await t.api<any>('POST', '/api/groups', {
    sessionId: EXAMPLE_CLIENT_SESSION_ID,
    mode: 'current-leads',
    agent: { handle: 'idem-worker', isolated: true, configuration: { provider: 'claude', model: 'claude-sonnet-5-5', effort: 'high', policy: 'supervised', serviceTier: 'standard' } },
  });
  expect(created.status).toBe(201);
  // Hold provider turns open so the stored message is the only effect under test.
  t.fake.script = async () => undefined;
  return created.json.group.id;
}

const userMessagesWith = (t: TestApp, groupId: string, content: string) =>
  t.app.groups.get(groupId).messages.filter((message) => message.kind === 'user' && message.content === content);

it('acknowledges a fresh group send with the stored message ID', async () => {
  const t = await startTestApp(); apps.push(t);
  const groupId = await groupWithLead(t);
  const sent = await t.api<any>('POST', `/api/groups/${groupId}/messages`, { content: 'fresh group send', clientMessageId: 'grp-fresh-0001' });
  expect(sent.status).toBe(202);
  const [message] = userMessagesWith(t, groupId, 'fresh group send');
  expect(sent.json.acknowledged).toEqual({ messageId: message!.id, replayed: false });
});

it('replays a duplicate group send with the original message and writes nothing new', async () => {
  const t = await startTestApp(); apps.push(t);
  const groupId = await groupWithLead(t);
  const first = await t.api<any>('POST', `/api/groups/${groupId}/messages`, { content: 'once in group', clientMessageId: 'grp-replay-0001' });
  const [message] = userMessagesWith(t, groupId, 'once in group');
  const replayed = await t.api<any>('POST', `/api/groups/${groupId}/messages`, { content: 'once in group', clientMessageId: 'grp-replay-0001' });
  expect(first.status).toBe(202);
  expect(replayed.status).toBe(202);
  expect(replayed.json.acknowledged).toEqual({ messageId: message!.id, replayed: true });
  expect(userMessagesWith(t, groupId, 'once in group')).toHaveLength(1);
});

it('rejects a reused group clientMessageId that carries different content with 409', async () => {
  const t = await startTestApp(); apps.push(t);
  const groupId = await groupWithLead(t);
  await t.api('POST', `/api/groups/${groupId}/messages`, { content: 'original text', clientMessageId: 'grp-mismatch-01' });
  const reused = await t.api<any>('POST', `/api/groups/${groupId}/messages`, { content: 'different text', clientMessageId: 'grp-mismatch-01' });
  expect(reused.status).toBe(409);
  expect(userMessagesWith(t, groupId, 'different text')).toHaveLength(0);
  expect(userMessagesWith(t, groupId, 'original text')).toHaveLength(1);
});

it('rejects a reused group clientMessageId that changes the recipients with 409', async () => {
  const t = await startTestApp(); apps.push(t);
  const groupId = await groupWithLead(t);
  const lead = t.app.groups.get(groupId).members[0]!;
  await t.api('POST', `/api/groups/${groupId}/messages`, { content: 'routed text', clientMessageId: 'grp-recipient-1' });
  const reused = await t.api<any>('POST', `/api/groups/${groupId}/messages`, { content: 'routed text', clientMessageId: 'grp-recipient-1', recipients: [lead.id] });
  expect(reused.status).toBe(409);
});

it('accepts a standalone clientRequestId on a group-delivered session and replays it instead of rejecting it', async () => {
  const t = await startTestApp(); apps.push(t);
  const groupId = await groupWithLead(t);
  const first = await t.api<any>('POST', `/api/sessions/${EXAMPLE_CLIENT_SESSION_ID}/messages`, { content: 'via standalone route', clientRequestId: 'standalone-grp-01' });
  expect(first.status).toBe(202);
  const [message] = userMessagesWith(t, groupId, 'via standalone route');
  const replayed = await t.api<any>('POST', `/api/sessions/${EXAMPLE_CLIENT_SESSION_ID}/messages`, { content: 'via standalone route', clientRequestId: 'standalone-grp-01' });
  expect(replayed.status).toBe(202);
  expect(replayed.json.acknowledged).toEqual({ messageId: message!.id, replayed: true });
  expect(userMessagesWith(t, groupId, 'via standalone route')).toHaveLength(1);
});
