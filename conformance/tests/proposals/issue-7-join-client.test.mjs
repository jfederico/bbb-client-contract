// Proposal: jfederico/bigbluebutton#7. A join may name the client its user goes to, from those the
// server allows (allowedClientUrls), with client=<name>. Stock BigBlueButton fails these by design;
// the first two pass everywhere and check that joins without the parameter are unchanged.
//
// The server must allow a client for the test. By default the test expects
//   allowedClientUrls=conformance=<server>/html5client/?client=conformance
// in /etc/bigbluebutton/bbb-web.properties; set BBB_CONFORMANCE_CLIENT=<name>=<url> to use another.
// BBB_CONFORMANCE_CLIENT_2=<name>=<url> names a second allowed client, which checks that each
// name gets its own URL, and that every layer in front of the server (an adapter, a proxy) allows
// the same names as the server. Without it that test is skipped.
// Run with `npm run test:proposals`. Needs the API secret.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { requireSecret, config } from '../../lib/env.mjs';
import { apiCall, createMeeting, joinMeeting, endMeeting } from '../../lib/api.mjs';

const origin = new URL(config.apiBase || 'http://localhost').origin;
const DEFAULT_CLIENT = `${origin}/html5client/`;
const clientSpec = (spec) => {
  if (!spec) return [];
  const i = spec.indexOf('=');
  return [spec.slice(0, i), spec.slice(i + 1)];
};
const [CLIENT_NAME, CLIENT_URL] = clientSpec(
  process.env.BBB_CONFORMANCE_CLIENT || `conformance=${origin}/html5client/?client=conformance`);
const [CLIENT2_NAME, CLIENT2_URL] = clientSpec(process.env.BBB_CONFORMANCE_CLIENT_2);
// The join response is XML: its url escapes & as &amp;.
const xmlText = (v) => (v || '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const withToken = (url, token) => `${url}${url.includes('?') ? '&' : '?'}sessionToken=${token}`;
const s = {};

before(async () => {
  if (!config.hasSecret) return;
  s.meeting = await createMeeting();
});

after(async () => {
  if (s.meeting) await endMeeting(s.meeting.meetingID);
});

test('a join without client still goes to the default client', async (t) => {
  if (!requireSecret(t)) return;
  const u = await joinMeeting(s.meeting.meetingID, { fullName: 'No client' });
  assert.equal(xmlText(u.url), withToken(DEFAULT_CLIENT, u.sessionToken));
});

test('client=html5 is the default client', async (t) => {
  if (!requireSecret(t)) return;
  const u = await joinMeeting(s.meeting.meetingID, { fullName: 'html5', client: 'html5' });
  assert.equal(xmlText(u.url), withToken(DEFAULT_CLIENT, u.sessionToken));
});

test('a join naming an allowed client gets that client URL, with the same query parameters', async (t) => {
  if (!requireSecret(t)) return;
  const u = await joinMeeting(s.meeting.meetingID, { fullName: 'Allowed client', client: CLIENT_NAME });
  assert.equal(xmlText(u.url), withToken(CLIENT_URL, u.sessionToken));
});

test('a second allowed client gets its own URL, not the first one\'s', async (t) => {
  if (!requireSecret(t)) return;
  if (!CLIENT2_NAME) return t.skip('set BBB_CONFORMANCE_CLIENT_2=<name>=<url> to check a second client');
  assert.notEqual(CLIENT2_NAME, CLIENT_NAME, 'BBB_CONFORMANCE_CLIENT_2 must name another client');
  const u = await joinMeeting(s.meeting.meetingID, { fullName: 'Second client', client: CLIENT2_NAME });
  assert.equal(xmlText(u.url), withToken(CLIENT2_URL, u.sessionToken));
});

test('with redirect=true, the join redirects to the allowed client', async (t) => {
  if (!requireSecret(t)) return;
  const r = await apiCall('join', { meetingID: s.meeting.meetingID, fullName: 'Redirected', role: 'VIEWER',
    client: CLIENT_NAME, redirect: 'true' });
  assert.equal(r.status, 302);
  assert.match(r.location || '', new RegExp(`^${CLIENT_URL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[?&]sessionToken=\\w+$`));
});

test('a join naming a client the server does not allow is refused with invalidClient', async (t) => {
  if (!requireSecret(t)) return;
  for (const client of ['not-allowed', 'https://example.com/client/']) {
    const r = await apiCall('join', { meetingID: s.meeting.meetingID, fullName: 'Refused', role: 'VIEWER',
      client, redirect: 'false' });
    assert.equal(r.returncode, 'FAILED', `${client}: ${r.body.slice(0, 200)}`);
    assert.equal(r.messageKey, 'invalidClient', client);
  }
});
