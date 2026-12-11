# 3. Session lifecycle

Source: BigBlueButton `v4.0.x-develop` at `4d1de5aa8c`.

What a client must do after `connection_ack` to appear in the meeting, stay there and leave.

## 3.1 Join the meeting

Being connected is not the same as being in the meeting. After `connection_ack`:

1. Subscribe to `user_current` **with the operation name `userCurrentSubscription`**. Before the
   user has joined, upstream BigBlueButton holds queries and subscriptions with other names, with no
   reply ([websocket.md](websocket.md#before-the-user-has-joined-what-is-answered)). Under the
   proposed root-field rule any name works for `user_current`.
   `user_current` carries, among others, `authToken`, `joined`, `guestStatus`, `joinErrorCode`,
   `loggedOut` and the ejection reason.
2. When `authToken` is set, `joined` is `false` and the guest status is `ALLOW`, call:

   ```graphql
   mutation UserJoin($authToken: String!, $clientType: String!, $clientIsMobile: Boolean!) {
     userJoinMeeting(authToken: $authToken, clientType: $clientType, clientIsMobile: $clientIsMobile)
   }
   ```

3. Wait for `user_current.joined` to become `true`. If `joinErrorCode` is set instead, show it and
   stop.

The `authToken` in `user_current` is the same value `join` returned as `auth_token`.

Reference: `bigbluebutton-html5/imports/ui/components/join-handler/presenceManager/`.
Note: `actions.graphql` does not declare `clientIsMobile`, but the handler requires it (see
[`../mutations/README.md`](../mutations/README.md#issues-found)).

## 3.2 Heartbeat

The server tracks whether each client is alive and how good its connection is. The html5 client
does this every **10 s** (`public.stats.interval`):

1. `GET <serverURL>/bigbluebutton/rtt-check?session=<clientSessionUUID>&user=<userId>&meeting=<meetingId>`.
   nginx answers directly with an empty body and two headers: `X-Request-Id` and
   `X-Server-Epoch-Msec`. It needs no cookies and allows any origin.
2. Measure the round trip, then call:

   ```graphql
   mutation UpdateConnectionAliveAt($serverRequestId: String!, $clientSessionUUID: String!,
                                    $networkRttInMs: Float!, $applicationRttInMs: Float, $traceLog: String) {
     userSetConnectionAlive(serverRequestId: $serverRequestId, clientSessionUUID: $clientSessionUUID,
                            networkRttInMs: $networkRttInMs, applicationRttInMs: $applicationRttInMs,
                            traceLog: $traceLog)
   }
   ```

   with `serverRequestId` = the `X-Request-Id` just received.

If no heartbeat arrives within `public.stats.interval + public.stats.rtt.critical` milliseconds, the
user is shown to others as **not responding** (`user_connectionStatus`; the limit is computed in
`bbb-graphql-server/bbb_schema.sql`, `update_connectionAliveAtMaxIntervalMs`).

The heartbeat also keeps the socket from hitting the middleware's **60 s idle timeout**
([websocket.md](websocket.md#24-limits)).

> **Coupling to note for the contract:** the server reads these timings from the **html5 client's
> settings** (`meeting_clientSettings.clientSettingsJson`). A client with a different heartbeat
> interval is judged by html5's numbers. The contract should define the heartbeat interval as a
> server setting.

## 3.3 Reconnecting

- Reconnect with the **same** session token and `X-ClientSessionUUID`. A new UUID is treated as a
  new window and closes the old one (`joined_another_window_reason`).
- Retry after close code 4408 and after network errors. Do **not** retry after 4403: the
  `messageId` sent just before it says why the session ended.
- After reconnecting, subscriptions start over with a full result. Clients using `Patched_` must
  drop the previous result they patched against.

## 3.4 Leaving

- `userLeaveMeeting` tells the server the user left on purpose.
- If the socket closes without it, the middleware tells Akka that the connection closed
  (`SendUserGraphqlConnectionClosedSysMsg` in `websrv/connhandler.go`). How long Akka keeps the user
  in the meeting after that is decided in `akka-bbb-apps` and is not yet documented here.
- **When the meeting ends, the socket is not closed.** The end arrives as data: `meeting.ended`
  becomes `true` (with `endedReasonCode`, `endedBy`, `endedAt`) and `user_current.loggedOut`
  becomes `true`. The client then closes the socket itself. For a user who never joined,
  `user_current.loggedOut` arrives under either pre-join rule. `meeting` itself is answered before
  joining only by name, under an allowed name such as `getMeetingEndData`; html5's own
  `getMeetingEndData` is a query on `user_current`. Checked in the source at `4d1de5aa8c` and
  `7d27e7e206`: the middleware's `MeetingEndedEvtMsg` handler only clears caches
  (`websrv/rediscli.go`).
- The server closes a connection with an `id: "-1"` error itself only when Akka sends
  `ForceUserGraphqlDisconnectionSysMsg`. At `4d1de5aa8c` that happens in one place: the user
  connected with a new session token (`session_token_replaced`,
  `RegisterUserSessionTokenReqMsgHdlr.scala`). How ejection reaches the client is not yet
  documented here.

## 3.5 Media

Audio, video and screen sharing are not on this socket. In this build they go through LiveKit by
default (`defaultFullAudioBridge: livekit` in the html5 settings; bridges per meeting in
`meetingStaticData`). Their contract is a separate document still to be written; see the Phase 4
roadmap item on media.
