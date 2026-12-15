# bbb-client-contract

Phase 0 of decoupling the BigBlueButton client from the server: describe the
client API that BigBlueButton 4.0 exposes today, and test it, without changing
BBB core.

The proposal behind it, for upstream: [RFC.md](RFC.md) (draft).

| Folder | Contents |
| --- | --- |
| `schema/` | GraphQL schema for the `bbb_client` role, with what the html5 client uses |
| `mutations/` | Catalogue of client mutations: arguments, role guards, validation, Akka messages |
| `transport/` | Join and session-token flow, WebSocket protocol, `Patched_` JSON-patch opt-in |
| `asyncapi/` | AsyncAPI 3.1 description of the client WebSocket |
| `conformance/` | Conformance test suite, run against a BBB 4.0.x server, and the live-schema reader |
| `tools/` | Scripts that generate the above from the BBB source, the drift check and the CI steps |

**Version 0.1.1** (`VERSION`), for BigBlueButton `v4.0.x-develop` at `5765cf7259`. What changed in
each version: `CHANGELOG.md`; how versions are numbered and how long a deprecated part keeps
working: `VERSIONING.md`. Source in `~/xdev/bigbluebutton`.

## Regenerate

The generators read the BigBlueButton source through `git show` at a ref, so the working tree is
never touched and every output records the commit it describes. They need Python 3.10+ and PyYAML.
Regenerating from the same commit gives the same files.

```sh
python3 tools/gen_schema.py    ~/xdev/bigbluebutton HEAD
python3 tools/gen_mutations.py ~/xdev/bigbluebutton HEAD
python3 tools/gen_asyncapi.py  ~/xdev/bigbluebutton HEAD   # after the two above: it reads their output
```

`gen_schema.py` also merges `schema/introspected.json` when it is there. To refresh that file from a
server (needs the API secret, see `conformance/README.md`), then regenerate:

```sh
cd conformance && node tools/introspect.mjs --build <commit of the server's packages>
```

## Keeping it current

`tools/drift.py` compares the contract with the source:

```sh
python3 tools/drift.py check  ~/xdev/bigbluebutton                       # committed files = generator output?
python3 tools/drift.py report ~/xdev/bigbluebutton contract upstream/v4.0.x-develop   # what changed since?
```

`report` lists changes to the client API between two refs: types, fields and row filters,
mutations with their arguments, role guards and validation, the pre-join rule, rejection ids,
close codes and limits. Either ref may be `contract`, the commit the contract records.

CI runs the same steps through `tools/ci.sh`, on GitLab (`.gitlab-ci.yml`) and GitHub
(`.github/workflows/contract.yml`). It fetches only what the generators read (a blobless clone of
one branch, four folders):

| Job | When | Fails if |
| --- | --- | --- |
| `check` | every push and merge request | a generated file is not what the generators produce |
| `drift` | every push, for information; on a schedule, to alert | the client API changed on `v4.0.x-develop` since the recorded commit (report as an artifact) |
| `conformance` | on a schedule or by hand, when `BBB_URL` is set | a conformance test fails (`BBB_SECRET` as a masked variable for the session tests) |

The schedule itself is set in the CI settings (GitLab: CI/CD > Schedules); GitHub's runs on weekdays.

## Status

Version 0.1.1, generated from `v4.0.x-develop` at `5765cf7259`.

