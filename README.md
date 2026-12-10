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
| `conformance/` | Conformance test suite, run against a stock BBB 4.0.x server |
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
| `transport/` | To do: join and session token, WebSocket protocol, `Patched_` opt-in, middleware limits. |
| `asyncapi/` | To do. |
| `conformance/` | To do. Needs a way to create meetings on a test server; see below. |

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
- **Reads are well fenced.** Every type is filtered by session variables (meeting, user, role),
  and clients cannot write to any table directly.

### Not covered yet

- Field types that come from subqueries (38) need a live Hasura introspection.
- Checks done inside Akka (`akka-bbb-apps`) are not in the catalogue. The role guards listed are a
  minimum.
- The conformance suite needs to create and join meetings, which needs the BBB API shared secret
  on the test server. The tests should read it from the environment, never from this repo.
