// Proposal: jfederico/bigbluebutton#6. Mutations are read with a GraphQL parser, not regular
// expressions: inline literals, the operation operationName chooses, and aliases work as GraphQL
// says, and an operation with two mutations is refused instead of running the first. Stock
// BigBlueButton fails these by design. Run with `npm run test:proposals`. Needs the API secret.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { requireSecret, config } from '../../lib/env.mjs';
import { apiIndex, createMeeting, joinMeeting, endMeeting } from '../../lib/api.mjs';
import { GqlClient } from '../../lib/gql.mjs';

const PUBLIC_CHAT = 'MAIN-PUBLIC-GROUP-CHAT';
const JOIN = `mutation ProposalJoin($authToken: String!, $clientType: String!, $clientIsMobile: Boolean!) {
  userJoinMeeting(authToken: $authToken, clientType: $clientType, clientIsMobile: $clientIsMobile)
}`;
const s = { seen: [] };
const tag = (what) => `proposal-6 ${what} ${randomUUID().slice(0, 8)}`;

// Waits for a public chat message with this text; resolves false if none comes in time.
async function arrives(text, ms = 6000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (s.seen.includes(text)) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

before(async () => {
  if (!config.hasSecret) return;
  const { data } = await apiIndex();
  s.meeting = await createMeeting();
  s.user = await joinMeeting(s.meeting.meetingID, { fullName: 'Proposal 6', role: 'MODERATOR' });
  s.client = new GqlClient(data.graphqlWebsocketUrl.replace(/^http/, 'ws'), { cookie: s.user.cookie });
  const r = await s.client.connectAs(s.user.sessionToken);
  assert.equal(r.ok, true, `connection refused: ${JSON.stringify(r.error || r.closed)}`);
  const cur = await s.client.waitFor('subscription userCurrentSubscription { user_current { authToken } }',
    (d) => d.user_current?.[0]?.authToken, { operationName: 'userCurrentSubscription' });
  const j = await s.client.request(JOIN,
    { authToken: cur.user_current[0].authToken, clientType: 'conformance', clientIsMobile: false }, 'ProposalJoin');
  assert.equal(j.errors, undefined, JSON.stringify(j.errors));
  await s.client.waitFor('subscription userCurrentSubscription { user_current { joined } }',
    (d) => d.user_current?.[0]?.joined === true, { operationName: 'userCurrentSubscription' });
  s.client._send('subscription ProposalChat { chat_message_public { message } }', {}, 'ProposalChat', {
    onNext: (p) => { for (const m of p.data?.chat_message_public || []) s.seen.push(m.message); },
  });
});

after(async () => {
  GqlClient.closeAll();
  if (s.meeting) await endMeeting(s.meeting.meetingID);
});

test('a mutation with inline literal arguments does what the same mutation with variables does', async (t) => {
  if (!requireSecret(t)) return;
  const text = tag('literal');
  const res = await s.client.request(
    `mutation ProposalLiteral { chatSendMessage(chatMessageInMarkdownFormat: ${JSON.stringify(text)}, chatId: "${PUBLIC_CHAT}") }`,
    {}, 'ProposalLiteral');
  assert.equal(res.errors, undefined, JSON.stringify(res.errors));
  assert.ok(await arrives(text), 'the message sent with literals never reached the public chat');
});

test('operationName chooses which mutation of the document runs', async (t) => {
  if (!requireSecret(t)) return;
  const first = tag('first'), chosen = tag('chosen');
  const res = await s.client.request(
    `mutation First($chatId: String!) { chatSendMessage(chatMessageInMarkdownFormat: ${JSON.stringify(first)}, chatId: $chatId) }
     mutation Chosen($chatId: String!) { chatSendMessage(chatMessageInMarkdownFormat: ${JSON.stringify(chosen)}, chatId: $chatId) }`,
    { chatId: PUBLIC_CHAT }, 'Chosen');
  assert.equal(res.errors, undefined, JSON.stringify(res.errors));
  assert.ok(await arrives(chosen), 'the operation operationName chose did not run');
  assert.equal(s.seen.includes(first), false, 'the first operation of the document ran instead');
});

test('the result of an aliased mutation is under its alias', async (t) => {
  if (!requireSecret(t)) return;
  const res = await s.client.request(
    `mutation ProposalAlias($chatId: String!, $lastSeenAt: String!) { seen: chatSetLastSeen(chatId: $chatId, lastSeenAt: $lastSeenAt) }`,
    { chatId: PUBLIC_CHAT, lastSeenAt: new Date().toISOString() }, 'ProposalAlias');
  assert.equal(res.errors, undefined, JSON.stringify(res.errors));
  assert.deepEqual(res.data, { seen: true });
});

test('an operation with two mutations is refused, and neither runs', async (t) => {
  if (!requireSecret(t)) return;
  const a = tag('two-a'), b = tag('two-b');
  const res = await s.client.request(
    `mutation ProposalTwo($chatId: String!) {
       chatSendMessage(chatMessageInMarkdownFormat: ${JSON.stringify(a)}, chatId: $chatId)
       b: chatSendMessage(chatMessageInMarkdownFormat: ${JSON.stringify(b)}, chatId: $chatId)
     }`, { chatId: PUBLIC_CHAT }, 'ProposalTwo');
  assert.ok(res.errors, `answered without an error: ${JSON.stringify(res.data)}`);
  assert.equal(await arrives(a, 3000), false, 'the first mutation ran');
  assert.equal(s.seen.includes(b), false, 'the second mutation ran');
});
