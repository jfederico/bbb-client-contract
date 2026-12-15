# RFC: a published client contract for BigBlueButton 4.0

**Status:** draft, not yet shared upstream.
**Repository:** `bbb-client-contract`.
**Target:** BigBlueButton `v4.0.x-develop`.

## Summary

In 4.0 any client can, in principle, join a meeting next to the html5 client, because the client API is GraphQL over a WebSocket. In practice that API is html5's internals: html5's operation names, its settings and its checks. A second client has to copy them, or fork the server.

This RFC proposes that BigBlueButton publish the client API as a **contract**, and test it:

1. **A contract**, describing the API 4.0 already has, with no server change: the schema a client sees, the mutations it may call, and the transport rules around them.
2. **A conformance suite**, which checks a running server against the contract, so a change that breaks clients is caught.
3. **A short list of small server changes**, each useful on its own, that remove the places where the server depends on html5.

Everything below already exists and runs against BigBlueButton 4.0.

## Motivation

Things a client built from the GraphQL and WebSocket specs alone runs into today:

- **Before joining, the server filters queries by html5's operation names.** Only six names are forwarded, such as `userCurrentSubscription`. A client must reuse them.
- **Mutations are read with regular expressions,** not a GraphQL parser. One mutation per operation, arguments as `$variables` only. A spec-correct document with inline literals or two mutations behaves differently.
- **`join` always sends the user to html5.** There is no way to name another client.
- **Limits and behaviours come from html5's settings.** The server enforces a chat message length, a poll's option count, when a user is "not responding", and more, from the html5 client's `settings.yml`. Changing html5's settings changes the server; another client cannot know them except by reading html5's.
- **Some feature switches exist only in html5.** html5 hides a control when a setting turns it off; the server does not refuse the request.
- **The API changes inside a release line.** Between two 4.0 builds, the contract's drift report found 20 changes, including a new required argument that breaks a client that does not send it.

Each of these is small. Together they make any client other than html5 a fork.

## The contract

All of it is generated from the BigBlueButton source where possible, records the commit it describes, and is checked for drift in CI.

| Part | What it is |
| --- | --- |
| `schema/` | The GraphQL schema of the `bbb_client` role: 84 types, 725 fields, with the row filters behind each type, and which ones html5 uses (62). Checked against a live server. |
| `mutations/` | The 115 client mutations: arguments, role guard, input validation and the message each publishes to akka-apps. 105 are used by html5. |
| `transport/` | `join` and tokens, the session cookie, the WebSocket handshake, rejections and close codes, limits, the `Patched_` JSON-patch updates, mutation rules, heartbeat, reconnecting and leaving. Each statement points to the source it comes from. |
| `asyncapi/` | An AsyncAPI 3.1 description of the client WebSocket, validated against a recorded session. |
| `tools/drift.py` | Compares the contract with a branch and lists every change to the client API: types, fields, row filters, mutations, guards, validation, the pre-join rule, rejection ids, close codes and limits. |

Findings recorded while writing it, all in the contract's README: Hasura is not on the mutation path (the action handlers' validation is the real argument contract); a mutation's `true` means "published", not "applied"; a meeting ending does not close the socket; reads are well fenced by session variables.

## Conformance

`conformance/` is a suite of Node tests with no dependencies, run against a server:

- **27 conformance tests** of the API as it is: transport, session, the pre-join rule, the middleware's streams, the query language. They pass on stock BigBlueButton; on 2026-12-11, 19/19 on `noble-40-dev` 4.0.8 (develop `c40f172b9e`).
- **Proposal tests,** one file per proposed change. Each fails on a stock server and passes with the change. They show what a change does, from a client's side, before it is merged.

## Proposed server changes

Each is a separate issue and pull request on a fork (`jfederico/bigbluebutton`, base `v4.0.x-develop-loco-0.1`), merged there after full CI, with unit tests and a proposal test. None changes what html5 does with default settings.

