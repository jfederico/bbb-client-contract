// Reads the query language Hasura generates for the client role from a live server, and writes
// ../query/introspected.json for tools/gen_query.py: the comparison operators of each scalar, the
// sort and cursor enums, the arguments of plain, _aggregate and _stream root fields, the aggregate
// functions, and for every contract type the fields of its filter (_bool_exp) and sort (_order_by)
// inputs and its selectable columns (_select_column). gen_query.py checks the generated rules
// against them. The client role is the same for moderators and viewers, so one user is enough.
// Usage: node tools/introspect-grammar.mjs [--build <commit or version of the server's packages>]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { apiIndex, createMeeting, joinMeeting, endMeeting } from '../lib/api.mjs';
import { GqlClient } from '../lib/gql.mjs';
import { config } from '../lib/env.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const build = process.argv.includes('--build') ? process.argv[process.argv.indexOf('--build') + 1] : null;
if (!config.hasSecret) {
  console.error(`needs the API secret in ${config.envPath}`);
  process.exit(2);
}
const schema = JSON.parse(readFileSync(root + 'schema/client-schema.json', 'utf8')).types;
const SCALARS = [...new Set(Object.values(schema).flatMap((t) => t.fields.map((f) => (f.liveType || f.type).replace(/[[\]!]/g, ''))))]
  .filter((x) => /^[A-Za-z_]\w*$/.test(x) && x !== 'unknown').sort();
const SAMPLE = 'user'; // has columns, object and array relationships, and a root _aggregate

const USER_CURRENT = 'subscription userCurrentSubscription { user_current { authToken joined } }';
const JOIN = `mutation GrammarJoin($authToken: String!, $clientType: String!, $clientIsMobile: Boolean!) {
  userJoinMeeting(authToken: $authToken, clientType: $clientType, clientIsMobile: $clientIsMobile)
}`;
// Each document stays within the middleware's depth limit of 6, the operation counted as a level.
const INPUT = `query GrammarInput($name: String!) {
  __type(name: $name) { kind inputFields { name type { kind name ofType { kind name ofType { kind name } } } } enumValues { name } }
}`;
const FIELDS = `query GrammarFields($name: String!) {
  __type(name: $name) { fields { name args { name type { kind name ofType { kind name } } } } }
}`;
const sdl = (t) => (!t ? '…' : t.kind === 'NON_NULL' ? `${sdl(t.ofType)}!` : t.kind === 'LIST' ? `[${sdl(t.ofType)}]` : t.name || '…');

const { data: index } = await apiIndex();
const meeting = await createMeeting();
const user = await joinMeeting(meeting.meetingID, { fullName: 'Introspect grammar', role: 'MODERATOR' });
const c = new GqlClient(index.graphqlWebsocketUrl.replace(/^http/, 'ws'), { cookie: user.cookie });

async function ask(query, name, op) {
  const r = await c.request(query, { name }, op);
  if (r.errors) throw new Error(`${name}: ${JSON.stringify(r.errors)}`);
  await new Promise((s) => setTimeout(s, 350)); // stays under 200 queries a minute
  return r.data.__type;
}
async function input(name) {
  const t = await ask(INPUT, name, 'GrammarInput');
  if (!t) return null;
  if (t.kind === 'ENUM') return t.enumValues.map((e) => e.name);
  return Object.fromEntries(t.inputFields.map((f) => [f.name, sdl(f.type)]));
}
async function args(type, wanted) {
  const t = await ask(FIELDS, type, 'GrammarFields');
  return Object.fromEntries(t.fields.filter((f) => wanted.includes(f.name))
    .map((f) => [f.name, Object.fromEntries(f.args.map((a) => [a.name, sdl(a.type)]))]));
}

try {
  const r = await c.connectAs(user.sessionToken);
  if (!r.ok) throw new Error(`connection refused: ${JSON.stringify(r.error || r.closed)}`);
  const op = { operationName: 'userCurrentSubscription', timeoutMs: 15000 };
  const d = await c.waitFor(USER_CURRENT, (x) => x.user_current?.[0]?.authToken, op);
  const j = await c.request(JOIN, { authToken: d.user_current[0].authToken, clientType: 'conformance', clientIsMobile: false }, 'GrammarJoin');
  if (j.errors) throw new Error(`userJoinMeeting: ${JSON.stringify(j.errors)}`);
  await c.waitFor(USER_CURRENT, (x) => x.user_current?.[0]?.joined, op);

  const comparison = {};
  for (const s of SCALARS) comparison[s] = await input(`${s}_comparison_exp`);
  const enums = { order_by: await input('order_by'), cursor_ordering: await input('cursor_ordering') };
  const rootArgs = {
    query: await args('query_root', [SAMPLE, `${SAMPLE}_aggregate`]),
    subscription: await args('subscription_root', [SAMPLE, `${SAMPLE}_aggregate`, `${SAMPLE}_stream`]),
  };
  const aggregate = await args(`${SAMPLE}_aggregate_fields`, ['count', 'avg', 'max', 'min', 'stddev', 'stddev_pop', 'stddev_samp',
    'sum', 'var_pop', 'var_samp', 'variance']);
  const stream = { cursor: await input(`${SAMPLE}_stream_cursor_input`) };
  const relAggregate = {};
  for (const rel of schema[SAMPLE].relationships.filter((x) => x.kind === 'array')) {
    const bool = await input(`${rel.target}_aggregate_bool_exp`);
    relAggregate[rel.target] = { bool_exp: bool, order_by: await input(`${rel.target}_aggregate_order_by`) };
    if (bool?.count) relAggregate[rel.target].count = await input(bool.count.replace(/[[\]!]/g, ''));
  }
  const types = {};
  for (const t of Object.keys(schema).sort()) {
    types[t] = {
      bool_exp: await input(`${t}_bool_exp`),
      order_by: await input(`${t}_order_by`),
      select_column: await input(`${t}_select_column`),
      stream_cursor_value: await input(`${t}_stream_cursor_value_input`),
    };
    process.stdout.write('.');
  }
  // Comparison inputs the filters name that are not a plain scalar's: list columns.
  const named = new Set(Object.values(types).flatMap((t) => Object.values(t.bool_exp || {})));
  for (const n of [...named].filter((x) => /_array_comparison_exp$/.test(x)).sort()) {
    comparison[n.replace(/_comparison_exp$/, '')] = await input(n);
  }
  mkdirSync(root + 'query', { recursive: true });
  writeFileSync(root + 'query/introspected.json', JSON.stringify({
    note: 'Written by conformance/tools/introspect-grammar.mjs from a live server. Read by tools/gen_query.py.',
    capturedAt: new Date().toISOString().slice(0, 10),
    serverBuild: build,
    sample: SAMPLE, comparison, enums, rootArgs, aggregate, stream, relAggregate, types,
  }, null, 1) + '\n');
  console.log(`\nwrote query/introspected.json: ${SCALARS.length} scalars, ${Object.keys(types).length} types`);
} finally {
  GqlClient.closeAll();
  await endMeeting(meeting.meetingID);
}
process.exit(0);
