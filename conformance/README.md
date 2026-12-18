# Conformance suite

Tests that a BigBlueButton server behaves as the contract in `../transport` and `../mutations`
says. Each test names the contract section it checks. It uses only Node built-ins (`fetch`,
`WebSocket`, `node:test`), so there is nothing to install. Needs Node 22 or later.

## Configure

The suite reads a private env file, by default `~/.bbb-conformance.env` (override with
`BBB_CONFORMANCE_ENV`):

```sh
BBB_URL=https://<host>/bigbluebutton/
BBB_SECRET=<API shared secret>
```

On a BBB server you can create it without the secret appearing on screen:

```sh
umask 077; sudo bbb-conf --secret | awk '/URL:/{print "BBB_URL="$2} /Secret:/{print "BBB_SECRET="$2}' > ~/.bbb-conformance.env
```

The secret is used only to sign API calls. The suite never prints it. Keep the file out of this
repository.

Without a secret (for example `BBB_URL=… npm test`), the transport tests run and the tests that
create meetings are skipped.

## Run

```sh
cd conformance
npm test
```

Tests run one at a time. The session tests create one meeting named `Conformance test`, join a
moderator and a viewer, and end the meeting at the end.

## What is covered

| File | Needs secret | Checks |
| --- | :---: | --- |
| `tests/01-transport.test.mjs` | no | API index JSON/XML, `graphql-transport-ws`, `param_missing`, unknown token, `rtt-check` |
| `tests/02-session.test.mjs` | yes | `join` tokens and cookie, refusal without the cookie, `userJoinMeeting`, public chat round trip, moderator-only refusal, heartbeat, mutations bypassing Hasura, missing handler, depth limit, per-type introspection, meeting end signalled in data |
| `tests/03-prejoin.test.mjs` | yes | before joining, what the middleware does not allow is held without a reply and answered once the user joins |
| `tests/04-streams.test.mjs` | yes | the chat message stream the middleware answers itself: whole rows whatever the document selects, as `streams/` lists them; refused by Hasura under a `Patched_` name |
| `tests/05-query.test.mjs` | yes | the query language (`query/`): `where` operators and `_and`/`_or`/`_not`, `order_by`, `limit`/`offset`, `distinct_on`, `_aggregate` counts and a relationship-aggregate filter, `_stream` with a cursor, and refusals of what it does not offer |

## Proposal tests

`tests/proposals/` holds tests for proposed changes to BigBlueButton, one file per proposal. They
describe the behaviour a change should have, so **stock BigBlueButton fails them by design**; they
pass on a server running the change. `npm test` does not run them:

```sh
npm run test:proposals
```

