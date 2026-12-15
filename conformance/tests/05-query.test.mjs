// The query language over the schema (query/): filters, sorting, paging, distinct_on, aggregates
// and streams, as Hasura generates them for the client role. Needs the API secret: creates a meeting
// with a moderator and two viewers, and queries them.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { config, requireSecret } from '../lib/env.mjs';
import { apiIndex, createMeeting, joinMeeting, endMeeting } from '../lib/api.mjs';
import { GqlClient } from '../lib/gql.mjs';

const PUBLIC_CHAT = 'MAIN-PUBLIC-GROUP-CHAT';
const USER_CURRENT = `subscription userCurrentSubscription {
  user_current { userId authToken joined }
}`;
const JOIN = `mutation ConformanceUserJoin($authToken: String!, $clientType: String!, $clientIsMobile: Boolean!) {
  userJoinMeeting(authToken: $authToken, clientType: $clientType, clientIsMobile: $clientIsMobile)
}`;
const SEND = `mutation ConformanceSend($chatMessageInMarkdownFormat: String!, $chatId: String!) {
  chatSendMessage(chatMessageInMarkdownFormat: $chatMessageInMarkdownFormat, chatId: $chatId)
}`;
const NAMES = ['Query Moderator', 'Query Viewer A', 'Query Viewer B'];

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

/** Run a query as the moderator; fail on errors. */
async function query(doc, name, variables = {}) {
  const res = await s.mod.request(doc, variables, name);
  assert.equal(res.errors, undefined, JSON.stringify(res.errors));
  return res.data;
}

before(async () => {
  if (!config.hasSecret) return;
  s.wsUrl = (await apiIndex()).data.graphqlWebsocketUrl.replace(/^http/, 'ws');
  s.meeting = await createMeeting();
  const join = (fullName, role) => joinMeeting(s.meeting.meetingID, { fullName, role });
  const [mod, a, b] = await Promise.all([join(NAMES[0], 'MODERATOR'), join(NAMES[1], 'VIEWER'), join(NAMES[2], 'VIEWER')]);
  s.mod = await connectAndJoin(mod);
  s.a = await connectAndJoin(a);
  await connectAndJoin(b);
});

after(async () => {
  GqlClient.closeAll();
  if (s.meeting) await endMeeting(s.meeting.meetingID).catch(() => {});
});

test('where: _eq, _in, _neq, _like, _and, _or, _not narrow the rows', async (t) => {
  if (!requireSecret(t)) return;
  const d = await query(`query ConformanceWhere($names: [String!]) {
    eq: user(where: { isModerator: { _eq: false } }) { name }
    inList: user(where: { name: { _in: $names } }) { name }
    neq: user(where: { role: { _neq: "MODERATOR" } }) { name }
    like: user(where: { name: { _like: "% Viewer %" } }) { name }
    both: user(where: { _and: [{ isModerator: { _eq: false } }, { name: { _eq: "${NAMES[1]}" } }] }) { name }
    either: user(where: { _or: [{ name: { _eq: "${NAMES[0]}" } }, { name: { _eq: "${NAMES[2]}" } }] }) { name }
    not: user(where: { _not: { isModerator: { _eq: true } } }) { name }
  }`, 'ConformanceWhere', { names: [NAMES[0], NAMES[2]] });
  const names = (rows) => rows.map((u) => u.name).sort();
  assert.deepEqual(names(d.eq), [NAMES[1], NAMES[2]]);
  assert.deepEqual(names(d.inList), [NAMES[0], NAMES[2]]);
  assert.deepEqual(names(d.neq), [NAMES[1], NAMES[2]]);
  assert.deepEqual(names(d.like), [NAMES[1], NAMES[2]]);
  assert.deepEqual(names(d.both), [NAMES[1]]);
  assert.deepEqual(names(d.either), [NAMES[0], NAMES[2]]);
  assert.deepEqual(names(d.not), [NAMES[1], NAMES[2]]);
});