| Change | Issue | PR |
| --- | --- | --- |
| Before joining, allow operations by root field, not by html5 operation names | [#5](https://github.com/jfederico/bigbluebutton/issues/5) | [#9](https://github.com/jfederico/bigbluebutton/pull/9) |
| Read mutations with a GraphQL parser, not regular expressions | [#6](https://github.com/jfederico/bigbluebutton/issues/6) | [#10](https://github.com/jfederico/bigbluebutton/pull/10) |
| `join` names the client, from the clients the server allows (`allowedClientUrls`) | [#7](https://github.com/jfederico/bigbluebutton/issues/7) | [#11](https://github.com/jfederico/bigbluebutton/pull/11) |
| "Not responding" decided by server settings (`connectionStatus`) | [#8](https://github.com/jfederico/bigbluebutton/issues/8) | [#12](https://github.com/jfederico/bigbluebutton/pull/12) |
| `create` chooses the meeting's client | [#13](https://github.com/jfederico/bigbluebutton/issues/13) | [#14](https://github.com/jfederico/bigbluebutton/pull/14) |
| Limits akka-apps enforces come from server settings (`serverOwnedClientSettings`) | [#15](https://github.com/jfederico/bigbluebutton/issues/15) | [#16](https://github.com/jfederico/bigbluebutton/pull/16) |
| Server behaviours come from server settings too, with a warning for each file value the server ignores | [#21](https://github.com/jfederico/bigbluebutton/issues/21) | [#22](https://github.com/jfederico/bigbluebutton/pull/22) |

With the settings changes, clients read the server's values from the meeting's client settings, where html5 already reads them. The values stay overridable per server in `bbb-apps-akka.conf`, and per meeting through `create`'s `clientSettingsOverride` where bbb-web allows it.

Not yet filed: feature switches that only html5 obeys (`public.chat.enabled`, `public.poll.enabled`, ...), which the server would enforce.

## Plan

1. **Describe what exists** (done): the contract and the conformance suite, with no server change.
2. **The small server changes** (above). Each is offered upstream on its own; one that is not taken stays a carried patch.
3. **An adapter and a first separate client.** A gateway that implements the contract on an unmodified server, and a client of its own, in the same meeting as html5 (done, see Status).
4. **A stable contract upstream.** BigBlueButton keeps the contract and runs the conformance suite in its CI; html5 moves to the contract too, which shows it is complete. Breaking changes go through a deprecation window. A release can then say which contract version it implements.
5. **Feature sub-contracts,** for the parts that change fastest: shared notes, media (LiveKit), then the whiteboard format.

### Status (2026-12-15)

- **How far html5 is from the contract** (`html5/`): of html5's 176 operations, 167 match the contract as it is. The rest are small: arguments the handlers read but `actions.graphql` does not declare, one literal and three variable types. Two larger pieces were missing. The 4 subscriptions bbb-graphql-middleware answers itself by html5's operation names (chat messages, notifications, cursors, voice activity) are now described in `streams/`. The Hasura query language every query uses is now described in `query/`, checked against what the server generates for all 86 types, and html5's queries stay within it.

### Status (2026-12-14)

- **The server changes, alone:** the stock html5 client on a server with all of them (build `fe70a200a4`): conformance 19/19, proposal tests 31/31.
- **The adapter and a first client, on an unmodified server** (develop `5765cf7259`): the adapter passes conformance 19/19 and all 31 proposal tests. A separate client, built only on the contract, shares a meeting with html5: join, chat, reactions, raise hand, audio and video both ways.
- **Both together:** the server changes rebased on develop `5765cf7259`, with the adapter and the client in front. Conformance 19/19 and proposal tests 31/31, directly and through the adapter; the client and html5 work in the same meeting.

One overlap showed up when both run: the server checks `join`'s `client` against its own `allowedClientUrls`, and the adapter passes `client` through, so each client the adapter allows must be listed on the server too. On a server with the changes, the server's list should decide, and the adapter only sends the user to the client's page. The proposal tests name a single client, so they did not catch it; a test with a second client name will.

## Questions for upstream

1. **Where should the contract live?** In the BigBlueButton repository, next to the code it describes, or as its own repository that BigBlueButton's CI checks.
2. **Versioning.** How a release names the contract version it implements, and how long a deprecated field or mutation stays.
3. **The server changes.** Which are welcome as they are, which need another shape, and which should stay outside BigBlueButton.
4. **CI.** Whether the conformance suite can run in BigBlueButton's own pipeline, against the server it already installs for its end-to-end tests.
