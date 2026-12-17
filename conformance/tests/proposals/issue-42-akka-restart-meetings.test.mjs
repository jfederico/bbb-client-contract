// Proposal: jfederico/bigbluebutton#42. After akka-apps restarts, a meeting that was running ends
// everywhere, as a normal end would: bbb-web forgets it, so its meetingID can be created again, and
// its users are logged out. A create akka-apps missed while it was down takes effect when it is sent
// again. Stock BigBlueButton ends the meeting in akka-apps' database only (users not logged out),
// bbb-web keeps it, and every connection to it is refused with meeting_not_found
// (transport/session.md §3.6).
//
// Disruptive: it stops akka-apps, which ends every meeting on the server, then starts it again and
// waits until akka-apps knows new meetings. It runs only when BBB_CONFORMANCE_STOP_AKKA and
// BBB_CONFORMANCE_START_AKKA hold the shell commands that do this (for instance
// `sudo systemctl stop bbb-apps-akka` and `sudo systemctl start bbb-apps-akka`), so run it on a
// server nobody else uses. Run with `npm run test:proposals`. Needs the API secret.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { requireSecret, config } from '../../lib/env.mjs';
import { apiCall, apiIndex, createMeeting, joinMeeting, endMeeting } from '../../lib/api.mjs';
import { GqlClient } from '../../lib/gql.mjs';

const STOP = process.env.BBB_CONFORMANCE_STOP_AKKA;
const START = process.env.BBB_CONFORMANCE_START_AKKA;
const enabled = Boolean(config.hasSecret && STOP && START);
const USER_CURRENT = 'subscription userCurrentSubscription { user_current { authToken joined loggedOut } }';
const JOIN = `mutation ProposalJoin($authToken: String!, $clientType: String!, $clientIsMobile: Boolean!) {
  userJoinMeeting(authToken: $authToken, clientType: $clientType, clientIsMobile: $clientIsMobile)
}`;
const s = { meetingIDs: [] };

function requireAkkaControl(t) {
  if (!requireSecret(t)) return false;
  if (!STOP || !START) {
    t.skip('stops akka-apps: set BBB_CONFORMANCE_STOP_AKKA and BBB_CONFORMANCE_START_AKKA to run it');
    return false;
  }
  return true;
}

/** create with a meetingID of our own; resolves with the API answer. */
async function create(meetingID) {
  if (!s.meetingIDs.includes(meetingID)) s.meetingIDs.push(meetingID);
  return apiCall('create', { name: 'Proposal 42', meetingID, record: 'false' });
}

/** Join meetingID and connect; resolves with the connection's outcome. */
async function joinAndConnect(meetingID) {
  const user = await joinMeeting(meetingID, { fullName: 'Proposal 42', role: 'MODERATOR' });
  const c = new GqlClient(s.wsUrl, { cookie: user.cookie });
  const r = await c.connectAs(user.sessionToken);
  c.close();
  return r;
}

/** Whether akka-apps authorizes a connection for a meeting created now. */
async function akkaAppsKnowsNewMeetings() {
  const meeting = await createMeeting();
  try {
    const user = await joinMeeting(meeting.meetingID, { fullName: 'Proposal 42 readiness' });
    const c = new GqlClient(s.wsUrl, { cookie: user.cookie });
    const r = await c.connectAs(user.sessionToken, { retryMs: 3000 });
    c.close();
    return r.ok;
  } finally {
    await endMeeting(meeting.meetingID).catch(() => {});
  }
}

before(async () => {
  if (!enabled) return;
  const { data } = await apiIndex();
  s.wsUrl = data.graphqlWebsocketUrl.replace(/^http/, 'ws');

  // A meeting running when akka-apps stops, with a user in it whose connection stays open.
  s.running = `conformance-42-running-${randomUUID()}`;
  assert.equal((await create(s.running)).returncode, 'SUCCESS');
  const user = await joinMeeting(s.running, { fullName: 'Proposal 42', role: 'MODERATOR' });
  s.client = new GqlClient(s.wsUrl, { cookie: user.cookie });
  const r = await s.client.connectAs(user.sessionToken);
  assert.equal(r.ok, true, `connection refused before stopping akka-apps: ${JSON.stringify(r.error || r.closed)}`);
  const op = { operationName: 'userCurrentSubscription', timeoutMs: 15000 };
  const d = await s.client.waitFor(USER_CURRENT, (x) => x.user_current?.[0]?.authToken, op);
  const j = await s.client.request(JOIN, { authToken: d.user_current[0].authToken, clientType: 'conformance',
    clientIsMobile: false }, 'ProposalJoin');
  assert.equal(j.errors, undefined, JSON.stringify(j.errors));
  await s.client.waitFor(USER_CURRENT, (x) => x.user_current?.[0]?.joined === true, op);

  execSync(STOP, { stdio: 'inherit' });
  s.stopped = true;

  // A meeting created while akka-apps is down: bbb-web answers, akka-apps never gets the create.
  s.missed = `conformance-42-missed-${randomUUID()}`;
  assert.equal((await create(s.missed)).returncode, 'SUCCESS');

  execSync(START, { stdio: 'inherit' });
  const until = Date.now() + 180000;
  while (!(await akkaAppsKnowsNewMeetings().catch(() => false))) {
    if (Date.now() >= until) throw new Error('akka-apps does not know new meetings 180 s after starting it');
    await new Promise((res) => setTimeout(res, 3000));
  }
  s.started = true;
}, { timeout: 240000 });

after(async () => {
  GqlClient.closeAll();
  if (s.stopped && !s.started) execSync(START, { stdio: 'inherit' });
  for (const id of s.meetingIDs) await endMeeting(id).catch(() => {});
});

test('a meeting running when akka-apps stopped is ended in bbb-web', async (t) => {
  if (!requireAkkaControl(t)) return;
  // bbb-web learns of the end from akka-apps a moment after it starts.
  let info;
  for (const until = Date.now() + 15000; Date.now() < until;) {
    info = await apiCall('getMeetingInfo', { meetingID: s.running });
    if (info.returncode !== 'SUCCESS') break;
    await new Promise((res) => setTimeout(res, 1000));
  }
  assert.equal(info.messageKey, 'notFound', `getMeetingInfo: ${info.returncode} ${info.messageKey || ''}`);
});

test('its users are logged out, as in a normal end', async (t) => {
  if (!requireAkkaControl(t)) return;
  const d = await s.client.waitFor(USER_CURRENT, (x) => x.user_current?.[0]?.loggedOut === true,
    { operationName: 'userCurrentSubscription', timeoutMs: 15000 }).catch((e) => e);
  assert.ok(!(d instanceof Error), `user_current.loggedOut did not become true: ${d.message}`);
});

test('its meetingID can be created and joined again', async (t) => {
  if (!requireAkkaControl(t)) return;
  const c = await create(s.running);
  assert.equal(c.returncode, 'SUCCESS', `create failed: ${c.messageKey || ''}`);
  assert.notEqual(c.messageKey, 'duplicateWarning', 'create answered duplicateWarning: bbb-web still has the meeting');
  const r = await joinAndConnect(s.running);
  assert.equal(r.ok, true, `connection refused: ${JSON.stringify(r.error || r.closed)}`);
});

test('a create akka-apps missed while it was down takes effect when it is sent again', async (t) => {
  if (!requireAkkaControl(t)) return;
  assert.equal((await create(s.missed)).returncode, 'SUCCESS');
  const r = await joinAndConnect(s.missed);
  assert.equal(r.ok, true, `connection refused: ${JSON.stringify(r.error || r.closed)}`);
});