| Part | State |
| --- | --- |
| `schema/` | Generated. 86 types, 747 fields, 90 relationships. 709 field types worked out statically; 32 read from a live server; 6 `unknown` (a type that server does not have yet). Nullability from the live server. The html5 client uses 64 types. |
| `mutations/` | Generated. 115 mutation names, 112 callable, 105 used by html5. Role guard, validated inputs and Akka message for each. |
| `transport/` | Written from source: join and tokens, the WebSocket handshake, rejections, limits, `Patched_` updates, mutation rules, heartbeat and reconnection. Akka's handling of disconnects and the media contract are still open. |
| `asyncapi/` | Generated. AsyncAPI 3.1: the `graphql-transport-ws` messages and their payloads, plus rejection ids, close codes, limits and the pre-join rule read from the middleware source (no drift). Valid with `@asyncapi/parser` 3.6; a recorded session on bbb40-xdev, 107 messages including JSON patches, matches every schema. |
| `conformance/` | 19 tests, plus 36 proposal tests, no dependencies (Node built-ins). On 2026-12-14: 19/19 on stock `v4.0.x-develop` packages; 19/19 and 36/36 on the same commit with the proposed changes (`v4.0.x-develop-loco-0.2` with #20, 2026-12-15), directly and through `bbb-client-adapter`. See `conformance/README.md`. |
| CI | `check` and `drift` run locally through `tools/ci.sh` from a fresh clone (about 20 s each). No pipeline has run on GitLab or GitHub yet. On 2026-12-10, `v4.0.x-develop` had moved to `124b8344c5` with no change to the client API. |

### Findings so far

- **Hasura is not on the mutation path.** `bbb-graphql-middleware` sends mutations straight to
  `bbb-graphql-actions`. The handlers' input validation is the real argument contract. Hasura's
  `actions.graphql` has drifted from it for 7 mutations, and Hasura's role permissions do not gate
  mutations. See `mutations/README.md`.
- **Mutations are parsed with regular expressions.** Send one mutation per operation and pass
  arguments as `$variables` only. A client written to the GraphQL spec alone can break on this.
  [jfederico/bigbluebutton#6](https://github.com/jfederico/bigbluebutton/issues/6) proposes a GraphQL parser instead. See `transport/websocket.md` §2.6.
- **A mutation's `true` means "published", not "applied".** Outcomes arrive through subscriptions.
- **Inputs can need fields their declared type does not have.** akka-apps refuses a
  `breakoutRoomCreate` room without `allPages` and `presId`, which the `BreakoutRoom` input in
  `actions.graphql` does not declare; html5 sends both, and the middleware does not check inputs
  against the declared types. The refusal is only in akka-apps' log: the mutation still returns
  `true` and no rooms appear.
- **3 declared mutations have no handler** (`allUsersClearEmoji`, `echoTestRunningAt`,
  `userSetEmojiStatus`). **2 handlers are not declared** but are callable
  (`presentationSetFitToWidth`, `userSetEchoTestRunning`).
- **Authentication needs the `bbb-web` session cookie** as well as the session token, unless the
  meeting sets `allowRequestsWithoutSession`. Native and cross-origin clients must keep the cookies
  from `join`. See `transport/join.md`.
- **Before joining, queries and subscriptions are filtered by html5 operation names.** Only six
  names are forwarded (e.g. `userCurrentSubscription`); others get no reply until the user joins, so
  a client must reuse html5's names. [jfederico/bigbluebutton#5](https://github.com/jfederico/bigbluebutton/issues/5) proposes deciding by root field instead. See
  `transport/websocket.md`.
- **A meeting ending does not close the socket.** It arrives as `meeting.ended` and
  `user_current.loggedOut`. See `transport/session.md`.
- **`join` always redirects to the html5 client**; there is no parameter to choose another client.
  [jfederico/bigbluebutton#7](https://github.com/jfederico/bigbluebutton/issues/7) proposes `client=<name>`, from clients the server allows. See `transport/join.md` §1.1.
- **The server's "not responding" limit comes from the html5 client settings.** See
  `transport/session.md`.
- **Introspection is refused by the depth limit (6).** Per-type introspection queries fit.
- **Moderators and viewers see the same schema.** Every client is the Hasura role `bbb_client`;
  what differs is rows, through row filters, and which mutations succeed, through handler guards.
- **The client API changes inside a release line.** From the deployed build (`7d27e7e206`) to
  `4d1de5aa8c`, `tools/drift.py report` finds 20 changes: a type swapped each way, new fields, a new
  mutation, a new rejection id, row filters on renamed session variables, and a **new required
  argument** on `captionSubmitTranscript`, which breaks a client that does not send it.
- **Reads are well fenced.** Every type is filtered by session variables (meeting, user, role),
  and clients cannot write to any table directly.

### Not covered yet

- 6 field types stay `unknown`: they belong to `breakoutRoom_lastJoinedRoom`, which is newer than the
  server that was introspected. Introspecting a server built from the same source will fill them.
- Checks done inside Akka (`akka-bbb-apps`) are not in the catalogue. The role guards listed are a
  minimum.
- The session tests need the BBB API shared secret in `~/.bbb-conformance.env` on the machine that
  runs them. They read it from there, never from this repo.
- bbb40-xdev runs packages built from `7d27e7e206` (2026-10-14), 1,691 commits older than the
  source the contract describes. Its live schema is a subset of the source's: 2 types, 2 fields and
  the mutation `breakoutRoomUnassignUser` are in the source but not served, and it serves nothing
  the source lacks. Middleware behaviour differs more (see `conformance/README.md`).
