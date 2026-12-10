// Transport checks that need no API secret: endpoint discovery and connection rejections.
// Contract: transport/join.md §1.3, transport/websocket.md §2.1–2.3.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { requireServer } from '../lib/env.mjs';
import { apiIndex } from '../lib/api.mjs';
import { GqlClient } from '../lib/gql.mjs';
import { after } from 'node:test';

after(() => GqlClient.closeAll());

let wsUrl;
async function graphqlUrl() {
  if (!wsUrl) {
    const { data } = await apiIndex();
    wsUrl = data.graphqlWebsocketUrl.replace(/^http/, 'ws');
  }
  return wsUrl;
}

test('API index answers JSON when asked with Content-Type: application/json', async (t) => {
  if (!requireServer(t)) return;
  const r = await apiIndex();
  assert.equal(r.status, 200);
  assert.ok(r.data, `expected JSON, got: ${r.text.slice(0, 80)}`);
  assert.match(r.data.graphqlWebsocketUrl, /\/graphql$/);
  assert.match(r.data.graphqlApiUrl, /\/api\/rest$/);
  assert.ok(r.data.apiVersion, 'apiVersion missing');
});

test('API index answers XML without that header', async (t) => {
  if (!requireServer(t)) return;
  const r = await apiIndex({ json: false });
  assert.equal(r.status, 200);
  assert.equal(r.data, undefined);
  assert.match(r.text, /<response>/);
});

test('GraphQL endpoint negotiates graphql-transport-ws', async (t) => {
  if (!requireServer(t)) return;
  const c = new GqlClient(await graphqlUrl());
  await c.connect({}); // rejected, but the upgrade itself must succeed with the sub-protocol
  assert.equal(c.ws.protocol, 'graphql-transport-ws');
});

test('connection_init without the required headers: param_missing, then 4403', async (t) => {
  if (!requireServer(t)) return;
  const c = new GqlClient(await graphqlUrl());
  const r = await c.connect({});
  assert.equal(r.ok, false);
  assert.equal(c.terminalError?.messageId, 'param_missing');
  assert.equal(r.closed.code, 4403);
});

test('connection_init without a headers object at all: param_missing, then 4403', async (t) => {
  if (!requireServer(t)) return;
  const c = new GqlClient(await graphqlUrl());
  const r = await c.connect(undefined, { rawPayload: {} });
  assert.equal(r.ok, false);
  assert.equal(c.terminalError?.messageId, 'param_missing',
    `closed with ${r.closed?.code} and no error message (known on builds before 4d1de5aa8c)`);
  assert.equal(r.closed.code, 4403);
});

test('unknown session token: check_authorization_error, then 4403', async (t) => {
  if (!requireServer(t)) return;
  const c = new GqlClient(await graphqlUrl());
  const r = await c.connectAs('aaaaaaaaaaaaaaaa');
  assert.equal(r.ok, false);
  assert.equal(c.terminalError?.messageId, 'check_authorization_error');
  assert.equal(r.closed.code, 4403);
});

test('rtt-check answers with X-Request-Id and X-Server-Epoch-Msec, without cookies', async (t) => {
  if (!requireServer(t)) return;
  const { config } = await import('../lib/env.mjs');
  const res = await fetch(`${config.origin}/bigbluebutton/rtt-check?session=x&user=x&meeting=x`);
  assert.equal(res.status, 200);
  assert.ok(res.headers.get('x-request-id'), 'X-Request-Id missing');
  assert.match(res.headers.get('x-server-epoch-msec') || '', /^\d+(\.\d+)?$/);
});
