// Proposal: jfederico/bigbluebutton#13. create takes the same client=<name> as join (#7), from the
// clients the server allows (allowedClientUrls); a join that names no client goes to the meeting's.
// Stock BigBlueButton fails these by design.
//
// Like issue-7-join-client.test.mjs, it expects the server to list a client:
//   allowedClientUrls=conformance=<server>/html5client/?client=conformance
// or BBB_CONFORMANCE_CLIENT=<name>=<url>. Run with `npm run test:proposals`. Needs the API secret.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { requireSecret, config } from '../../lib/env.mjs';
import { apiCall, joinMeeting, endMeeting } from '../../lib/api.mjs';

const origin = new URL(config.apiBase || 'http://localhost').origin;
const DEFAULT_CLIENT = `${origin}/html5client/`;
const [CLIENT_NAME, CLIENT_URL] = (() => {
  const spec = process.env.BBB_CONFORMANCE_CLIENT || `conformance=${origin}/html5client/?client=conformance`;
  const i = spec.indexOf('=');
  return [spec.slice(0, i), spec.slice(i + 1)];
})();
const withToken = (url, token) => `${url}${url.includes('?') ? '&' : '?'}sessionToken=${token}`;
// The join response is XML: its url escapes & as &amp;.
const xmlText = (v) => (v || '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const created = [];

async function create(extra = {}) {
  const meetingID = `conformance-${randomUUID()}`;
  const r = await apiCall('create', { name: 'Conformance test', meetingID, record: 'false', ...extra });
  if (r.returncode === 'SUCCESS') created.push(meetingID);
  return { meetingID, r };
}

after(async () => {
  for (const id of created) await endMeeting(id).catch(() => {});
});

test('a join that names no client goes to the client the meeting was created with', async (t) => {
  if (!requireSecret(t)) return;
  const { meetingID, r } = await create({ client: CLIENT_NAME });
  assert.equal(r.returncode, 'SUCCESS', r.body.slice(0, 200));
  const u = await joinMeeting(meetingID, { fullName: 'Meeting client' });
  assert.equal(xmlText(u.url), withToken(CLIENT_URL, u.sessionToken));
});

test('a join\'s own client still wins over the meeting\'s', async (t) => {
  if (!requireSecret(t)) return;
  const { meetingID } = await create({ client: CLIENT_NAME });
  const u = await joinMeeting(meetingID, { fullName: 'Own client', client: 'html5' });
  assert.equal(xmlText(u.url), withToken(DEFAULT_CLIENT, u.sessionToken));
});

test('a meeting created without client still sends joins to the default client', async (t) => {
  if (!requireSecret(t)) return;
  const { meetingID } = await create();
  const u = await joinMeeting(meetingID, { fullName: 'No client' });
  assert.equal(xmlText(u.url), withToken(DEFAULT_CLIENT, u.sessionToken));
});

test('create naming a client the server does not allow is refused with invalidClient', async (t) => {
  if (!requireSecret(t)) return;
  for (const client of ['not-allowed', 'https://example.com/client/']) {
    const { r } = await create({ client });
    assert.equal(r.returncode, 'FAILED', `${client}: ${r.body.slice(0, 200)}`);
    assert.equal(r.messageKey, 'invalidClient', client);
  }
});
