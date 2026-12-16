// Minimal graphql-transport-ws client, written from the contract (transport/websocket.md)
// rather than from a GraphQL library, so that it exercises exactly what the contract says.
import { randomUUID } from 'node:crypto';

const PROTOCOL = 'graphql-transport-ws';

const openClients = new Set();

export class GqlClient {
  /** Close every client still open, so a failed test cannot keep the process alive. */
  static closeAll() {
    for (const c of openClients) c.close();
    openClients.clear();
  }

  constructor(url, { cookie } = {}) {
    openClients.add(this);
    this.url = url;
    this.cookie = cookie;
    this.nextId = 1;
    this.ops = new Map(); // id -> { onNext, onError, onComplete }
    this.messages = []; // every message received, for assertions
    this.closed = null; // { code, reason } once closed
    this.terminalError = null; // payload of an id "-1" error
    this.clientSessionUUID = randomUUID();
    this._closeWaiters = [];
  }

  /** Open the socket and send connection_init. Resolves with 'ack' or with the rejection. */
  connect(headers, { rawPayload } = {}) {
    return new Promise((resolve) => {
      const opts = { protocols: [PROTOCOL] };
      if (this.cookie) opts.headers = { Cookie: this.cookie };
      const ws = new WebSocket(this.url, opts);
      this.ws = ws;
      let settled = false;
      const done = (v) => {
        if (!settled) {
          settled = true;
          resolve(v);
        }
      };
      ws.onopen = () => {
        const payload = rawPayload !== undefined ? rawPayload : { headers };
        ws.send(JSON.stringify({ type: 'connection_init', payload }));
      };
      ws.onmessage = (e) => {
        const msg = JSON.parse(e.data);
        this.messages.push(msg);
        if (msg.type === 'connection_ack') return done({ ok: true });
        if (msg.type === 'ping') return ws.send(JSON.stringify({ type: 'pong' }));
        if (msg.type === 'error' && msg.id === '-1') {
          this.terminalError = msg.payload?.[0] || {};
          return;
        }
        const op = this.ops.get(msg.id);
        if (!op) return;
        if (msg.type === 'next') op.onNext?.(msg.payload);
        else if (msg.type === 'error') op.onError?.(msg.payload);
        else if (msg.type === 'complete') op.onComplete?.();
      };
      ws.onclose = (e) => {
        this.closed = { code: e.code, reason: e.reason };
        for (const op of this.ops.values()) op.onClosed?.(this.closed);
        this._closeWaiters.splice(0).forEach((w) => w(this.closed));
        done({ ok: false, closed: this.closed, error: this.terminalError });
      };
    });
  }

  /**
   * Connect with the four headers the contract requires. A refusal with meeting_not_found is tried
   * again for a few seconds, as transport/websocket.md tells a client to: akka-apps can learn of a
   * new meeting a moment after bbb-web answered create and join.
   */
  async connectAs(sessionToken, { clientType = 'conformance', isMobile = false, uuid, retryMs = 10000 } = {}) {
    if (uuid) this.clientSessionUUID = uuid;
    const headers = {
      'X-Session-Token': sessionToken,
      'X-ClientSessionUUID': this.clientSessionUUID,
      'X-ClientType': clientType,
      'X-ClientIsMobile': isMobile ? 'true' : 'false',
    };
    const until = Date.now() + retryMs;
    for (;;) {
      const r = await this.connect(headers);
      if (r.ok || r.error?.messageId !== 'meeting_not_found' || Date.now() >= until) return r;
      this.closed = null;
      this.terminalError = null;
      await new Promise((res) => setTimeout(res, 500));
    }
  }

  waitClosed(timeoutMs = 10000) {
    if (this.closed) return Promise.resolve(this.closed);
    return withTimeout(new Promise((r) => this._closeWaiters.push(r)), timeoutMs, 'socket close');
  }

  _send(query, variables, operationName, handlers) {
    const id = String(this.nextId++);
    this.ops.set(id, handlers);
    this.ws.send(JSON.stringify({ id, type: 'subscribe', payload: { query, variables, operationName } }));
    return id;
  }

  /** Run a query or mutation; resolves with { data } or { errors }. */
  request(query, variables = {}, operationName, timeoutMs = 10000) {
    const p = new Promise((resolve) => {
      let result = null;
      const id = this._send(query, variables, operationName, {
        onNext: (payload) => {
          result = payload;
        },
        onError: (errors) => {
          this.ops.delete(id);
          resolve({ errors });
        },
        onComplete: () => {
          this.ops.delete(id);
          resolve(result || {});
        },
        onClosed: (closed) => resolve({ closed }),
      });
    });
    return withTimeout(p, timeoutMs, `operation ${operationName || ''}`);
  }

  /** Subscribe and wait until predicate(data) is true. Resolves with that data. */
  waitFor(query, predicate, { variables = {}, operationName, timeoutMs = 10000 } = {}) {
    let id;
    const p = new Promise((resolve, reject) => {
      id = this._send(query, variables, operationName, {
        onNext: (payload) => {
          if (payload?.data && predicate(payload.data)) resolve(payload.data);
        },
        onError: (errors) => reject(new Error(`subscription error: ${JSON.stringify(errors)}`)),
        onClosed: (closed) => reject(new Error(`socket closed ${closed.code} ${closed.reason}`)),
      });
    });
    return withTimeout(p, timeoutMs, `subscription ${operationName || ''}`).finally(() => this.stop(id));
  }

  stop(id) {
    if (id && this.ops.has(id) && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ id, type: 'complete' }));
    }
    this.ops.delete(id);
  }

  close() {
    openClients.delete(this);
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) this.ws.close(1000, 'done');
  }
}

export function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms waiting for ${what}`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
