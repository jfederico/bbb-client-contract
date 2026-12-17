// Proposal: jfederico/bigbluebutton#31. What the server declares for each mutation (actions.graphql,
// read here by introspection) covers what its handler in bbb-graphql-actions checks: every argument
// the handler validates is declared, one it always requires as non-null (jfederico/bigbluebutton#34),
// one the handler checks as JSON not as a plain scalar (jfederico/bigbluebutton#37), and every
// mutation with a handler is declared at all. The handlers' checks come from mutations/catalogue.json. Mutations
// do not pass through Hasura (the middleware sends them to bbb-graphql-actions), so this is about
// what the server declares to clients, not what it accepts. Stock BigBlueButton fails these by
// design. Run with `npm run test:proposals`. Needs the API secret.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { requireSecret, config } from '../../lib/env.mjs';
import { apiIndex, createMeeting, joinMeeting, endMeeting } from '../../lib/api.mjs';
import { GqlClient } from '../../lib/gql.mjs';

const catalogue = JSON.parse(readFileSync(new URL('../../../mutations/catalogue.json', import.meta.url), 'utf8'));
const entries = Object.entries(catalogue.mutations).filter(([, m]) => m.handler);

const USER_CURRENT = 'subscription userCurrentSubscription { user_current { authToken joined } }';
const JOIN = `mutation ProposalJoin($authToken: String!, $clientType: String!, $clientIsMobile: Boolean!) {
  userJoinMeeting(authToken: $authToken, clientType: $clientType, clientIsMobile: $clientIsMobile)
}`;
const MUTATIONS = `query ProposalMutationArgs {
  __type(name: "mutation_root") { fields { name args { name type { kind name ofType { kind name } } } } }
}`;
const s = {};

before(async () => {
  if (!config.hasSecret) return;
  const { data } = await apiIndex();
  s.meeting = await createMeeting();
  const user = await joinMeeting(s.meeting.meetingID, { fullName: 'Proposal 31', role: 'MODERATOR' });
  const c = new GqlClient(data.graphqlWebsocketUrl.replace(/^http/, 'ws'), { cookie: user.cookie });
  const r = await c.connectAs(user.sessionToken);
  assert.equal(r.ok, true, `connection refused: ${JSON.stringify(r.error || r.closed)}`);
  const op = { operationName: 'userCurrentSubscription', timeoutMs: 15000 };
  const d = await c.waitFor(USER_CURRENT, (x) => x.user_current?.[0]?.authToken, op);
  const j = await c.request(JOIN, { authToken: d.user_current[0].authToken, clientType: 'conformance', clientIsMobile: false },
    'ProposalJoin');
  assert.equal(j.errors, undefined, JSON.stringify(j.errors));
  await c.waitFor(USER_CURRENT, (x) => x.user_current?.[0]?.joined === true, op);
  const res = await c.request(MUTATIONS, {}, 'ProposalMutationArgs');
  assert.equal(res.errors, undefined, JSON.stringify(res.errors));
  s.declared = Object.fromEntries(res.data.__type.fields.map((f) => [f.name, f.args]));
});

after(async () => {
  GqlClient.closeAll();
  if (s.meeting) await endMeeting(s.meeting.meetingID);
});

test('every mutation with a handler is declared', (t) => {
  if (!requireSecret(t)) return;
  const missing = entries.map(([name]) => name).filter((name) => !s.declared[name]);
  assert.deepEqual(missing, [], `not declared: ${missing.join(', ')}`);
});

test('every argument a handler validates is declared', (t) => {
  if (!requireSecret(t)) return;
  const missing = [];
  for (const [name, m] of entries) {
    const args = s.declared[name];
    if (!args) continue; // the test above reports it
    // Fields of an item of a list argument, or of a json argument's object, are not arguments.
    const nested = new Set(m.validatedNestedFields || []);
    for (const v of m.validatedInput.filter((x) => !x.in && !nested.has(x.name))) {
      if (!args.some((x) => x.name === v.name)) missing.push(`${name}(${v.name})`);
    }
  }
  assert.deepEqual([...new Set(missing)], [], `not declared: ${missing.join(', ')}`);
});

test('an argument the handler always requires is declared non-null', (t) => {
  if (!requireSecret(t)) return;
  const nullable = [];
  for (const [name, m] of entries) {
    const args = s.declared[name];
    if (!args) continue;
    const nested = new Set(m.validatedNestedFields || []);
    const top = m.validatedInput.filter((x) => !x.in && !nested.has(x.name));
    for (const argName of new Set(top.map((x) => x.name))) {
      // Required only when every check of it requires it: pollCreate's correctAnswer is required for a quiz only.
      if (!top.filter((x) => x.name === argName).every((x) => x.required)) continue;
      const a = args.find((x) => x.name === argName);
      if (a && a.type.kind !== 'NON_NULL') nullable.push(`${name}(${argName})`);
    }
  }
  assert.deepEqual(nullable, [], `required, declared nullable: ${nullable.join(', ')}`);
});

test('an argument the handler checks as JSON is not declared as a plain scalar', (t) => {
  if (!requireSecret(t)) return;
  // json, a list or an input object all carry an object; String, Int, Float or Boolean cannot.
  const SCALARS = new Set(['String', 'Int', 'Float', 'Boolean']);
  const named = (type) => (type.kind === 'NON_NULL' ? type.ofType : type);
  const wrong = [];
  for (const [name, m] of entries) {
    const args = s.declared[name];
    if (!args) continue;
    const nested = new Set(m.validatedNestedFields || []);
    for (const v of m.validatedInput.filter((x) => !x.in && !nested.has(x.name))) {
      if (!['json', 'jsonArray', 'objectArray'].includes(v.type)) continue;
      const a = args.find((x) => x.name === v.name);
      const type = a && named(a.type);
      if (type?.kind === 'SCALAR' && SCALARS.has(type.name)) wrong.push(`${name}(${v.name}): ${type.name}`);
    }
  }
  assert.deepEqual([...new Set(wrong)], [], `checked as JSON, declared as a scalar: ${wrong.join(', ')}`);
});
