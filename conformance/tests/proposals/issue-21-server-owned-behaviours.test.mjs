// Proposal: jfederico/bigbluebutton#21. Server behaviours (chat announcements, shared notes, the
// timer, slide preloading, the "ending soon" threshold) come from the server (akka-apps'
// serverOwnedClientSettings), not from the html5 client's settings. Stock BigBlueButton fails these
// by design.
//
// The server's values must differ from html5's (announcePresenterChangeInChat true, timer.enabled
// true, remainingTimeThresholdInMinutes 6). It expects, in /etc/bigbluebutton/bbb-apps-akka.conf:
//   serverOwnedClientSettings { public.chat.announcePresenterChangeInChat = false,
//     public.timer.enabled = false, public.app.remainingTimeThresholdInMinutes = 30 }
// Run with `npm run test:proposals`. Needs the API secret.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { config, requireSecret } from '../../lib/env.mjs';
import { apiIndex, createMeeting, joinMeeting, endMeeting } from '../../lib/api.mjs';
import { GqlClient } from '../../lib/gql.mjs';

const THRESHOLD_MINUTES = 30;
const PUBLIC_CHAT = 'MAIN-PUBLIC-GROUP-CHAT';

const USER_CURRENT = `subscription userCurrentSubscription {
  user_current { userId authToken joined presenter }
}`;
const JOIN = `mutation ConformanceUserJoin($authToken: String!, $clientType: String!, $clientIsMobile: Boolean!) {
  userJoinMeeting(authToken: $authToken, clientType: $clientType, clientIsMobile: $clientIsMobile)
}`;
const SEND = `mutation ConformanceSend($chatMessageInMarkdownFormat: String!, $chatId: String!) {
  chatSendMessage(chatMessageInMarkdownFormat: $chatMessageInMarkdownFormat, chatId: $chatId)
}`;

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

before(async () => {
  if (!config.hasSecret) return;
  const { data } = await apiIndex();
  s.wsUrl = data.graphqlWebsocketUrl.replace(/^http/, 'ws');
  // 20 minutes: inside the server's threshold (30), outside html5's (6).
  s.meeting = await createMeeting({ duration: '20' });
  s.client = await connectAndJoin(await joinMeeting(s.meeting.meetingID, { fullName: 'Behaviours', role: 'moderator' }));
});

after(async () => {
  GqlClient.closeAll();
  if (s.meeting) await endMeeting(s.meeting.meetingID).catch(() => {});
});

test('the meeting\'s client settings carry the server\'s behaviours', async (t) => {
  if (!requireSecret(t)) return;
  const res = await s.client.request('query ConformanceClientSettings { meeting_clientSettings { clientSettingsJson } }', {},
    'ConformanceClientSettings');
  assert.equal(res.errors, undefined, JSON.stringify(res.errors));
  const pub = res.data.meeting_clientSettings[0].clientSettingsJson.public;
  assert.deepEqual(
    { announce: pub.chat.announcePresenterChangeInChat, timer: pub.timer.enabled, threshold: pub.app.remainingTimeThresholdInMinutes },
    { announce: false, timer: false, threshold: THRESHOLD_MINUTES },
  );
});

test('the meeting shows as ending soon by the server\'s threshold', async (t) => {
  if (!requireSecret(t)) return;
  const d = await s.client.waitFor('subscription ConformanceFlags { meeting { componentsFlags { showRemainingTime } } }',
    (x) => x.meeting?.[0]?.componentsFlags, { operationName: 'ConformanceFlags' });
  assert.equal(d.meeting[0].componentsFlags.showRemainingTime, true, `a 20-minute meeting is not within ${THRESHOLD_MINUTES} minutes of its end`);
});

test('a new presenter is not announced in the public chat', async (t) => {
  if (!requireSecret(t)) return;
  // The moderator who joins first becomes presenter; a message sent after it is in the chat after any announcement.
  await s.client.waitFor(USER_CURRENT, (d) => d.user_current?.[0]?.presenter === true, { operationName: 'userCurrentSubscription' });
  const marker = `behaviours ${Date.now()}`;
  const waiting = s.client.waitFor('subscription ConformancePublicChat { chat_message_public { message messageType } }',
    (d) => d.chat_message_public?.some((m) => m.message === marker), { operationName: 'ConformancePublicChat' });
  const res = await s.client.request(SEND, { chatMessageInMarkdownFormat: marker, chatId: PUBLIC_CHAT }, 'ConformanceSend');
  assert.equal(res.errors, undefined, JSON.stringify(res.errors));
  const types = (await waiting).chat_message_public.map((m) => m.messageType);
  assert.ok(!types.some((x) => /presenter/i.test(x || '')), `announced: ${types.join(', ')}`);
});