test('order_by, limit and offset page the rows in order', async (t) => {
  if (!requireSecret(t)) return;
  const d = await query(`query ConformancePage {
    asc: user(order_by: { name: asc }) { name }
    desc: user(order_by: [{ isModerator: desc }, { name: desc }]) { name }
    page: user(order_by: { name: asc }, limit: 1, offset: 1) { name }
  }`, 'ConformancePage');
  assert.deepEqual(d.asc.map((u) => u.name), [...NAMES].sort());
  assert.deepEqual(d.desc.map((u) => u.name), [NAMES[0], NAMES[2], NAMES[1]]);
  assert.deepEqual(d.page.map((u) => u.name), [[...NAMES].sort()[1]]);
});

test('distinct_on keeps the first row of each value, in order_by order', async (t) => {
  if (!requireSecret(t)) return;
  const d = await query(`query ConformanceDistinct {
    user(distinct_on: role, order_by: [{ role: asc }, { name: desc }]) { role name }
  }`, 'ConformanceDistinct');
  assert.deepEqual(d.user.map((u) => [u.role, u.name]), [['MODERATOR', NAMES[0]], ['VIEWER', NAMES[2]]]);
});

test('_aggregate counts rows, with columns and distinct, and a relationship aggregate filters', async (t) => {
  if (!requireSecret(t)) return;
  const d = await query(`query ConformanceAggregate {
    all: user_aggregate { aggregate { count } }
    viewers: user_aggregate(where: { isModerator: { _eq: false } }) { aggregate { count } nodes { name } }
    roles: user_aggregate { aggregate { count(columns: role, distinct: true) } }
    noCamera: user(where: { cameras_aggregate: { count: { predicate: { _eq: 0 } } } }) { name }
  }`, 'ConformanceAggregate');
  assert.equal(d.all.aggregate.count, 3);
  assert.equal(d.viewers.aggregate.count, 2);
  assert.equal(d.viewers.nodes.length, 2);
  assert.equal(d.roles.aggregate.count, 2);
  assert.equal(d.noCamera.length, 3);
});

test('_stream sends rows after the cursor, in batches, as a subscription', async (t) => {
  if (!requireSecret(t)) return;
  const text = `query stream ${Date.now()}`;
  const since = new Date(Date.now() - 1000).toISOString();
  const waiting = s.mod.waitFor(`subscription ConformanceChatStream($since: timestamptz!) {
    chat_message_public_stream(batch_size: 10, cursor: { initial_value: { createdAt: $since }, ordering: ASC }) {
      message createdAt
    }
  }`, (d) => d.chat_message_public_stream?.some((m) => m.message === text), { operationName: 'ConformanceChatStream', variables: { since } });
  await new Promise((r) => setTimeout(r, 500));
  const res = await s.a.request(SEND, { chatMessageInMarkdownFormat: text, chatId: PUBLIC_CHAT }, 'ConformanceSend');
  assert.equal(res.errors, undefined, JSON.stringify(res.errors));
  const rows = (await waiting).chat_message_public_stream;
  assert.ok(rows.every((m) => Date.parse(m.createdAt) > Date.parse(since)), 'a row from before the cursor');
});

test('what the query language does not offer is refused', async (t) => {
  if (!requireSecret(t)) return;
  const refused = async (doc, name, pattern) => {
    const res = await s.mod.request(doc, {}, name);
    assert.ok(res.errors, `${name} was answered`);
    assert.match(JSON.stringify(res.errors), pattern);
  };
  await refused('query ConformanceBadOperator { user(where: { isModerator: { _like: "x" } }) { name } }',
    'ConformanceBadOperator', /_like/);
  await refused('query ConformanceStreamQuery { user_stream(batch_size: 1, cursor: { initial_value: { name: "" } }) { name } }',
    'ConformanceStreamQuery', /user_stream/);
  await refused('query ConformanceNoAggregate { caption_activeLocales_aggregate { aggregate { count } } }',
    'ConformanceNoAggregate', /caption_activeLocales_aggregate/);
});
