// Subscriptions bbb-graphql-middleware answers itself (streams/, transport/websocket.md). Needs the
// API secret: creates a meeting, joins a moderator and a viewer, and checks the chat message stream.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { config, requireSecret } from '../lib/env.mjs';
import { apiIndex, createMeeting, joinMeeting, endMeeting } from '../lib/api.mjs';
import { GqlClient } from '../lib/gql.mjs';

const PUBLIC_CHAT = 'MAIN-PUBLIC-GROUP-CHAT';
const STREAMS = JSON.parse(readFileSync(new URL('../../streams/streams.json', import.meta.url), 'utf8'));
const CHAT_STREAM = STREAMS.streams.find((x) => x.operation === 'getChatMessageStream');
const USER_CURRENT = `subscription userCurrentSubscription {
  user_current { userId authToken joined }
}`;
const JOIN = `mutation ConformanceUserJoin($authToken: String!, $clientType: String!, $clientIsMobile: Boolean!) {
  userJoinMeeting(authToken: $authToken, clientType: $clientType, clientIsMobile: $clientIsMobile)
}`;
const SEND = `mutation ConformanceSend($chatMessageInMarkdownFormat: String!, $chatId: String!) {
  chatSendMessage(chatMessageInMarkdownFormat: $chatMessageInMarkdownFormat, chatId: $chatId)
}`;
// Selects one field and passes no arguments: the middleware sends whole rows and reads neither.
const streamDoc = (name) => `subscription ${name} { ${CHAT_STREAM.root} { chatId } }`;
// The middleware registers a stream asynchronously; give it a moment before the event.
const REGISTER_MS = 1000;

const s = {};

async function connectAndJoin(user) {
  const c = new GqlClient(s.wsUrl, { cookie: user.cookie });
  const r = await c.connectAs(user.sessionToken);
  assert.equal(r.ok, true, `connection refused: ${JSON.stringify(r.error || r.closed)}`);
  const cur = await c.waitFor(USER_CURRENT, (d) => d.user_current?.[0]?.authToken, { operationName: 'userCurrentSubscription' });
  const res = await c.request(JOIN, { authToken: cur.user_current[0].authToken, clientType: 'conformance', clientIsMobile: false },
    'ConformanceUserJoin');
  assert.equal(res.errors, undefined, JSON.stringify(res.errors));
  await c.waitFor(USER_CURRENT, (d) => d.user_current?.[0]?.joined === true, { operationName: 'userCurrentSubscription' });
  return c;
}

async function send(text) {
  const res = await s.viewerClient.request(SEND, { chatMessageInMarkdownFormat: text, chatId: PUBLIC_CHAT }, 'ConformanceSend');
  assert.equal(res.errors, undefined, JSON.stringify(res.errors));
}

before(async () => {
  if (!config.hasSecret) return;
  s.wsUrl = (await apiIndex()).data.graphqlWebsocketUrl.replace(/^http/, 'ws');
  s.meeting = await createMeeting();
  const join = (fullName, role) => joinMeeting(s.meeting.meetingID, { fullName, role });
  const [mod, viewer] = await Promise.all([join('Moderator', 'MODERATOR'), join('Viewer', 'VIEWER')]);
  s.viewer = viewer;
  s.modClient = await connectAndJoin(mod);
  s.viewerClient = await connectAndJoin(viewer);
});

after(async () => {
  GqlClient.closeAll();
  if (s.meeting) await endMeeting(s.meeting.meetingID).catch(() => {});
});

test('getChatMessageStream sends each new message as a whole row, whatever the document selects', async (t) => {
  if (!requireSecret(t)) return;
  const text = `stream ${Date.now()}`;
  const waiting = s.modClient.waitFor(streamDoc(CHAT_STREAM.operation),
    (d) => d[CHAT_STREAM.root]?.some((m) => m.message === text), { operationName: CHAT_STREAM.operation });
  await new Promise((r) => setTimeout(r, REGISTER_MS));
  await send(text);
  const rows = (await waiting)[CHAT_STREAM.root];
  assert.equal(rows.length, 1, 'one row per event');
  const row = rows[0];
  for (const field of Object.keys(STREAMS.types[CHAT_STREAM.typename])) {
    assert.ok(field in row, `row lacks ${field}, which streams/ says it carries`);
  }
  assert.equal(row.__typename, CHAT_STREAM.typename);
  assert.equal(row.chatId, PUBLIC_CHAT);
  assert.equal(row.senderId, s.viewer.userId);
  assert.ok(!Number.isNaN(Date.parse(row.createdAt)), `createdAt is not a time: ${row.createdAt}`);
});

test('under a Patched_ name the same subscription goes to Hasura, which refuses it', async (t) => {
  if (!requireSecret(t)) return;
  const name = `Patched_${CHAT_STREAM.operation}`;
  await assert.rejects(
    s.modClient.waitFor(streamDoc(name), () => true, { operationName: name }),
    new RegExp(CHAT_STREAM.root),
  );
});
