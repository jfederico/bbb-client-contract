// Proposal: jfederico/bigbluebutton#44. How long a user whose last connection closed stays in the
// meeting, so that reconnecting resumes the session without joining again, is a server setting
// (akka-apps `apps.disconnectedUserGraceSec`) rather than 10 s fixed in the code. Stock BigBlueButton
// removes the user 10 to 20 s after the close (transport/session.md §3.4).
//
// Needs `apps.disconnectedUserGraceSec = 30` in akka-apps' settings (/etc/bigbluebutton/bbb-apps-akka.conf),
// or BBB_CONFORMANCE_DISCONNECT_GRACE_SEC set to the value there (at least 30). It reconnects 25 s after
// closing: past stock's 20 s, within the setting. Run with `npm run test:proposals`. Needs the API secret.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { config, requireSecret } from '../../lib/env.mjs';
import { apiIndex, createMeeting, joinMeeting, endMeeting } from '../../lib/api.mjs';
import { GqlClient } from '../../lib/gql.mjs';

const GRACE_SEC = Number(process.env.BBB_CONFORMANCE_DISCONNECT_GRACE_SEC || 30);
const RECONNECT_AFTER_MS = 25000;
const USER_CURRENT = 'subscription userCurrentSubscription { user_current { authToken joined } }';
const JOIN = `mutation ProposalJoin($authToken: String!, $clientType: String!, $clientIsMobile: Boolean!) {
  userJoinMeeting(authToken: $authToken, clientType: $clientType, clientIsMobile: $clientIsMobile)
}`;
const op = { operationName: 'userCurrentSubscription', timeoutMs: 15000 };
const s = {};

before(async () => {
  if (!config.hasSecret) return;
  const { data } = await apiIndex();
  s.wsUrl = data.graphqlWebsocketUrl.replace(/^http/, 'ws');
  s.meeting = await createMeeting();
  // A moderator stays connected, so the meeting does not end when the user below leaves.
  const mod = await joinMeeting(s.meeting.meetingID, { fullName: 'Proposal 44 moderator', role: 'MODERATOR' });
  s.mod = new GqlClient(s.wsUrl, { cookie: mod.cookie });
  assert.equal((await s.mod.connectAs(mod.sessionToken)).ok, true);
  const md = await s.mod.waitFor(USER_CURRENT, (x) => x.user_current?.[0]?.authToken, op);
  await s.mod.request(JOIN, { authToken: md.user_current[0].authToken, clientType: 'conformance', clientIsMobile: false },
    'ProposalJoin');
  s.user = await joinMeeting(s.meeting.meetingID, { fullName: 'Proposal 44' });
});

after(async () => {
  GqlClient.closeAll();
  if (s.meeting) await endMeeting(s.meeting.meetingID);
});

test(`a user who reconnects 25 s after the close resumes the session (grace ${GRACE_SEC} s)`, { timeout: 60000 },
  async (t) => {
    if (!requireSecret(t)) return;
    assert.ok(GRACE_SEC * 1000 > RECONNECT_AFTER_MS + 2000, 'BBB_CONFORMANCE_DISCONNECT_GRACE_SEC must be at least 30');
    const first = new GqlClient(s.wsUrl, { cookie: s.user.cookie });
    assert.equal((await first.connectAs(s.user.sessionToken)).ok, true);
    const d = await first.waitFor(USER_CURRENT, (x) => x.user_current?.[0]?.authToken, op);
    const j = await first.request(JOIN, { authToken: d.user_current[0].authToken, clientType: 'conformance',
      clientIsMobile: false }, 'ProposalJoin');
    assert.equal(j.errors, undefined, JSON.stringify(j.errors));
    await first.waitFor(USER_CURRENT, (x) => x.user_current?.[0]?.joined === true, op);
    first.close();

    await new Promise((res) => setTimeout(res, RECONNECT_AFTER_MS));

    const again = new GqlClient(s.wsUrl, { cookie: s.user.cookie });
    const r = await again.connectAs(s.user.sessionToken, { uuid: first.clientSessionUUID });
    assert.equal(r.ok, true, `reconnection refused: ${JSON.stringify(r.error || r.closed)}`);
    const now = await again.waitFor(USER_CURRENT, (x) => x.user_current?.length > 0, op);
    assert.equal(now.user_current[0].joined, true,
      'the user was removed from the meeting: joined is false, so the client has to join again');
  });