| File | Proposal | Stock BBB | With the change |
| --- | --- | --- | --- |
| `issue-5-prejoin-root-fields.test.mjs` | [jfederico/bigbluebutton#5](https://github.com/jfederico/bigbluebutton/issues/5): before joining, decide by root fields, not operation names | 2 fail, 1 skipped | 3 pass (branch `issue-5-prejoin-root-fields`, `aedfde0908`) |
| `issue-6-mutation-parsing.test.mjs` | [jfederico/bigbluebutton#6](https://github.com/jfederico/bigbluebutton/issues/6): read mutations with the GraphQL parser (inline literals, operationName, aliases, one mutation per operation) | 4 fail | 4 pass (branch `issue-6-mutation-parsing`, `4e007e8157`) |
| `issue-7-join-client.test.mjs` | [jfederico/bigbluebutton#7](https://github.com/jfederico/bigbluebutton/issues/7): join names the client, from those the server allows (`allowedClientUrls`), with `client=<name>`; needs `allowedClientUrls=conformance=<server>/html5client/?client=conformance` (or `BBB_CONFORMANCE_CLIENT`); `BBB_CONFORMANCE_CLIENT_2` adds a second client | 3 fail, 2 pass (+1 with a second client) | 5 pass (6 with a second client) (branch `issue-7-join-client`, `1130421da1`) |
| `issue-8-not-responding-limit.test.mjs` | [jfederico/bigbluebutton#8](https://github.com/jfederico/bigbluebutton/issues/8): the not-responding limit and RTT levels come from the server's settings (akka-apps `connectionStatus`), which html5 also gets; needs `connectionStatus { heartbeatIntervalMs = 4000, rttWarningMs = 300, rttDangerMs = 600, rttCriticalMs = 900 }` (or `BBB_CONFORMANCE_CONNECTION_STATUS`) | 3 fail | 3 pass (branch `issue-8-not-responding-limit`, `15f73bff2d`) |
| `issue-13-create-client.test.mjs` | [jfederico/bigbluebutton#13](https://github.com/jfederico/bigbluebutton/issues/13): create names the meeting's client (`client=<name>`, from `allowedClientUrls`); a join that names none goes there; same server setting as #7 | 2 fail, 2 pass | 4 pass (branch `issue-13-create-client`, `69fee16d29`) |
| `issue-15-server-owned-limits.test.mjs` | [jfederico/bigbluebutton#15](https://github.com/jfederico/bigbluebutton/issues/15): the limits akka-apps enforces come from its `serverOwnedClientSettings`, not html5's settings; needs `serverOwnedClientSettings { public.chat.max_message_length = 300, public.poll.maxCustom = 3 }` | 2 fail | 2 pass (branch `issue-15-server-owned-limits`, `c946fb29a6`) |
| `issue-21-server-owned-behaviours.test.mjs` | [jfederico/bigbluebutton#21](https://github.com/jfederico/bigbluebutton/issues/21): server behaviours (chat announcements, notes, timer, slide preloading, the ending-soon threshold) come from `serverOwnedClientSettings`; needs `public.chat.announcePresenterChangeInChat = false`, `public.timer.enabled = false`, `public.app.remainingTimeThresholdInMinutes = 30` there | 3 fail | 3 pass (branch `issue-21-server-owned-behaviours`, `cb53361ebf`) |
| `issue-20-call-moderator-cooldown.test.mjs` | [jfederico/bigbluebutton#20](https://github.com/jfederico/bigbluebutton/issues/20): a user assigned to a breakout room calls the moderator at most once per cooldown (akka-apps `apps.breakoutCallModeratorCooldownSec`, 30 s as html5; `BBB_CONFORMANCE_CALL_MODERATOR_COOLDOWN_SEC` to match another). Takes about 40 s: the last case waits the cooldown out | 1 fails, 3 pass | 4 pass (branch `issue-20-call-moderator-cooldown-loco-0.2`, `0adc401c9a`), and through `bbb-client-adapter` |
| `issue-44-disconnect-grace-setting.test.mjs` | [jfederico/bigbluebutton#44](https://github.com/jfederico/bigbluebutton/issues/44): how long a disconnected user stays in the meeting is akka-apps `apps.disconnectedUserGraceSec`, not 10 s fixed in the code; needs `apps.disconnectedUserGraceSec = 30` (or `BBB_CONFORMANCE_DISCONNECT_GRACE_SEC`, at least 30). Takes about 30 s: it reconnects 25 s after closing | 1 fails (`joined` is `false`) | 1 passes (branch `disconnect-grace-setting`, `300cf51535`) |
| `issue-46-restart-voice-conference.test.mjs` | [jfederico/bigbluebutton#46](https://github.com/jfederico/bigbluebutton/issues/46): after an akka-apps restart, the FreeSWITCH conference of a meeting that was running is ended. Disruptive and opt-in: it needs `BBB_CONFORMANCE_STOP_AKKA` and `BBB_CONFORMANCE_START_AKKA`, plus `BBB_CONFORMANCE_VOICE_CALL` and `BBB_CONFORMANCE_VOICE_MEMBERS` (shell commands for FreeSWITCH, see the test) | 1 fails (the caller is still in the conference) | 1 passes (branch `restart-voice-cleanup`, `1b7492e24c`) |
| `issue-42-akka-restart-meetings.test.mjs` | [jfederico/bigbluebutton#42](https://github.com/jfederico/bigbluebutton/issues/42): after akka-apps restarts, a meeting that was running ends in bbb-web too (`getMeetingInfo` `notFound`), its users are logged out, and its `meetingID` can be created and joined again; a `create` akka-apps missed while down takes effect when repeated. **Stops akka-apps**: same variables as #40 | 4 fail | 4 pass (branch `akka-restart-meetings`, `5a00139833`) |
| `issue-40-retryable-init-errors.test.mjs` | [jfederico/bigbluebutton#40](https://github.com/jfederico/bigbluebutton/issues/40): a connection refused because akka-apps or bbb-web could not be asked is closed with 1013 (Try Again Later), the messageId as the reason and no `id: "-1"` message, so clients retry it. **Stops akka-apps**: runs only with `BBB_CONFORMANCE_STOP_AKKA` and `BBB_CONFORMANCE_START_AKKA` set to the commands that stop and start it, on a server nobody else uses | 1 fails (`id: "-1"` `internal_error`, then 4403) | 1 passes (branch `retryable-init-errors`, `f571eb67ec`, [#41](https://github.com/jfederico/bigbluebutton/pull/41)) |
| `issue-31-declared-action-arguments.test.mjs` | [jfederico/bigbluebutton#31](https://github.com/jfederico/bigbluebutton/issues/31): what the server declares for each mutation (`actions.graphql`, by introspection) covers what its handler checks: every argument a handler validates is declared, one it always requires as non-null (#34), one it checks as JSON not as a plain scalar (#37), and every mutation with a handler is declared at all. The handlers' checks come from `mutations/catalogue.json` | 2 fail (7 arguments, 2 mutations), and the non-null check fails (3 arguments, [#34](https://github.com/jfederico/bigbluebutton/issues/34)) | 2 pass with #32 (`2b39bb0ed0`); all 3 with #35 (`ecf30b0ea7`); the JSON-type check fails on stock and loco-0.2 (2 `payloadJson` arguments, [#37](https://github.com/jfederico/bigbluebutton/issues/37)) and passes with #38 (`c200515808`) |

## Reading the live schema

`tools/introspect.mjs` joins a test meeting as a moderator and as a viewer, reads every client type
with one `__type` query each (the standard introspection query is over the depth limit), and writes
`../schema/introspected.json`. `tools/gen_schema.py` merges it: it fills field types the static
analysis cannot work out, adds nullability, and reports every static type the server disagrees with.

```sh
node tools/introspect.mjs --build <commit of the server's packages>
```

## Results on bbb40-xdev

That server runs packages built from `7d27e7e206` (2026-10-14), older than the source the contract
was written from (`4d1de5aa8c`). With those packages, the last full run (18 tests then) gave
**17 passed, 1 failed**. The failure is *connection_init without a headers object at all*: that
build closes with 1011 and no message, where `4d1de5aa8c` sends `param_missing` and 4403, a real
difference between the two builds.

Since 2026-12-10 its middleware is built from `v4.0.x-develop-loco-0.1` with
[jfederico/bigbluebutton#5](https://github.com/jfederico/bigbluebutton/issues/5) (the rest of the
server is still `7d27e7e206`). With it: **19 passed**, and the proposal tests **3 passed**. With #6 as well (`issue-6-mutation-parsing`): **19 passed**, proposal tests **7 passed**. With bbb-web built from `7d27e7e206` plus #7 (`issue-7-join-client`): **19 passed**, proposal tests **12 passed**. With akka-apps also built from `7d27e7e206` plus #8 (`issue-8-not-responding-limit`): **19 passed**, proposal tests **15 passed**. With bbb-web also carrying #13 (`issue-13-create-client`): **19 passed**, proposal tests **19 passed**. With akka-apps also carrying #15 (`issue-15-server-owned-limits`): **19 passed**, proposal tests **21 passed**. With akka-apps also carrying #21 (`issue-21-server-owned-behaviours`): **19 passed**, proposal tests **24 passed**.

### What the first runs taught

Two things the contract had wrong or did not say, found with this suite and now documented:

- **Before joining, queries and subscriptions are filtered by operation name.** The middleware
  forwards only six html5 operation names (`AllowedSubscriptionsForNotInMeetingUsers`) and holds
  every other one silently, with no error, until the user joins. A `user_current` subscription named anything else never
  answers. See `transport/websocket.md`, "Before the user has joined". Found with the middleware at
  `TRACE` level: `Not sending to Hasura … because the user is not in meeting`.
- **A meeting ending does not close the socket.** It arrives as `meeting.ended` and
  `user_current.loggedOut`; the client closes. See `transport/session.md` §3.4.

`tools/debug-session.mjs` runs the first steps of a session one at a time and prints each, then ends
its meeting and any leftover `conformance-*` meetings.
