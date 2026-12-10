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
| `tests/02-session.test.mjs` | yes | `join` tokens and cookie, refusal without the cookie, `userJoinMeeting`, public chat round trip, moderator-only refusal, heartbeat, mutations bypassing Hasura, missing handler, depth limit, per-type introspection, meeting end |

## Results on bbb40-xdev

That server runs packages built from `7d27e7e206` (2026-10-14), older than the source the contract
was written from (`4d1de5aa8c`). Last full run, with the secret: **8 passed, 2 failed, 8 skipped**.

| Test | Result |
| --- | --- |
| Transport (7 tests) | 6 pass. *Without a headers object at all* fails: that build closes with 1011 and no message. |
| `join` tokens and cookie; refusal without the cookie | pass |
| Connect, `userJoinMeeting`, become joined | **fails**: see below |
| The 8 tests after it | skipped, because they need a joined user |

### Open issue: no subscription data through the middleware

With this suite's client, the middleware accepts the connection (`connection_ack`), counts every
subscription and query it receives, and forwards them to Hasura, but **never sends a reply back**:
no `next`, no `error`. What has been ruled out:

- **Hasura**: the same user, query and connection sent straight to Hasura (`127.0.0.1:8085`) gets
  data at once.
- **The message**: html5's exact `UsersCount` query, UUID ids, `extensions`, graphql-ws key order,
  `__typename`, with and without `operationName`: no answer to any of them.
- **Timing**: subscribing before `connection_ack` (as html5 does) or after it.
- **Headers**: `Origin`, `X-ClientType: HTML5`, `pong` with the ping's payload.

The html5 client works on the same server at the same time. The middleware logs nothing about it at
`INFO`. The next step is a run with the middleware at `TRACE` level, which needs a change to its
config on the server (`/etc/bigbluebutton/bbb-graphql-middleware.yml`) and a restart.

`tools/debug-session.mjs` reproduces it in one step (creates a meeting, connects, waits for
`user_current`, then ends the meeting and any leftover test meetings).
