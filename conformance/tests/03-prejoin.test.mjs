// Before joining, the middleware holds what it does not allow: queries as well as subscriptions,
// with no reply, and answers them once the user joins. Holds under either pre-join rule (operation
// name upstream, root field with jfederico/bigbluebutton#5): `meeting` under a name html5 does not
// use is allowed by neither. Contract: transport/websocket.md, "Before the user has joined".
// Needs the API secret.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { requireSecret, config } from '../lib/env.mjs';
import { apiIndex, createMeeting, joinMeeting, endMeeting } from '../lib/api.mjs';
import { GqlClient } from '../lib/gql.mjs';

const JOIN = `mutation ConformanceJoin($authToken: String!, $clientType: String!, $clientIsMobile: Boolean!) {
  userJoinMeeting(authToken: $authToken, clientType: $clientType, clientIsMobile: $clientIsMobile)
}`;
const s = {};

before(async () => {
  if (!config.hasSecret) return;
  const { data } = await apiIndex();
  s.meeting = await createMeeting();
  s.user = await joinMeeting(s.meeting.meetingID, { fullName: 'Pre-join', role: 'MODERATOR' });
  s.client = new GqlClient(data.graphqlWebsocketUrl.replace(/^http/, 'ws'), { cookie: s.user.cookie });
  const r = await s.client.connectAs(s.user.sessionToken);
  assert.equal(r.ok, true, `connection refused: ${JSON.stringify(r.error || r.closed)}`);
});

after(async () => {
  GqlClient.closeAll();
  if (s.meeting) await endMeeting(s.meeting.meetingID);
});

test('before joining, a query the pre-join rule does not allow gets no reply, and is answered after joining', async (t) => {
  if (!requireSecret(t)) return;
  const replies = [];
  s.client._send('query ConformanceHeldQuery { meeting { name } }', {}, 'ConformanceHeldQuery', {
    onNext: (p) => replies.push(p),
    onError: (e) => replies.push({ error: e }),
  });
  await new Promise((r) => setTimeout(r, 2000));
  assert.equal(replies.length, 0, `answered before joining: ${JSON.stringify(replies)}`);

  const cur = await s.client.waitFor('subscription userCurrentSubscription { user_current { authToken joined } }',
    (d) => d.user_current?.[0]?.authToken, { operationName: 'userCurrentSubscription' });
  const j = await s.client.request(JOIN,
    { authToken: cur.user_current[0].authToken, clientType: 'conformance', clientIsMobile: false }, 'ConformanceJoin');
  assert.equal(j.errors, undefined, JSON.stringify(j.errors));
  const deadline = Date.now() + 10000;
  while (!replies.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
  assert.ok(replies.length > 0, 'the held query was not answered after joining');
  assert.ok(replies[0].data?.meeting?.length, JSON.stringify(replies[0]));
});
