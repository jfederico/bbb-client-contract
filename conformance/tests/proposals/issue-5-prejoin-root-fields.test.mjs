// Proposal: jfederico/bigbluebutton#5. Before joining, the middleware decides what to send to
// Hasura by the root fields an operation selects (user_current, plugin, __typename), not by its
// operation name. Stock BigBlueButton fails these by design: they describe the proposed behaviour.
// Run with `npm run test:proposals`. Needs the API secret.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { requireSecret, config } from '../../lib/env.mjs';
import { apiIndex, createMeeting, joinMeeting, endMeeting } from '../../lib/api.mjs';
import { GqlClient } from '../../lib/gql.mjs';

const JOIN = `mutation ProposalJoin($authToken: String!, $clientType: String!, $clientIsMobile: Boolean!) {
  userJoinMeeting(authToken: $authToken, clientType: $clientType, clientIsMobile: $clientIsMobile)
}`;
const s = {};

before(async () => {
  if (!config.hasSecret) return;
  const { data } = await apiIndex();
  s.wsUrl = data.graphqlWebsocketUrl.replace(/^http/, 'ws');
  s.meeting = await createMeeting();
  s.user = await joinMeeting(s.meeting.meetingID, { fullName: 'Proposal 1', role: 'MODERATOR' });
  s.client = new GqlClient(s.wsUrl, { cookie: s.user.cookie });
  const r = await s.client.connectAs(s.user.sessionToken);
  assert.equal(r.ok, true, `connection refused: ${JSON.stringify(r.error || r.closed)}`);
});

after(async () => {
  GqlClient.closeAll();
  if (s.meeting) await endMeeting(s.meeting.meetingID);
});

test('before joining, user_current is answered under a name html5 does not use', async (t) => {
  if (!requireSecret(t)) return;
  const d = await s.client.waitFor(
    'subscription ProposalUserCurrent { me: user_current { userId authToken joined } }',
    (x) => x.me?.[0]?.authToken,
    { operationName: 'ProposalUserCurrent', timeoutMs: 8000 });
  assert.equal(d.me[0].joined, false);
  s.authToken = d.me[0].authToken;
});

test('before joining, a query reading only plugin is answered under any name', async (t) => {
  if (!requireSecret(t)) return;
  const res = await s.client.request('query ProposalPlugins { plugin { name } }', {}, 'ProposalPlugins', 8000);
  assert.equal(res.errors, undefined, JSON.stringify(res.errors));
  assert.ok(Array.isArray(res.data?.plugin));
});

test('before joining, an operation reading another field is held, even under an allowlisted name, and answered after joining', async (t) => {
  if (!requireSecret(t)) return;
  if (!s.authToken) return t.skip('an earlier step failed');
  const users = [];
  s.client._send('subscription userCurrentSubscription { user { userId } }', {}, 'userCurrentSubscription', {
    onNext: (p) => users.push(p),
  });
  await new Promise((r) => setTimeout(r, 2000));
  assert.equal(users.length, 0, 'user was answered before joining');

  const j = await s.client.request(JOIN, { authToken: s.authToken, clientType: 'conformance', clientIsMobile: false }, 'ProposalJoin');
  assert.equal(j.errors, undefined, JSON.stringify(j.errors));
  const deadline = Date.now() + 10000;
  while (!users.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
  assert.ok(users.length > 0, 'the held subscription was not answered after joining');
  assert.ok(users[0].data?.user?.some((u) => u.userId === s.user.userId));
});
