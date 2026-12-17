// Proposal: jfederico/bigbluebutton#40. A connection refused at its init because akka-apps could not
// be asked (stopped or restarting) is closed with 1013 (Try Again Later), a code clients retry, with
// the messageId as the close reason and without the id "-1" message, which clients take as the end
// of the session. Stock BigBlueButton sends id "-1" with internal_error and closes with 4403, the
// code of a final refusal (transport/websocket.md §2.3).
//
// Disruptive: it stops akka-apps, which ends every meeting on the server, then starts it again and
// waits until akka-apps knows new meetings. It runs only when BBB_CONFORMANCE_STOP_AKKA and
// BBB_CONFORMANCE_START_AKKA hold the shell commands that do this (for instance
// `sudo systemctl stop bbb-apps-akka` and `sudo systemctl start bbb-apps-akka`), so run it on a
// server nobody else uses. Run with `npm run test:proposals`. Needs the API secret.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { requireSecret, config } from '../../lib/env.mjs';
import { apiIndex, createMeeting, joinMeeting, endMeeting } from '../../lib/api.mjs';
import { GqlClient } from '../../lib/gql.mjs';

const STOP = process.env.BBB_CONFORMANCE_STOP_AKKA;
const START = process.env.BBB_CONFORMANCE_START_AKKA;
const enabled = Boolean(config.hasSecret && STOP && START);
const s = {};

function requireAkkaControl(t) {
  if (!requireSecret(t)) return false;
  if (!STOP || !START) {
    t.skip('stops akka-apps: set BBB_CONFORMANCE_STOP_AKKA and BBB_CONFORMANCE_START_AKKA to run it');
    return false;
  }
  return true;
}

/** Whether akka-apps authorizes a connection for a meeting created now. */
async function akkaAppsKnowsNewMeetings() {
  const meeting = await createMeeting();
  try {
    const user = await joinMeeting(meeting.meetingID, { fullName: 'Proposal 40 readiness' });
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
  s.meeting = await createMeeting();
  s.user = await joinMeeting(s.meeting.meetingID, { fullName: 'Proposal 40', role: 'MODERATOR' });
  // Accepted while akka-apps runs, so the refusal below is for akka-apps being away, not the token.
  const c = new GqlClient(s.wsUrl, { cookie: s.user.cookie });
  const r = await c.connectAs(s.user.sessionToken);
  c.close();
  assert.equal(r.ok, true, `connection refused before stopping akka-apps: ${JSON.stringify(r.error || r.closed)}`);
  execSync(STOP, { stdio: 'inherit' });
  s.stopped = true;
});

after(async () => {
  GqlClient.closeAll();
  if (s.stopped) {
    execSync(START, { stdio: 'inherit' });
    const until = Date.now() + 180000;
    while (!(await akkaAppsKnowsNewMeetings().catch(() => false))) {
      if (Date.now() >= until) throw new Error('akka-apps does not know new meetings 180 s after starting it');
      await new Promise((res) => setTimeout(res, 3000));
    }
  }
  // akka-apps ended the meeting when it started; bbb-web still lists it until it is ended there.
  if (s.meeting) await endMeeting(s.meeting.meetingID).catch(() => {});
}, { timeout: 200000 });

test('a connection refused while akka-apps is away is closed with a code clients retry', async (t) => {
  if (!requireAkkaControl(t)) return;
  const c = new GqlClient(s.wsUrl, { cookie: s.user.cookie });
  const r = await c.connectAs(s.user.sessionToken, { retryMs: 0 });
  assert.equal(r.ok, false, 'accepted while akka-apps is stopped');
  assert.equal(r.error, null,
    `an id "-1" message was sent (${r.error?.messageId}): clients take it as the end of the session`);
  assert.equal(r.closed.code, 1013, `close code ${r.closed.code}, want 1013 (Try Again Later)`);
  assert.equal(r.closed.reason, 'internal_error');
});
