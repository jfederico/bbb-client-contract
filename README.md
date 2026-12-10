# bbb-client-contract

Phase 0 of decoupling the BigBlueButton client from the server: describe the
client API that BigBlueButton 4.0 exposes today, and test it, without changing
BBB core.

| Folder | Contents |
| --- | --- |
| `schema/` | GraphQL schema for the `bbb_client` role, with what the html5 client uses |
| `mutations/` | Catalogue of client mutations: arguments, role guards, validation, Akka messages |
| `transport/` | Join and session-token flow, WebSocket protocol, `Patched_` JSON-patch opt-in |
| `asyncapi/` | AsyncAPI description of the subscriptions |
| `conformance/` | 18 tests, no dependencies (Node built-ins). On bbb40-xdev (build `7d27e7e206`): 17 pass, 1 fails because of a real difference in that older build. See `conformance/README.md`. |
| `tools/` | Scripts that generate the above from the BBB source |

Target: BigBlueButton `v4.0.x-develop` (4.0.7), source in `~/xdev/bigbluebutton`.

## Regenerate

The generators read the BigBlueButton source through `git show` at a ref, so the working tree is
never touched and every output records the commit it describes. They need Python 3.10+ and PyYAML.

```sh
python3 tools/gen_schema.py    ~/xdev/bigbluebutton HEAD
python3 tools/gen_mutations.py ~/xdev/bigbluebutton HEAD
```

## Status

Generated from `v4.0.x-develop` at `4d1de5aa8c`.

| Part | State |
| --- | --- |
| `schema/` | Generated. 84 types, 725 fields, 87 relationships; 687 field types worked out statically, 38 `unknown`. The html5 client uses 62 types. |
| `mutations/` | Generated. 115 mutation names, 112 callable, 105 used by html5. Role guard, validated inputs and Akka message for each. |
| `transport/` | Written from source: join and tokens, the WebSocket handshake, rejections, limits, `Patched_` updates, mutation rules, heartbeat and reconnection. Akka's handling of disconnects and the media contract are still open. |
| `asyncapi/` | To do. |
| `conformance/` | 18 tests, no dependencies (Node built-ins). The 7 transport tests run without the API secret: 6 pass on bbb40-xdev, 1 fails on a known difference in its older build. The 11 session tests need the secret and have not run yet. See `conformance/README.md`. |

### Findings so far

- **Hasura is not on the mutation path.** `bbb-graphql-middleware` sends mutations straight to
  `bbb-graphql-actions`. The handlers' input validation is the real argument contract. Hasura's
  `actions.graphql` has drifted from it for 7 mutations, and Hasura's role permissions do not gate
  mutations. See `mutations/README.md`.
- **Mutations are parsed with regular expressions.** Send one mutation per operation and pass
  arguments as `$variables` only. A client written to the GraphQL spec alone can break on this.
- **A mutation's `true` means "published", not "applied".** Outcomes arrive through subscriptions.
- **3 declared mutations have no handler** (`allUsersClearEmoji`, `echoTestRunningAt`,
  `userSetEmojiStatus`). **2 handlers are not declared** but are callable
  (`presentationSetFitToWidth`, `userSetEchoTestRunning`).
- **Authentication needs the `bbb-web` session cookie** as well as the session token, unless the
  meeting sets `allowRequestsWithoutSession`. Native and cross-origin clients must keep the cookies
  from `join`. See `transport/join.md`.
- **Before joining, subscriptions are filtered by html5 operation names.** Only six names are
  forwarded (e.g. `userCurrentSubscription`); others are dropped with no error, so a client must
  reuse html5's names. See `transport/websocket.md`.
- **A meeting ending does not close the socket.** It arrives as `meeting.ended` and
  `user_current.loggedOut`. See `transport/session.md`.
- **`join` always redirects to the html5 client**; there is no parameter to choose another client.
- **The server's "not responding" limit comes from the html5 client settings.** See
  `transport/session.md`.
- **Introspection is refused by the depth limit (6).** Per-type introspection queries fit.
- **Reads are well fenced.** Every type is filtered by session variables (meeting, user, role),
  and clients cannot write to any table directly.

### Not covered yet

- Field types that come from subqueries (38) need a live Hasura introspection.
- Checks done inside Akka (`akka-bbb-apps`) are not in the catalogue. The role guards listed are a
  minimum.
- The session tests need the BBB API shared secret in `~/.bbb-conformance.env` on the machine that
  runs them. They read it from there, never from this repo.
- bbb40-xdev runs packages built from `7d27e7e206` (2026-10-14), 1,691 commits older than the
  source the contract describes. The client API is almost the same (1 type swapped each way, 2
  fields and 1 mutation added since), but middleware behaviour can differ.
