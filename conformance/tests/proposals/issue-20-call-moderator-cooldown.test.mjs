// Proposal: jfederico/bigbluebutton#20. A user assigned to a breakout room calls the moderator at
// most once per cooldown: within it, breakoutRoomCallModerator posts nothing in the meeting's public
// chat. html5 waits 30 s between calls; stock BigBlueButton posts on every call, so the second test
// fails there by design.
//
// One meeting with two breakout rooms. Two viewers, both assigned to the first room, call from the
// parent meeting (the path html5 takes before joining the room); a moderator watches the chat.
// The server's cooldown is 30 s by default (akka-apps apps.breakoutCallModeratorCooldownSec); set
// BBB_CONFORMANCE_CALL_MODERATOR_COOLDOWN_SEC to match another. The last test waits it out.
// Run with `npm run test:proposals`. Needs the API secret.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { config, requireSecret } from '../../lib/env.mjs';
import { apiIndex, createMeeting, joinMeeting, endMeeting } from '../../lib/api.mjs';
import { GqlClient } from '../../lib/gql.mjs';

const COOLDOWN_MS = 1000 * Number(process.env.BBB_CONFORMANCE_CALL_MODERATOR_COOLDOWN_SEC || 30);
// How long to watch for a message that must not appear. On stock it appears within a second.
const NO_MESSAGE_WAIT_MS = 6000;
const CALL_MODERATOR_MSG = 'breakoutCallModeratorMsg';

const USER_CURRENT = `subscription userCurrentSubscription {
  user_current { userId authToken joined }
}`;
const JOIN = `mutation ConformanceUserJoin($authToken: String!, $clientType: String!, $clientIsMobile: Boolean!) {
  userJoinMeeting(authToken: $authToken, clientType: $clientType, clientIsMobile: $clientIsMobile)
}`;
const CREATE_ROOMS = `mutation ConformanceBreakoutCreate($rooms: [BreakoutRoom]!) {
  breakoutRoomCreate(record: false, captureNotes: false, captureSlides: false, durationInSeconds: 600,
    sendInviteToModerators: false, inheritLockSettings: false, rooms: $rooms)
}`;
const MY_ROOMS = 'subscription ConformanceMyRooms { breakoutRoom { breakoutRoomMeetingId sequence } }';
const CALL_MODERATOR = `mutation ConformanceCallModerator($breakoutRoomId: String!) {
  breakoutRoomCallModerator(breakoutRoomId: $breakoutRoomId)
}`;
const CHAT = 'subscription ConformanceChat { chat_message_public { messageType senderName createdAt } }';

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

/** How many call-moderator messages each sender has in the meeting's public chat. */
const bySender = (d) => (d.chat_message_public || []).filter((m) => m.messageType === CALL_MODERATOR_MSG)
  .reduce((n, m) => ({ ...n, [m.senderName]: (n[m.senderName] || 0) + 1 }), {});

/** The counts once `sender` has at least n messages, as the moderator sees them; null if not in time. */
function seen(sender, n, timeoutMs) {
  return s.moderator.waitFor(CHAT, (d) => (bySender(d)[sender] || 0) >= n, { operationName: 'ConformanceChat', timeoutMs })
    .then(bySender, () => null);
}

async function call(client) {
  const res = await client.request(CALL_MODERATOR, { breakoutRoomId: s.roomId }, 'ConformanceCallModerator');
  // The action only publishes the request; akka-apps decides whether a message is posted.
  assert.equal(res.errors, undefined, JSON.stringify(res.errors));
}

before(async () => {
  if (!config.hasSecret) return;
  s.wsUrl = (await apiIndex()).data.graphqlWebsocketUrl.replace(/^http/, 'ws');
  s.meeting = await createMeeting();
  const join = (fullName, role) => joinMeeting(s.meeting.meetingID, { fullName, role });
  const [mod, a, b] = await Promise.all([join('Moderator', 'MODERATOR'), join('Viewer A', 'VIEWER'), join('Viewer B', 'VIEWER')]);
  s.moderator = await connectAndJoin(mod);
  s.a = await connectAndJoin(a);
  s.b = await connectAndJoin(b);
  const room = (sequence, users) => ({ name: `Room ${sequence}`, shortName: `Room ${sequence}`, sequence, isDefaultName: true,
    freeJoin: false, captureNotesFilename: '', captureSlidesFilename: '', users,
    // Not in the declared BreakoutRoom input, but akka-apps refuses a room without them (html5 sends both).
    allPages: true, presId: '' });
  const res = await s.moderator.request(CREATE_ROOMS, { rooms: [room(1, [a.userId, b.userId]), room(2, [])] },
    'ConformanceBreakoutCreate');
  assert.equal(res.errors, undefined, JSON.stringify(res.errors));
  const mine = await s.a.waitFor(MY_ROOMS, (d) => d.breakoutRoom?.some((r) => r.breakoutRoomMeetingId),
    { operationName: 'ConformanceMyRooms', timeoutMs: 20000 });
  s.roomId = mine.breakoutRoom.find((r) => r.breakoutRoomMeetingId).breakoutRoomMeetingId;
});

after(async () => {
  GqlClient.closeAll();
  if (s.meeting) await endMeeting(s.meeting.meetingID).catch(() => {});
});

test('a call from a user assigned to a breakout room posts in the meeting\'s chat', async (t) => {
  if (!requireSecret(t)) return;
  s.firstCallAt = Date.now();
  await call(s.a);
  const counts = await seen('Viewer A', 1, 10000);
  assert.ok(counts, 'no call-moderator message was posted');
  s.aBefore = counts['Viewer A'];
});

test('a second call from the same user within the cooldown posts nothing', async (t) => {
  if (!requireSecret(t)) return;
  await call(s.a);
  const counts = await seen('Viewer A', s.aBefore + 1, NO_MESSAGE_WAIT_MS);
  assert.equal(counts, null, `the second call posted: ${JSON.stringify(counts)}`);
});

test('another user\'s call is not held by the first user\'s cooldown', async (t) => {
  if (!requireSecret(t)) return;
  await call(s.b);
  const counts = await seen('Viewer B', 1, 10000);
  assert.ok(counts, 'the other user\'s call posted nothing');
});

test('a call after the cooldown posts again', async (t) => {
  if (!requireSecret(t)) return;
  const wait = s.firstCallAt + COOLDOWN_MS + 1000 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  // Counted from what the chat held before this call, whatever the earlier tests left there.
  const before = (await seen('Viewer A', 1, 10000))['Viewer A'];
  await call(s.a);
  const counts = await seen('Viewer A', before + 1, 10000);
  assert.ok(counts, 'the call after the cooldown posted nothing');
});
