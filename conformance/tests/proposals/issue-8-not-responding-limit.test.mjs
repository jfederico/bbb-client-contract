// Proposal: jfederico/bigbluebutton#8. The server decides when a user is not responding from its
// own settings (akka-apps' connectionStatus), not from the html5 client's (public.stats), and gives
// html5 those values. Stock BigBlueButton fails these by design.
//
// The server's values must differ from html5's (interval 10000, rtt 500/1000/2000) for the test to
// tell them apart. By default it expects, in /etc/bigbluebutton/bbb-apps-akka.conf:
//   connectionStatus { heartbeatIntervalMs = 4000, rttWarningMs = 300, rttDangerMs = 600, rttCriticalMs = 900 }
// Set BBB_CONFORMANCE_CONNECTION_STATUS=<interval>,<warning>,<danger>,<critical> to use others.
// Run with `npm run test:proposals`. Needs the API secret.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { config, requireSecret } from '../../lib/env.mjs';
import { apiIndex, createMeeting, joinMeeting, endMeeting } from '../../lib/api.mjs';
import { GqlClient } from '../../lib/gql.mjs';

const [INTERVAL, WARNING, DANGER, CRITICAL] = (process.env.BBB_CONFORMANCE_CONNECTION_STATUS || '4000,300,600,900')
  .split(',').map(Number);
const LIMIT = INTERVAL + CRITICAL;

const USER_CURRENT = `subscription userCurrentSubscription {
  user_current { userId authToken joined }
}`;
const JOIN = `mutation ConformanceUserJoin($authToken: String!, $clientType: String!, $clientIsMobile: Boolean!) {
  userJoinMeeting(authToken: $authToken, clientType: $clientType, clientIsMobile: $clientIsMobile)
}`;
const ALIVE = `mutation ConformanceAlive($serverRequestId: String!, $clientSessionUUID: String!, $networkRttInMs: Float!) {
  userSetConnectionAlive(serverRequestId: $serverRequestId, clientSessionUUID: $clientSessionUUID, networkRttInMs: $networkRttInMs)
}`;
const REPORT = `subscription ConformanceConnectionStatus {
  user_connectionStatusReport { userId clientNotResponding currentStatus connectionAliveAt }
}`;

const s = {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

// One heartbeat, as transport/session.md §3.2 describes it, reporting networkRttInMs.
async function heartbeat(c, user, networkRttInMs) {
  const r = await fetch(`${config.origin}/bigbluebutton/rtt-check?session=${c.clientSessionUUID}`
    + `&user=${user.userId}&meeting=${user.meetingId}`);
  const res = await c.request(ALIVE, { serverRequestId: r.headers.get('x-request-id'), clientSessionUUID: c.clientSessionUUID, networkRttInMs },
    'ConformanceAlive');
  assert.equal(res.errors, undefined, JSON.stringify(res.errors));
}

const mine = (user) => (d) => d.user_connectionStatusReport?.find((u) => u.userId === user.userId);

before(async () => {
  if (!config.hasSecret) return;
  const { data } = await apiIndex();
  s.wsUrl = data.graphqlWebsocketUrl.replace(/^http/, 'ws');
  s.meeting = await createMeeting();
});

after(async () => {
  GqlClient.closeAll();
  if (s.meeting) await endMeeting(s.meeting.meetingID).catch(() => {});
});

test('the meeting\'s client settings carry the server\'s heartbeat interval and RTT levels', async (t) => {
  if (!requireSecret(t)) return;
  const user = await joinMeeting(s.meeting.meetingID, { fullName: 'Settings' });
  const c = await connectAndJoin(user);
  const res = await c.request('query ConformanceClientSettings { meeting_clientSettings { clientSettingsJson } }', {},
    'ConformanceClientSettings');
  assert.equal(res.errors, undefined, JSON.stringify(res.errors));
  const stats = res.data.meeting_clientSettings[0].clientSettingsJson.public.stats;
  assert.deepEqual({ interval: stats.interval, ...stats.rtt },
    { interval: INTERVAL, warning: WARNING, danger: DANGER, critical: CRITICAL });
  c.close();
});

test('a heartbeat\'s RTT is graded by the server\'s levels', async (t) => {
  if (!requireSecret(t)) return;
  const user = await joinMeeting(s.meeting.meetingID, { fullName: 'RTT' });
  const c = await connectAndJoin(user);
  // Above the server's critical level and at or below html5's danger level (1000): html5's levels
  // would say normal, warning or danger; the server's say critical.
  const rtt = CRITICAL + 1;
  assert.ok(rtt <= 1000, 'the server\'s critical level must be below html5\'s danger level (1000) for this check');
  await heartbeat(c, user, rtt);
  const row = mine(user)(await c.waitFor(REPORT, (d) => mine(user)(d)?.connectionAliveAt, { operationName: 'ConformanceConnectionStatus' }));
  assert.equal(row.currentStatus, 'critical');
  c.close();
});

test('a user with no heartbeat for the server\'s limit (interval + critical) is not responding', async (t) => {
  if (!requireSecret(t)) return;
  assert.ok(LIMIT + 2000 < 10000 + 2000, 'the server\'s limit must be shorter than html5\'s (12000 ms) for this check');
  const user = await joinMeeting(s.meeting.meetingID, { fullName: 'Silent' });
  const c = await connectAndJoin(user);
  await heartbeat(c, user, 10);
  const first = mine(user)(await c.waitFor(REPORT, (d) => mine(user)(d)?.connectionAliveAt, { operationName: 'ConformanceConnectionStatus' }));
  assert.equal(first.clientNotResponding, false, 'not responding right after a heartbeat');
  const since = Date.parse(first.connectionAliveAt);
  await sleep(Math.max(0, since + LIMIT + 2000 - Date.now()));
  // The report is a view: a new query reads it as of now.
  const res = await c.request('query ConformanceNotResponding { user_connectionStatusReport { userId clientNotResponding } }', {},
    'ConformanceNotResponding');
  assert.equal(res.errors, undefined, JSON.stringify(res.errors));
  assert.equal(mine(user)(res.data).clientNotResponding, true, `still responding ${LIMIT + 2000} ms after the last heartbeat`);
  c.close();
});
