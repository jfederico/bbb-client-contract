# Changelog

How versions are numbered, and how long a deprecated part keeps working: `VERSIONING.md`.

## Unreleased

- **License:** LGPL-3.0-only, as BigBlueButton (`LICENSE`). Before this the repository had none.

## 0.1.12 — 2026-12-18

The same client API as 0.1.11, now recorded at BigBlueButton `v4.0.x-develop` `72fe3af87c`.

- **Recorded at a newer commit:** BigBlueButton `v4.0.x-develop` at `72fe3af87c` (54 commits after
  `5765cf7259`). `tools/drift.py report` finds no change to the client API between the two. The
  html5 gap report counts one fewer use of `where` on an aggregate, since html5 changed a query.
  The fork's server changes were rebased onto it as `v4.0.x-develop-loco-0.3`.
- **Fixed** `tools/drift.py report`: generating the query part needs the live root fields, which a
  static schema has none of; it now falls back to the contract's own capture.

## 0.1.11 — 2026-12-18

The same client API as 0.1.10 (BigBlueButton `v4.0.x-develop` at `5765cf7259`).

- **Proposal test** `issue-46-restart-voice-conference` (jfederico/bigbluebutton#46): after an
  akka-apps restart, the FreeSWITCH conference of a meeting that was running is ended. Opt-in: it
  stops akka-apps and puts a caller in FreeSWITCH through shell commands it is given.
  `transport/session.md` §3.6 describes the proposal, and that LiveKit rooms are already deleted.

## 0.1.10 — 2026-12-17

The same client API as 0.1.9 (BigBlueButton `v4.0.x-develop` at `5765cf7259`).

- **Proposal test** `issue-44-disconnect-grace-setting` (jfederico/bigbluebutton#44): how long a
  user whose last connection closed stays in the meeting is the akka-apps setting
  `apps.disconnectedUserGraceSec`. Needs it set to 30. `transport/session.md` §3.4 describes the
  proposal.

## 0.1.9 — 2026-12-17

The same client API as 0.1.8 (BigBlueButton `v4.0.x-develop` at `5765cf7259`).

- **Proposal test** `issue-42-akka-restart-meetings` (jfederico/bigbluebutton#42): after akka-apps
  restarts, a meeting that was running is ended in bbb-web too, its users are logged out, and its
  `meetingID` works again; a `create` akka-apps missed while down takes effect when repeated. Stops
  akka-apps, so it runs only with `BBB_CONFORMANCE_STOP_AKKA` and `BBB_CONFORMANCE_START_AKKA`.
  `transport/session.md` §3.6 describes the proposal.

## 0.1.8 — 2026-12-17

The same client API as 0.1.7 (BigBlueButton `v4.0.x-develop` at `5765cf7259`).

- **Disconnects** (`transport/session.md` §3.3, §3.4, new §3.6; `transport/websocket.md` §2.3):
  what a client sees when its socket drops (the user is removed 10 to 20 s later; reconnecting
  before that resumes the session, after it needs `userJoinMeeting` again), when it is ejected
  (data only, rejoin refused through `joinErrorCode`, the eject reason codes), and when
  akka-apps restarts (open meetings end with `ENDED_DUE_TO_SERVICE_INTERRUPTION`, reconnects get
  `meeting_not_found` for good). Adds `internal_error` to the rejections, the closes that come
  without an `id: "-1"` message (idle timeout, middleware exit, Hasura's own close), and which
  4403 `messageId`s are worth a retry: every refusal during setup is 4403, transient ones too.

- **Proposal test** `issue-40-retryable-init-errors` (jfederico/bigbluebutton#40): a connection
  refused while akka-apps is away is closed with 1013 and the `messageId` as the reason, without
  `id: "-1"`. It stops akka-apps, so it runs only when `BBB_CONFORMANCE_STOP_AKKA` and
  `BBB_CONFORMANCE_START_AKKA` are set.

## 0.1.7 — 2026-12-16

The same client API as 0.1.6 (BigBlueButton `v4.0.x-develop` at `5765cf7259`).

- **Proposal test** `issue-31-declared-action-arguments`: a fourth check, that an argument a
  handler checks as JSON is not declared as `String`, `Int`, `Float` or `Boolean`
  (jfederico/bigbluebutton#37). Stock and loco-0.2 at `f581b7eaa8` fail it on `payloadJson` of
  `pluginDataChannelPushEntry` and `pluginDataChannelReplaceEntry`.

## 0.1.6 — 2026-12-16

The same client API as 0.1.5 (BigBlueButton `v4.0.x-develop` at `5765cf7259`).

- **Proposal test** `issue-31-declared-action-arguments`: a third check, that an argument a
  handler always requires is declared non-null (jfederico/bigbluebutton#34). Stock and loco-0.2 at
  `bbae9af56f` fail it on `chatSetTyping(chatId)`, `pollSubmitUserVote(answerIds)` and
  `userUnmuteRequestAnswer(userId)`.

## 0.1.5 — 2026-12-16

The same client API as 0.1.4 (BigBlueButton `v4.0.x-develop` at `5765cf7259`), with one more
proposal test.

- **Proposal test** `issue-31-declared-action-arguments` (jfederico/bigbluebutton#31): the server
  declares every argument the mutation handlers validate, and every mutation that has a handler.
  Stock fails it (`cameraBroadcastStart`, `chatSetLastSeen`, `chatSetVisible`, `userJoinMeeting`,
  `userSetConnectionAlive`; `presentationSetFitToWidth` and `userSetEchoTestRunning` undeclared).
  38 proposal tests (from 36).

## 0.1.4 — 2026-12-16

The same client API as 0.1.3 (BigBlueButton `v4.0.x-develop` at `5765cf7259`).

- **Conformance:** the test client tries a connection again for up to 10 s when it is refused
  with `meeting_not_found`, as `transport/websocket.md` tells a client to. A proposal test in CI
  connected to a meeting it had just created before akka-apps knew it.
- **Mutations:** a field the handler checks inside an argument (an item of a list argument, or the
  object of a `json` argument) is a nested field, marked `in` in `validatedInput`, not a missing
  argument. The two learning-analytics-dashboard plugin mutations no longer report `cardTitle`,
  `columnTitle` and `value` as missing from `actions.graphql`.

## 0.1.3 — 2026-12-16

The same client API as 0.1.2 (BigBlueButton `v4.0.x-develop` at `5765cf7259`), now with its query
language described, and `schema/` limited to what the server serves.

- **Query language** (`query/`, `tools/gen_query.py`, `conformance/tools/introspect-grammar.mjs`): filters,
  sorting, paging, `distinct_on`, aggregates and streams, by rule from `schema/`, and checked against
  what a live server generates for every type. Already part of the API; the contract now describes
  it. The html5 gap report checks html5's root fields, operators and sort orders against it.
  Conformance: 27 tests (from 21), with `05-query`.
- **Transport:** `meeting_not_found` on connect comes from akka-apps, which can learn of a new meeting
  a moment after bbb-web answered `create` and `join`; a client may retry. Seen in CI right after an
  akka-apps restart.
- **Schema:** reads only the metadata files Hasura's `tables.yaml` includes, as the server does.
  `breakoutRoom_lastJoinedRoom` is gone from `schema/` (85 types, 741 fields): its file is in the
  source but not included, so the server never served it, and its 6 `unknown` field types with it.

## 0.1.2 — 2026-12-15

The same client API as 0.1.1 (BigBlueButton `v4.0.x-develop` at `5765cf7259`), now described
more fully: the middleware's own subscriptions, and how html5 measures against the contract.

- **html5 gap report** (`html5/`, `tools/gap_html5.py`): every GraphQL operation html5 sends,
  parsed and checked against the contract; regenerated and checked by `drift.py` with the rest.
  No change to the client API.
- **Middleware streams** (`streams/`, `tools/gen_streams.py`, `transport/websocket.md`): the 4
  subscriptions bbb-graphql-middleware answers itself, generated from its source: operation
  names, the rows it sends, the Redis events behind them, and who receives each row. They were
  already part of the API; the contract now describes them. Conformance: 21 tests (from 19), with
  `04-streams`: the chat stream sends whole rows whatever the document selects, and is refused
  under a `Patched_` name.

Deprecated: nothing.

## 0.1.1 — 2026-12-15

The same client API as 0.1.0 (BigBlueButton `v4.0.x-develop` at `5765cf7259`); tests and
findings only.

- **Proposal tests:** 36 (from 32). New, `issue-20`: a user assigned to a breakout room calls the
  moderator at most once per cooldown (jfederico/bigbluebutton#20). On a stock server, the
  second call within the cooldown posts again.
- **Finding:** akka-apps refuses a `breakoutRoomCreate` room without `allPages` and `presId`,
  which the declared `BreakoutRoom` input lacks, and the mutation still answers `true` (see
  `README.md`).

Deprecated: nothing.

## 0.1.0 — 2026-12-15

The first version: the client API of BigBlueButton `v4.0.x-develop` at `5765cf7259`
(`v4.0.7-232-g5765cf7259`), as it is, with no server change.

- **Schema:** 86 types readable by the `bbb_client` role, 747 fields, 90 relationships; 64 types
  used by html5.
- **Mutations:** 115, each with its arguments, role guard, validation and Akka message.
- **Transport:** join and tokens, the WebSocket handshake, rejections and close codes, limits,
  `Patched_` updates, mutation rules, heartbeat, reconnecting and leaving.
- **AsyncAPI** 3.1 description of the client WebSocket.
- **Conformance:** 19 tests, passing on stock `v4.0.x-develop` packages of 2026-12-14, and on a server
  with the proposed changes built on `5765cf7259` (the fork's `v4.0.x-develop-loco-0.2`).
- **Proposal tests:** 32, for the 10 proposed server changes, including an optional second allowed
  client in `issue-7` (`BBB_CONFORMANCE_CLIENT_2`). They fail on a stock server by
  design and pass with the changes.

Not covered yet: media (LiveKit rooms, track naming, voice), the whiteboard format, shared notes.

Deprecated: nothing.
