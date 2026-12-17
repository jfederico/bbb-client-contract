# 2. The GraphQL WebSocket

Source: BigBlueButton `v4.0.x-develop` at `4d1de5aa8c`. Middleware code is in
`bbb-graphql-middleware/internal`; its defaults are in `bbb-graphql-middleware/config/config.yml`.

```
client ──wss──▶ nginx /graphql ──▶ bbb-graphql-middleware (127.0.0.1:8378)
                                      ├─ queries, subscriptions ─▶ Hasura (bbb_client role)
                                      └─ mutations ─────────────▶ bbb-graphql-actions ─▶ Akka
```

## 2.1 Protocol

- Endpoint: `graphqlWebsocketUrl` from the API index (default `wss://<host>/graphql`).
- Sub-protocol: **`graphql-transport-ws`** (the protocol of the `graphql-ws` library). The middleware
  offers no other (`websrv/connhandler.go`).
- Send the cookies from the `join` response with the upgrade request ([join.md](join.md#12-the-session-cookie-is-part-of-the-token)).

## 2.2 `connection_init`

The first message must be `connection_init` with these four headers **inside the payload** (not as
HTTP headers):

```json
{
  "type": "connection_init",
  "payload": {
    "headers": {
      "X-Session-Token": "<session token>",
      "X-ClientSessionUUID": "<a UUID the client creates once per browser tab or app session>",
      "X-ClientType": "HTML5",
      "X-ClientIsMobile": "false"
    }
  }
}
```

| Header | Rule |
| --- | --- |
| `X-Session-Token` | From `join`. Required. |
| `X-ClientSessionUUID` | Required. Identifies one window of the session: a new connection with the same token and **another** UUID closes the older window's connections with `joined_another_window_reason`. Reconnections from the same window must reuse it. |
| `X-ClientType` | Required, free text. html5 sends `HTML5`. Stored and reported by the server. |
| `X-ClientIsMobile` | Required, the string `"true"` or `"false"`. |

The middleware then asks `bbb-web` (`GET /bigbluebutton/connection/checkGraphqlAuthorization` with
`x-session-token`, plus the forwarded cookies), up to 7 attempts 100 ms apart, and loads the
user's session variables. It answers with `connection_ack` when all is well. It waits at most
**30 s** for `connection_init`.

## 2.3 Rejections

A refused connection gets **one message, then a close**:

```json
{ "id": "-1", "type": "error", "payload": [ { "messageId": "<reason id>", "message": "<text>" } ] }
```

The message is sent first because Chromium-based browsers cannot read WebSocket close reasons. The
html5 client treats `id: "-1"` as "the server ended this session".

| `messageId` | When | Close code |
| --- | --- | --- |
| `param_missing` | One of the four headers is missing from `payload.headers`. | 4403 |
| `too_many_connections` | The token already has `max_connections_per_session_token` connections (default **3**). | 4403 |
| `check_authorization_error` | `bbb-web` refused the token (unknown token, or a valid token sent without its session cookie), or could not be reached. | 4403 |
| `meeting_not_found` / `user_not_found` | `bbb-web` accepted the token, but akka-apps (`/userInfo`) does not know the meeting or user. After akka-apps restarts, a meeting created before the restart is gone for good and stays `meeting_not_found` ([session.md](session.md#36-when-akka-apps-restarts)). bbb-web answers `create` and `join` from its own memory and tells akka-apps through Redis, so right after `create`, while akka-apps is busy or starting, a client can connect before akka-apps knows the meeting. Retry after a moment. | 4403 |
| `internal_error` | bbb-web accepted the token, but akka-apps could not be asked (`/userInfo` unreachable, for example while akka-apps restarts). The fault is transient, but the close code is still 4403. Retry after a moment. | 4403 |
| `connections_limit_exceeded` | The server is at `max_connections` (default 500). Sent right after the upgrade, before `connection_init`. | 1011 |
| `joined_another_window_reason` | Sent to an **existing** connection when the same session connects from another window. | 4403 |
| *(none)* | `connection_init` not received within 30 s. | 4408 (retryable) |

**Proposed: transient refusals closed with 1013** ([jfederico/bigbluebutton#40](https://github.com/jfederico/bigbluebutton/issues/40)).
When bbb-web or akka-apps could not be asked (`check_authorization_error` because bbb-web was
unreachable, or `internal_error`), the connection is closed with **1013** (Try Again Later) and the
`messageId` as the close reason, without the `id: "-1"` message. graphql-transport-ws clients
retry 1013, and html5 does so without changes. bbb-web refusing the token is still
`check_authorization_error` with 4403. `npm run test:proposals` checks the `internal_error` case
when it may stop akka-apps.

Every refusal while the connection is being set up is closed with 4403, whatever its cause
(`websrv/connhandler.go`). 4403 therefore does not by itself mean "do not retry": see
[session.md](session.md#33-reconnecting) for which `messageId`s are worth a retry.

Akka can also force a close with its own `messageId` (`session_token_replaced` at `4d1de5aa8c`). A meeting
ending does **not** close the socket; see [session.md](session.md#34-leaving).

Some closes come **without** an `id: "-1"` message:

| Close | When |
| --- | --- |
| **1000** `idle timeout` | No message from the client for 60 s (`websocket_idle_timeout_seconds`, checked every 15 s). The heartbeat ([session.md](session.md#32-heartbeat)) prevents it. |
| Abnormal (no close frame, 1006 in browsers) | The middleware process exited. It exits when it loses its Redis subscription (`websrv/rediscli.go`), and is restarted by systemd. Retry. |
| Hasura's own code and reason | Hasura (`bbb-graphql-server`) closed the middleware's upstream connection with a close frame; the middleware passes it on and closes. When Hasura drops without a close frame, the middleware reconnects to it and the client sees nothing. |

> **Observed on the deployed build `7d27e7e206`:** a `connection_init` whose payload has no
> `headers` object at all is closed with **1011** and no error message, instead of `param_missing`.
> The current source handles it as `param_missing`. Clients should always send `payload.headers`.

## 2.4 Limits

Per connection, from `config.yml` (operators can change them):

| Limit | Default | When exceeded |
| --- | --- | --- |
| Queries per minute | 200 | `Rate limit exceeded: Maximum 200 queries per minute allowed. …` |
| Mutations per minute | 2000 | `Mutation failed (<op>): Rate limit exceeded …` |
| Concurrent subscriptions | 150 | `Limit exceeded: Maximum 150 concurrent subscriptions allowed.` |
| Query length | 5000 characters | `Query <op> is not valid with length N and the max allowed is 5000` |
| Query depth | **6** | `Query <op> is not valid with depth N and the max allowed is 6` |
| Braces and brackets in one query | 5000 (fixed, not configurable) | `Query <op> is not valid with N braces and brackets …` |
| Variables length | 10,000 characters | error on that operation |
| Mutation length | 10,000 characters | `Mutation failed (<op>): Length …` |
| Idle time without any client message | 60 s | connection closed (1000, `idle timeout`) |
| New connections, whole server | 100 per second | HTTP 429 before the upgrade |

Each refusal is an `error` message for that operation id; the connection stays open.

The depth limit also applies to introspection: the standard introspection query is deeper than 6
and is refused. Ask for one type at a time instead (`__type(name: "user") { fields { name type {
name kind ofType { name kind } } } }`).

`subscriptions_allowed_list` and `subscriptions_denied_list` in `config.yml` can restrict
subscriptions by operation name. Both are empty by default.

## 2.5 Queries and subscriptions

Plain `graphql-transport-ws`: `subscribe` with `query`, `variables` and `operationName`, then `next`
messages and a `complete`. Everything a client may read is described in [`../schema`](../schema).
Each type is filtered by the session (meeting, user, role), so a client sees only what its user may
see.

### Before the user has joined: what is answered

Until the user has joined the meeting (§3.1 in [session.md](session.md#31-join-the-meeting)), the
middleware holds back **queries and subscriptions** it does not allow. In `graphql-transport-ws` both
arrive as `subscribe` messages, so the rule covers queries too. Mutations are not affected.

**Upstream BigBlueButton, at the commit this contract records: by operation name.** The middleware
sends a query or subscription to Hasura only if its operation name is one of these
(`bbb-graphql-middleware/config/Config.go`, `AllowedSubscriptionsForNotInMeetingUsers`):

`getUserInfo`, `getMeetingEndData`, `PluginConfigurationQuery`, `getGuestLobbyInfo`,
`userCurrentSubscription`, `Patched_userCurrentSubscription`

It does not look at what the operation selects. Any other operation gets **no error and no reply**.
The middleware keeps it, though, and sends it to Hasura once the user has joined, so a client may
subscribe early and wait.

So the subscription a client uses to get `authToken` and follow `joined` **must be named
`userCurrentSubscription`** (or `Patched_userCurrentSubscription`). These are the html5 client's own
operation names: the contract depends on them.

**Proposed: by root field** ([jfederico/bigbluebutton#5](https://github.com/jfederico/bigbluebutton/issues/5), merged into `v4.0.x-develop-loco-0.1` by [#9](https://github.com/jfederico/bigbluebutton/pull/9)). A query or
subscription is sent before joining when every field it selects at its root is `user_current`,
`plugin` or `__typename` (`AllowedRootFieldsBeforeJoining`), under any operation name. Those are the
fields html5 reads before joining: its six operations above select nothing else at their root.
Anything else is held as above. `npm run test:proposals` checks this rule, and `x-bbb-preJoin` in
[`../asyncapi`](../asyncapi) says which rule the recorded commit has.

### Optional: JSON-patch updates (`Patched_`)

If a subscription's **operation name starts with `Patched_`**, the middleware may send changes as a
patch instead of the whole result (`hasura/conn/writer/writer.go`, `msgpatch/jsonpatch.go`):

```json
{ "id": "…", "type": "next",
  "payload": { "data": { "patch": [ …RFC 6902 operations… ], "<rootField>": [] } } }
```

- Apply `patch` to the **previous full result of that subscription** for `<rootField>`. The empty
  `<rootField>` array is only there so GraphQL clients do not reject the message.
- The middleware sends a patch only when the result is large enough and the patch is clearly
  smaller; otherwise it sends the full result. A client must handle both.
- When nothing changed (e.g. after the middleware reconnects to Hasura), nothing is sent.
- Operators can switch it off (`json_patch_disabled`). Clients that never use the prefix always get
  full results.

The html5 client implementation is in
`bigbluebutton-html5/imports/ui/core/hooks/createUseSubscription.ts`.

### Subscriptions the middleware answers itself

Four subscriptions never reach Hasura: chat messages, notifications, whiteboard cursors and voice
activity. bbb-graphql-middleware builds their rows from Redis events itself
(`internal/streaming_server/`). Their names, rows and events are generated in `../streams/`.

- **They are chosen by the operation name of the `subscribe` message, exactly:**
  `getChatMessageStream`, `getNotificationStream`, `getCursorCoordinatesStream`,
  `getUserVoiceStateStream`. A client has to use these names. Under any other name, including the
  same name with `Patched_`, the subscription goes to Hasura, which has no such root field (for
  example `chat_message_stream`) and refuses it.
- **Every row has every field in `../streams/`,** whatever the document selects. The document's
  arguments are not read: html5's `cursor` and `batch_size` change nothing. `createdAt` and
  `voiceActivityAt` are the middleware's clock when it sends the row (UTC, milliseconds).
- **One `next` per event,** with the row in a one-element array under the root field.
- **No history.** A subscription receives events from the moment it starts. Cursors and voice
  activity first get the latest known state of each user; on a connection that is not in the meeting
  yet, that waits until it is. Earlier chat messages are read with the `chat_message_public` and
  `chat_message_private` queries.
- **Who receives a row is decided at each event**, never at subscribe time, which is never refused.
  A connection must be in the event's meeting. Then:
  - **chat:** a public message goes to everyone, a private one only to that chat's participants;
  - **notifications:** to everyone, to one user, or to a role (moderators or presenters);
  - **cursors:** if the event hides viewers' cursors from locked viewers, not to a locked viewer;
  - **voice activity:** subject to the meeting's `hideUserList` lock, by the rule Hasura applies to
    `user`.
- `complete` with the subscription's `id` stops it, as for any subscription.

## 2.6 Mutations

Mutations go over the same socket but **are not executed by Hasura**: the middleware sends them to
`bbb-graphql-actions` (`gql_actions/client.go`). See [`../mutations`](../mutations) for the
catalogue. Rules for a client:

- **One mutation per operation.** Upstream, the middleware takes the first `{ name` it finds and
  runs only that.
- **Pass every argument as a `$variable`.** Upstream, arguments are read with regular expressions:
  inline values reach the handler as raw text, objects or nested parentheses break, an alias is
  taken for the mutation's name, and `operationName` is ignored.
- The reply is `true` once the message is published for Akka, **not once it has taken effect**.
  Watch the relevant subscription for the outcome.
- Validation errors from the action service come back as an `error` message for that operation:
  `<mutation>: <reason>`, e.g. `Permission Denied (not moderator).`
- No selection set is needed; the result is a plain Boolean.

**Proposed: a GraphQL parser** ([jfederico/bigbluebutton#6](https://github.com/jfederico/bigbluebutton/issues/6), merged into `v4.0.x-develop-loco-0.1` by [#10](https://github.com/jfederico/bigbluebutton/pull/10)). The
middleware reads the mutation from the parsed document: the operation `operationName` chooses,
fragments, aliases (the result is under the alias), `@skip`/`@include`, and arguments as literals of
their types or as variables with their defaults. An operation with more than one mutation is refused
and none runs; so is an `operationName` that names no operation in the document. A `null` literal
does not parse (graphql-go v0.8.1). `npm run test:proposals` checks this, and `parsing` in
[`../mutations/catalogue.json`](../mutations/catalogue.json) says which the recorded commit has.
