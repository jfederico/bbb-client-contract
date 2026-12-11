// Proposal: jfederico/bigbluebutton#19. A user answers only their own unmute request:
// userUnmuteRequestAnswer naming another user is refused, so it cannot clear that user's pending
// request. Stock BigBlueButton accepts it and clears the other user's request.
//
// A pending request needs a muted user in the voice conference, which this suite does not join,
// so the test checks the mutation's answer: refused for another user, accepted for oneself.
// akka-apps also ignores an answer naming another user; that check is not reached here.
// Run with `npm run test:proposals`. Needs the API secret.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { config, requireSecret } from '../../lib/env.mjs';
import { apiIndex, createMeeting, joinMeeting, endMeeting } from '../../lib/api.mjs';
import { GqlClient } from '../../lib/gql.mjs';

const USER_CURRENT = `subscription userCurrentSubscription {
  user_current { userId authToken joined }
}`;
const JOIN = `mutation ConformanceUserJoin($authToken: String!, $clientType: String!, $clientIsMobile: Boolean!) {
  userJoinMeeting(authToken: $authToken, clientType: $clientType, clientIsMobile: $clientIsMobile)
}`;
const ANSWER = `mutation ConformanceUnmuteAnswer($userId: String!) {
  userUnmuteRequestAnswer(userId: $userId)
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
  s.meeting = await createMeeting();
  const moderator = await joinMeeting(s.meeting.meetingID, { fullName: 'Moderator', role: 'MODERATOR' });
  const viewer = await joinMeeting(s.meeting.meetingID, { fullName: 'Viewer' });
  s.moderatorId = moderator.userId;
  s.viewerId = viewer.userId;
  await connectAndJoin(moderator);
  s.viewer = await connectAndJoin(viewer);
});

after(async () => {
  GqlClient.closeAll();
  if (s.meeting) await endMeeting(s.meeting.meetingID).catch(() => {});
});

test('answering another user\'s unmute request is refused', async (t) => {
  if (!requireSecret(t)) return;
  const res = await s.viewer.request(ANSWER, { userId: s.moderatorId }, 'ConformanceUnmuteAnswer');
  assert.ok(res.errors?.length, 'the answer for another user was accepted');
});

test('answering one\'s own unmute request is accepted', async (t) => {
  if (!requireSecret(t)) return;
  const res = await s.viewer.request(ANSWER, { userId: s.viewerId }, 'ConformanceUnmuteAnswer');
  assert.equal(res.errors, undefined, JSON.stringify(res.errors));
});
