// Core session flow. Needs the API secret: creates a meeting, joins a moderator and a viewer,
// and checks the contract end to end. Contract: transport/*.md, mutations/README.md.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { config, requireSecret } from '../lib/env.mjs';
import { apiIndex, createMeeting, joinMeeting, endMeeting } from '../lib/api.mjs';
import { GqlClient } from '../lib/gql.mjs';

const PUBLIC_CHAT = 'MAIN-PUBLIC-GROUP-CHAT';
const USER_CURRENT = `subscription ConformanceUserCurrent {
  user_current { userId authToken joined guestStatus joinErrorCode loggedOut isModerator }
}`;
const JOIN = `mutation ConformanceUserJoin($authToken: String!, $clientType: String!, $clientIsMobile: Boolean!) {
  userJoinMeeting(authToken: $authToken, clientType: $clientType, clientIsMobile: $clientIsMobile)
}`;

const s = {}; // shared state: meeting, users, clients

async function connectAndJoin(user) {
  const c = new GqlClient(s.wsUrl, { cookie: user.cookie });
  const r = await c.connectAs(user.sessionToken);
  assert.equal(r.ok, true, `connection refused: ${JSON.stringify(r.error || r.closed)}`);
  const cur = await c.waitFor(USER_CURRENT, (d) => d.user_current?.[0]?.authToken, { operationName: 'ConformanceUserCurrent' });
  const res = await c.request(JOIN, {
    authToken: cur.user_current[0].authToken, clientType: 'conformance', clientIsMobile: false,
  }, 'ConformanceUserJoin');
  assert.equal(res.errors, undefined, JSON.stringify(res.errors));
  await c.waitFor(USER_CURRENT, (d) => d.user_current?.[0]?.joined === true, { operationName: 'ConformanceUserCurrent' });
  return c;
}

before(async () => {
  if (!config.hasSecret) return;
  const { data } = await apiIndex();
  s.wsUrl = data.graphqlWebsocketUrl.replace(/^http/, 'ws');
  s.meeting = await createMeeting();
  s.mod = await joinMeeting(s.meeting.meetingID, { fullName: 'Conformance Moderator', role: 'MODERATOR' });
  s.viewer = await joinMeeting(s.meeting.meetingID, { fullName: 'Conformance Viewer', role: 'VIEWER' });
});

after(async () => {
  GqlClient.closeAll();
  if (s.meeting) await endMeeting(s.meeting.meetingID).catch(() => {});
});

test('join with redirect=false returns session token, auth token and a session cookie', (t) => {
  if (!requireSecret(t)) return;
  assert.match(s.mod.sessionToken, /^[a-z0-9]{16}$/);
  assert.ok(s.mod.authToken, 'auth_token missing');
  assert.equal(s.mod.guestStatus, 'ALLOW');
  assert.ok(s.mod.cookie, 'no Set-Cookie on the join response');
});

test('a valid token without its session cookie is refused', async (t) => {
  if (!requireSecret(t)) return;
  const c = new GqlClient(s.wsUrl); // no cookie
  const r = await c.connectAs(s.viewer.sessionToken);
  assert.equal(r.ok, false, 'connected without the bbb-web session cookie');
  assert.equal(c.terminalError?.messageId, 'check_authorization_error');
  assert.equal(r.closed.code, 4403);
});

test('moderator and viewer connect, call userJoinMeeting and become joined', async (t) => {
  if (!requireSecret(t)) return;
  s.modClient = await connectAndJoin(s.mod);
  s.viewerClient = await connectAndJoin(s.viewer);
});

test('a public chat message sent by the viewer reaches the moderator', async (t) => {
  if (!requireSecret(t)) return;
  if (!s.viewerClient) return t.skip('an earlier step failed');
  const text = `conformance ${Date.now()}`;
  const waiting = s.modClient.waitFor(
    `subscription ConformancePublicChat { chat_message_public { messageId message senderId } }`,
    (d) => d.chat_message_public?.some((m) => m.message === text),
    { operationName: 'ConformancePublicChat' },
  );
  const res = await s.viewerClient.request(
    `mutation ConformanceSend($chatMessageInMarkdownFormat: String!, $chatId: String!) {
      chatSendMessage(chatMessageInMarkdownFormat: $chatMessageInMarkdownFormat, chatId: $chatId)
    }`,
    { chatMessageInMarkdownFormat: text, chatId: PUBLIC_CHAT }, 'ConformanceSend');
  assert.equal(res.errors, undefined, JSON.stringify(res.errors));
  assert.equal(res.data?.chatSendMessage, true, 'a mutation answers true once published');
  const data = await waiting;
  const msg = data.chat_message_public.find((m) => m.message === text);
  assert.equal(msg.senderId, s.viewer.userId);
});

