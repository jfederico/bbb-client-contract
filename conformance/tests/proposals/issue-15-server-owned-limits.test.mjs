// Proposal: jfederico/bigbluebutton#15. The limits akka-apps enforces (chat message length, poll
// options, ...) come from the server (akka-apps' serverOwnedClientSettings), not from the html5
// client's settings, and clients learn them from the meeting's client settings. Stock BigBlueButton
// fails these by design.
//
// The server's values must differ from html5's (max_message_length 5000, maxCustom 5) for the test
// to tell them apart. By default it expects, in /etc/bigbluebutton/bbb-apps-akka.conf:
//   serverOwnedClientSettings { public.chat.max_message_length = 300, public.poll.maxCustom = 3 }
// Set BBB_CONFORMANCE_SERVER_LIMITS=<max_message_length>,<maxCustom> to use others.
// Run with `npm run test:proposals`. Needs the API secret.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { config, requireSecret } from '../../lib/env.mjs';
import { apiIndex, createMeeting, joinMeeting, endMeeting } from '../../lib/api.mjs';
import { GqlClient } from '../../lib/gql.mjs';

const [MAX_MESSAGE_LENGTH, MAX_CUSTOM] = (process.env.BBB_CONFORMANCE_SERVER_LIMITS || '300,3').split(',').map(Number);
const PUBLIC_CHAT = 'MAIN-PUBLIC-GROUP-CHAT';

const USER_CURRENT = `subscription userCurrentSubscription {
  user_current { userId authToken joined }
}`;
const JOIN = `mutation ConformanceUserJoin($authToken: String!, $clientType: String!, $clientIsMobile: Boolean!) {
  userJoinMeeting(authToken: $authToken, clientType: $clientType, clientIsMobile: $clientIsMobile)
}`;
const SEND = `mutation ConformanceSend($chatMessageInMarkdownFormat: String!, $chatId: String!) {
  chatSendMessage(chatMessageInMarkdownFormat: $chatMessageInMarkdownFormat, chatId: $chatId)
}`;
const CHAT = 'subscription ConformancePublicChat { chat_message_public { messageId message } }';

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
  const res = await s.client.request(SEND, { chatMessageInMarkdownFormat: text, chatId: PUBLIC_CHAT }, 'ConformanceSend');
  assert.equal(res.errors, undefined, JSON.stringify(res.errors));
}

before(async () => {
  if (!config.hasSecret) return;
  const { data } = await apiIndex();
  s.wsUrl = data.graphqlWebsocketUrl.replace(/^http/, 'ws');
  s.meeting = await createMeeting();
  s.client = await connectAndJoin(await joinMeeting(s.meeting.meetingID, { fullName: 'Limits' }));
});

after(async () => {
  GqlClient.closeAll();
  if (s.meeting) await endMeeting(s.meeting.meetingID).catch(() => {});
});

test('the meeting\'s client settings carry the server\'s limits', async (t) => {
  if (!requireSecret(t)) return;
  const res = await s.client.request('query ConformanceClientSettings { meeting_clientSettings { clientSettingsJson } }', {},
    'ConformanceClientSettings');
  assert.equal(res.errors, undefined, JSON.stringify(res.errors));
  const pub = res.data.meeting_clientSettings[0].clientSettingsJson.public;
  assert.deepEqual({ maxMessageLength: pub.chat.max_message_length, maxCustom: pub.poll.maxCustom },
    { maxMessageLength: MAX_MESSAGE_LENGTH, maxCustom: MAX_CUSTOM });
});

test('akka-apps enforces the server\'s chat message length', async (t) => {
  if (!requireSecret(t)) return;
  const tag = `limits ${Date.now()} `;
  const atLimit = tag + 'a'.repeat(MAX_MESSAGE_LENGTH - tag.length);
  const overLimit = tag + 'b'.repeat(MAX_MESSAGE_LENGTH + 1 - tag.length);
  const marker = `${tag}done`;
  const waiting = s.client.waitFor(CHAT, (d) => d.chat_message_public?.some((m) => m.message === marker),
    { operationName: 'ConformancePublicChat' });
  // The over-limit message goes between two that pass: once the last one arrives, it would have too.
  await send(atLimit);
  await send(overLimit);
  await send(marker);
  const texts = (await waiting).chat_message_public.map((m) => m.message);
  assert.ok(texts.includes(atLimit), `a ${MAX_MESSAGE_LENGTH}-character message was dropped`);
  assert.ok(!texts.includes(overLimit), `a ${MAX_MESSAGE_LENGTH + 1}-character message was accepted`);
});
