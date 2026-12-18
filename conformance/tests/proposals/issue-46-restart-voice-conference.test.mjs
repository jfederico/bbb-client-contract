// Proposal: jfederico/bigbluebutton#46. When akka-apps restarts, a meeting that was running is ended
// (jfederico/bigbluebutton#42) together with its voice conference: callers in its FreeSWITCH
// conference are hung up, as in a normal end. This matters for meetings on
// audioBridge=bbb-webrtc-sfu; on the default LiveKit bridge, bbb-webrtc-sfu already deletes the room
// when the meeting ends. Stock BigBlueButton, and the fork with #42 only, leave the conference running.
//
// Disruptive, like the #42 test: it stops and starts akka-apps (BBB_CONFORMANCE_STOP_AKKA,
// BBB_CONFORMANCE_START_AKKA). It also needs two shell commands on the server's FreeSWITCH, where
// {voiceConf} stands for the conference:
//   BBB_CONFORMANCE_VOICE_CALL     puts a caller in the conference
//   BBB_CONFORMANCE_VOICE_MEMBERS  prints how many members it has (an error or no output means none)
// For instance, with fs_cli (mod_loopback loaded: `fs_cli -x "load mod_loopback"`):
// `fs_cli -x "originate loopback/echo/default/inline &conference({voiceConf})"` and
// `fs_cli -x "conference {voiceConf} list count"`. BBB_CONFORMANCE_VOICE_HANGUP, if set, hangs up what
// is left after the test (`fs_cli -x "conference {voiceConf} hup all"`). Run with `npm run test:proposals`. Needs the API secret.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { requireSecret, config } from '../../lib/env.mjs';
import { apiCall, apiIndex, createMeeting, joinMeeting, endMeeting } from '../../lib/api.mjs';
import { GqlClient } from '../../lib/gql.mjs';

const STOP = process.env.BBB_CONFORMANCE_STOP_AKKA;
const START = process.env.BBB_CONFORMANCE_START_AKKA;
const CALL = process.env.BBB_CONFORMANCE_VOICE_CALL;
const MEMBERS = process.env.BBB_CONFORMANCE_VOICE_MEMBERS;
const enabled = Boolean(config.hasSecret && STOP && START && CALL && MEMBERS);
const s = { meetingIDs: [] };

function requireControl(t) {
  if (!requireSecret(t)) return false;
  if (!enabled) {
    t.skip('stops akka-apps and calls into FreeSWITCH: set BBB_CONFORMANCE_STOP_AKKA, BBB_CONFORMANCE_START_AKKA, '
      + 'BBB_CONFORMANCE_VOICE_CALL and BBB_CONFORMANCE_VOICE_MEMBERS to run it');
    return false;
  }
  return true;
}

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const withConf = (cmd) => cmd.replaceAll('{voiceConf}', s.voiceConf);

/** How many members the meeting's FreeSWITCH conference has; 0 when it does not exist. */
function members() {
  let out;
  try {
    out = execSync(withConf(MEMBERS), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return 0;
  }
  const n = Number.parseInt(out.trim(), 10);
  return Number.isNaN(n) ? 0 : n;
}

/** Polls members() until pred holds or ms pass; resolves with the last count. */
async function membersUntil(pred, ms) {
  const until = Date.now() + ms;
  let n = members();
  while (!pred(n) && Date.now() < until) {
    await sleep(1000);
    n = members();
  }
  return n;
}

/** Whether akka-apps authorizes a connection for a meeting created now. */
async function akkaAppsKnowsNewMeetings() {
  const meeting = await createMeeting();
  try {
    const user = await joinMeeting(meeting.meetingID, { fullName: 'Proposal 46 readiness' });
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

  // A meeting on the FreeSWITCH bridge, with a caller in its voice conference.
  s.meetingID = `conformance-46-${randomUUID()}`;
  s.meetingIDs.push(s.meetingID);
  const c = await apiCall('create', { name: 'Proposal 46', meetingID: s.meetingID, record: 'false',
    audioBridge: 'bbb-webrtc-sfu' });
  assert.equal(c.returncode, 'SUCCESS', `create failed: ${c.messageKey || c.status}`);
  s.voiceConf = c.field('voiceBridge');
  assert.match(s.voiceConf || '', /^\d+$/, 'create did not give a voiceBridge');
  // Only a meeting akka-apps knows is ended at its restart: make sure the create reached it.
  const user = await joinMeeting(s.meetingID, { fullName: 'Proposal 46', role: 'MODERATOR' });
  const probe = new GqlClient(s.wsUrl, { cookie: user.cookie });
  const r = await probe.connectAs(user.sessionToken, { retryMs: 3000 });
  probe.close();
  assert.equal(r.ok, true, `akka-apps does not know the meeting: ${JSON.stringify(r.error || r.closed)}`);
  execSync(withConf(CALL), { stdio: 'ignore' });
  s.before = await membersUntil((n) => n > 0, 15000);
  if (s.before === 0) return;

  execSync(STOP, { stdio: 'inherit' });
  s.stopped = true;
  execSync(START, { stdio: 'inherit' });
  const until = Date.now() + 180000;
  while (!(await akkaAppsKnowsNewMeetings().catch(() => false))) {
    if (Date.now() >= until) throw new Error('akka-apps does not know new meetings 180 s after starting it');
    await sleep(3000);
  }
  s.started = true;
}, { timeout: 240000 });

after(async () => {
  GqlClient.closeAll();
  if (s.stopped && !s.started) execSync(START, { stdio: 'inherit' });
  for (const id of s.meetingIDs) await endMeeting(id).catch(() => {});
  if (s.voiceConf && MEMBERS && members() > 0 && process.env.BBB_CONFORMANCE_VOICE_HANGUP) {
    execSync(withConf(process.env.BBB_CONFORMANCE_VOICE_HANGUP), { stdio: 'ignore' });
  }
});

test('the voice conference of a meeting running when akka-apps stopped is ended', { timeout: 30000 }, async (t) => {
  if (!requireControl(t)) return;
  assert.ok(s.before > 0, 'the caller did not reach the conference before stopping akka-apps (check BBB_CONFORMANCE_VOICE_CALL)');
  const n = await membersUntil((x) => x === 0, 15000);
  assert.equal(n, 0, `the conference still has ${n} member(s) 15 s after akka-apps knows new meetings`);
});