test('a moderator-only mutation is refused for a viewer with the documented message', async (t) => {
  if (!requireSecret(t)) return;
  if (!s.viewerClient) return t.skip('an earlier step failed');
  const res = await s.viewerClient.request('mutation ConformanceEnd { meetingEnd }', {}, 'ConformanceEnd');
  assert.ok(res.errors, 'viewer was allowed to end the meeting');
  assert.match(JSON.stringify(res.errors), /not moderator/i);
});

test('heartbeat: rtt-check, then userSetConnectionAlive with its X-Request-Id', async (t) => {
  if (!requireSecret(t)) return;
  if (!s.viewerClient) return t.skip('an earlier step failed');
  const t0 = Date.now();
  const r = await fetch(`${config.origin}/bigbluebutton/rtt-check?session=${s.viewerClient.clientSessionUUID}`
    + `&user=${s.viewer.userId}&meeting=${s.viewer.meetingId}`);
  const serverRequestId = r.headers.get('x-request-id');
  const res = await s.viewerClient.request(
    `mutation ConformanceAlive($serverRequestId: String!, $clientSessionUUID: String!, $networkRttInMs: Float!) {
      userSetConnectionAlive(serverRequestId: $serverRequestId, clientSessionUUID: $clientSessionUUID, networkRttInMs: $networkRttInMs)
    }`,
    { serverRequestId, clientSessionUUID: s.viewerClient.clientSessionUUID, networkRttInMs: Date.now() - t0 },
    'ConformanceAlive');
  assert.equal(res.errors, undefined, JSON.stringify(res.errors));
  assert.equal(res.data?.userSetConnectionAlive, true);
});

test('mutations bypass Hasura: chatSetLastSeen accepts arguments actions.graphql does not declare', async (t) => {
  if (!requireSecret(t)) return;
  if (!s.viewerClient) return t.skip('an earlier step failed');
  const res = await s.viewerClient.request(
    `mutation ConformanceLastSeen($chatId: String!, $lastSeenAt: String!) {
      chatSetLastSeen(chatId: $chatId, lastSeenAt: $lastSeenAt)
    }`,
    { chatId: PUBLIC_CHAT, lastSeenAt: new Date().toISOString() }, 'ConformanceLastSeen');
  assert.equal(res.errors, undefined, JSON.stringify(res.errors));
  assert.equal(res.data?.chatSetLastSeen, true);
});

test('a mutation declared in Hasura without a handler returns an error', async (t) => {
  if (!requireSecret(t)) return;
  if (!s.viewerClient) return t.skip('an earlier step failed');
  const res = await s.viewerClient.request('mutation ConformanceNoHandler { userSetEmojiStatus }', {}, 'ConformanceNoHandler');
  assert.ok(res.errors, 'expected an error for a mutation without a handler');
});

test('queries deeper than 6 are refused with the documented message', async (t) => {
  if (!requireSecret(t)) return;
  if (!s.viewerClient) return t.skip('an earlier step failed');
  const res = await s.viewerClient.request(
    `query ConformanceDeep { __type(name: "user") { fields { type { ofType { ofType { ofType { ofType { name } } } } } } } }`,
    {}, 'ConformanceDeep');
  assert.ok(res.errors, 'deep query was not refused');
  assert.match(JSON.stringify(res.errors), /depth \d+ and the max allowed is 6/);
});

test('per-type introspection fits the depth limit', async (t) => {
  if (!requireSecret(t)) return;
  if (!s.viewerClient) return t.skip('an earlier step failed');
  const res = await s.viewerClient.request(
    `query ConformanceType { __type(name: "user") { name fields { name type { name kind ofType { name kind } } } } }`,
    {}, 'ConformanceType');
  assert.equal(res.errors, undefined, JSON.stringify(res.errors));
  assert.equal(res.data?.__type?.name, 'user');
  assert.ok(res.data.__type.fields.some((f) => f.name === 'userId'));
});

test('ending the meeting closes clients with an id "-1" error, then 4403', async (t) => {
  if (!requireSecret(t)) return;
  if (!s.modClient) return t.skip('an earlier step failed');
  const res = await s.modClient.request('mutation ConformanceEndMeeting { meetingEnd }', {}, 'ConformanceEndMeeting');
  assert.equal(res.errors, undefined, JSON.stringify(res.errors));
  const closed = await s.viewerClient.waitClosed(20000);
  assert.ok(s.viewerClient.terminalError?.messageId, 'no id "-1" error before the close');
  assert.equal(closed.code, 4403);
  s.meeting = null; // already ended
});
