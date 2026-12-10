// Reads the live client schema type by type, as a moderator and as a viewer, and writes
// ../schema/introspected.json for tools/gen_schema.py to merge. The standard introspection query is
// refused by the depth limit (transport/websocket.md), so each type is asked for on its own.
// Usage: node tools/introspect.mjs [--build <commit or version of the server's packages>]
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { apiIndex, createMeeting, joinMeeting, endMeeting } from '../lib/api.mjs';
import { GqlClient } from '../lib/gql.mjs';
import { config } from '../lib/env.mjs';

const schemaDir = fileURLToPath(new URL('../../schema/', import.meta.url));
const build = process.argv.includes('--build') ? process.argv[process.argv.indexOf('--build') + 1] : null;
if (!config.hasSecret) {
  console.error(`needs the API secret in ${config.envPath}`);
  process.exit(2);
}

const USER_CURRENT = 'subscription userCurrentSubscription { user_current { authToken joined } }';
const JOIN = `mutation IntrospectJoin($authToken: String!, $clientType: String!, $clientIsMobile: Boolean!) {
  userJoinMeeting(authToken: $authToken, clientType: $clientType, clientIsMobile: $clientIsMobile)
}`;
// The middleware counts the operation as a level, so this is depth 6, the most allowed. It resolves
// scalar columns (at most NON_NULL(SCALAR)) fully; for a list relationship, NON_NULL(LIST(NON_NULL(X))),
// the name X is cut off. Relationships are known from the Hasura metadata, so that loses nothing.
const TYPE = `query IntrospectType($name: String!) {
  __type(name: $name) { name kind fields { name type { kind name ofType { kind name ofType { kind name } } } } }
}`;
const ROOTS = `query IntrospectRoots { __schema { queryType { name } subscriptionType { name } mutationType { name } } }`;

/** NON_NULL/LIST wrappers to SDL: String!, [chat!]!, ... */
function sdl(t) {
  if (!t) return '…'; // cut off by the depth limit
  if (t.kind === 'NON_NULL') return `${sdl(t.ofType)}!`;
  if (t.kind === 'LIST') return `[${sdl(t.ofType)}]`;
  if (!t.name) return '…';
  return t.name;
}
const base = (t) => (t.ofType ? base(t.ofType) : t);

async function session(c, user) {
  const r = await c.connectAs(user.sessionToken);
  if (!r.ok) throw new Error(`connection refused: ${JSON.stringify(r.error || r.closed)}`);
  const op = { operationName: 'userCurrentSubscription', timeoutMs: 15000 };
  const d = await c.waitFor(USER_CURRENT, (x) => x.user_current?.[0]?.authToken, op);
  const j = await c.request(JOIN, { authToken: d.user_current[0].authToken, clientType: 'conformance', clientIsMobile: false }, 'IntrospectJoin');
  if (j.errors) throw new Error(`userJoinMeeting: ${JSON.stringify(j.errors)}`);
  await c.waitFor(USER_CURRENT, (x) => x.user_current?.[0]?.joined, op);
}

/** Introspect every object type reachable from the roots, starting from the names we know. */
async function readTypes(c, seed) {
  const roots = (await c.request(ROOTS, {}, 'IntrospectRoots')).data.__schema;
  const queue = [roots.queryType?.name, roots.subscriptionType?.name, roots.mutationType?.name, ...seed].filter(Boolean);
  const seen = new Set();
  const out = {};
  while (queue.length) {
    const name = queue.shift();
    if (seen.has(name)) continue;
    seen.add(name);
    const res = await c.request(TYPE, { name }, 'IntrospectType');
    if (res.errors) throw new Error(`${name}: ${JSON.stringify(res.errors)}`);
    const t = res.data.__type;
    if (!t) { out[name] = null; continue; } // not served to this role
    if (t.kind !== 'OBJECT') continue;
    out[name] = Object.fromEntries(t.fields.map((f) => [f.name, sdl(f.type)]));
    // Follow only the client's own types from the root fields, not Hasura's generated ones.
    for (const f of t.fields) {
      const b = base(f.type);
      if (b.kind === 'OBJECT' && !/(_aggregate|_aggregate_fields|_mutation_response|_root)$|^__/.test(b.name)) queue.push(b.name);
    }
    await new Promise((r) => setTimeout(r, 120)); // stays under 200 queries a minute
  }
  return { roots, types: out };
}

const known = Object.keys(JSON.parse(readFileSync(schemaDir + 'client-schema.json', 'utf8')).types);
const { data: index } = await apiIndex();
const wsUrl = index.graphqlWebsocketUrl.replace(/^http/, 'ws');
const meeting = await createMeeting();
const clients = [];
try {
  const result = {};
  for (const role of ['MODERATOR', 'VIEWER']) {
    const user = await joinMeeting(meeting.meetingID, { fullName: `Introspect ${role.toLowerCase()}`, role });
    const c = new GqlClient(wsUrl, { cookie: user.cookie });
    clients.push(c);
    await session(c, user);
    result[role.toLowerCase()] = await readTypes(c, known);
    console.log(`${role.toLowerCase()}: ${Object.values(result[role.toLowerCase()].types).filter(Boolean).length} object types`);
  }
  const doc = {
    note: 'Written by conformance/tools/introspect.mjs from a live server. Merged by tools/gen_schema.py.',
    capturedAt: new Date().toISOString().slice(0, 10),
    serverBuild: build,
    apiVersion: index.apiVersion ?? null,
    roots: result.moderator.roots,
    moderator: result.moderator.types,
    viewer: result.viewer.types,
  };
  writeFileSync(schemaDir + 'introspected.json', JSON.stringify(doc, null, 1) + '\n');
  console.log(`wrote schema/introspected.json`);
} finally {
  GqlClient.closeAll();
  await endMeeting(meeting.meetingID);
}
process.exit(0);
