# Transport

How a client gets from a `join` URL to a working meeting session, written from the
BigBlueButton source at `v4.0.x-develop` `4d1de5aa8c`. Each statement points to the file it comes
from so it can be checked and kept current.

| Document | Covers |
| --- | --- |
| [join.md](join.md) | `join`, session and auth tokens, the session cookie, endpoint discovery, static data, guests |
| [websocket.md](websocket.md) | The GraphQL WebSocket: protocol, `connection_init`, rejections, limits, `Patched_` updates, mutation rules |
| [session.md](session.md) | Joining the meeting, heartbeat, reconnecting, leaving, where media lives |

## A minimal client, in order

1. Call `join` with `redirect=false`. Keep `session_token`, `auth_token`, `guestStatus` **and the
   cookies**.
2. `GET /bigbluebutton/api` with `Content-Type: application/json` for `graphqlWebsocketUrl`.
3. Open `graphqlWebsocketUrl` with sub-protocol `graphql-transport-ws`, sending the cookies.
4. Send `connection_init` with `X-Session-Token`, `X-ClientSessionUUID`, `X-ClientType`,
   `X-ClientIsMobile` in `payload.headers`. Wait for `connection_ack`.
5. Subscribe to `user_current` as `subscription userCurrentSubscription`. When allowed in, call
   `userJoinMeeting`. Wait for `joined`. Other subscriptions are held until then.
6. Every 10 s: `GET /bigbluebutton/rtt-check`, then `userSetConnectionAlive` with its `X-Request-Id`.
7. Subscribe to what the client shows (`user`, `chat`, …). Send one mutation per operation, with
   `$variables` only.

## Where BBB departs from plain GraphQL

These matter most for a client built from the standards alone:

- Authentication is a session token **plus** the `bbb-web` HTTP session cookie, unless the meeting
  sets `allowRequestsWithoutSession`.
- Auth headers travel inside `connection_init`, not as HTTP headers.
- Before joining, only queries and subscriptions with six html5 operation names are answered;
  others get no reply until the user joins. A proposed change decides by root field instead.
- Mutations bypass Hasura and, upstream, are parsed with regular expressions. A proposed change
  reads them with a GraphQL parser.
- A mutation's `true` means "sent", not "done".
- Introspection is limited by the depth limit of 6.
- Rejections arrive as an `id: "-1"` error message before close code 4403.
- `Patched_` subscriptions may receive RFC 6902 patches instead of results.
- Four subscriptions are answered by the middleware itself, chosen by operation name, never with
  `Patched_` (`../streams/`).
- The "not responding" limit comes from the html5 client's settings.
