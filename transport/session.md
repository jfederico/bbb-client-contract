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
- Retry after close code 4408, after a close with no `id: "-1"` message, and after network
  errors. After 4403, the `messageId` sent just before it says why:
  - `internal_error`: akka-apps could not be reached. Transient: retry after a moment. (Proposed in
    jfederico/bigbluebutton#40: closed with 1013 instead, without `id: "-1"`.)
  - `meeting_not_found` / `user_not_found`: retry for a few seconds right after `create` or
    `join` (akka-apps may not know the meeting yet). Later it is final: the meeting ended and
    was cleaned up, or akka-apps restarted ([§3.6](#36-when-akka-apps-restarts)).
  - any other `messageId`: final. Do not retry.
- **Within about 10 s of losing the socket** the session resumes as it was: reconnecting with the
  same token and UUID clears the user's `disconnected` flag, and `userJoinMeeting` is not needed.
  Later the user has been removed ([§3.4](#34-leaving)): the connection is still accepted, but
  `user_current.joined` is `false` and the client must send `userJoinMeeting` again.
- After reconnecting, subscriptions start over with a full result. Clients using `Patched_` must
  drop the previous result they patched against.

## 3.4 Leaving

- `userLeaveMeeting` tells the server the user left on purpose.
- If the socket closes without it, the middleware tells Akka that the connection closed
  (`SendUserGraphqlConnectionClosedSysMsg` in `websrv/connhandler.go`). When the user's last
  connection closes, Akka sets the user's left flag at once: others see `user.disconnected = true`.
  Akka's audit (every 10 s) removes a user whose flag is older than **10 s**, so removal comes
  10 to 20 s after the close (`Users2x.findAllExpiredUserLeftFlags`; the 10 s is fixed in the
  code, not a setting). When the meeting's `meetingExpireWhenLastUserLeftInMinutes` is 0, the
  user is removed at the next audit instead. On removal, `joined` becomes `false`, the user leaves
  the user list, and the presenter role moves on if they had it.
  **Proposed: the 10 s is a setting** ([jfederico/bigbluebutton#44](https://github.com/jfederico/bigbluebutton/issues/44)),
  akka-apps `apps.disconnectedUserGraceSec` (default 10), so removal comes that long to 10 s more
  after the close. A client should not rely on a particular window: after reconnecting, it reads
  `user_current.joined` and sends `userJoinMeeting` if it is `false`.
- A client that stops sending without closing is closed by the middleware after 60 s idle
  ([websocket.md](websocket.md#23-rejections)), and the above follows.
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
  `RegisterUserSessionTokenReqMsgHdlr.scala`).
- **Ejection does not close the socket either.** It arrives as data: `user_current.ejected`
  becomes `true`, with `ejectReason`, `ejectReasonCode` and `ejectedByModerator`, and the user
  leaves the meeting. The client then closes the socket itself. The same token still connects,
  but `userJoinMeeting` is refused: `user_current.joinErrorCode` is set
  (`user_requested_eject_reason`, or `banned_user_rejoining_reason` when the user was banned).
  Eject reason codes (`Users2x.scala`, `EjectReasonCode`): `not_eject_reason`,
  `duplicate_user_in_meeting_eject_reason`, `not_enough_permission_eject_reason`,
  `user_requested_eject_reason`, `system_requested_eject_reason`,
  `validate_token_failed_eject_reason`, `user_inactivity_eject_reason`,
  `banned_user_rejoining_reason`, `user_logged_out_reason`, `max_participants_reason`.

## 3.5 Media

Audio, video and screen sharing are not on this socket. In this build they go through LiveKit by
default (`defaultFullAudioBridge: livekit` in the html5 settings; bridges per meeting in
`meetingStaticData`). Their contract is a separate document still to be written; see the Phase 4
roadmap item on media.

## 3.6 When akka-apps restarts

akka-apps keeps meetings in memory only. When it starts, it marks every meeting still open in the
database as ended (`MeetingDAO.setAllMeetingsEnded`, reason `ENDED_DUE_TO_SERVICE_INTERRUPTION`,
called from `BigBlueButtonActor.preStart`). It does not recreate them.

- **Open connections** stay open. The end arrives as data, as for any end
  ([§3.4](#34-leaving)): `meeting.ended` is `true` with `endedReasonCode`
  `ENDED_DUE_TO_SERVICE_INTERRUPTION`. Unlike a normal end, the users' rows are not marked logged
  out, so a client should act on `meeting.ended` rather than wait for `user_current.loggedOut`.
- **While akka-apps is down**, new connections are refused with `internal_error`; retry.
- **Once it is back**, connections for a meeting from before the restart are refused with
  `meeting_not_found`, for good. bbb-web still lists the meeting, answers `create` for its
  `meetingID` without telling akka-apps again, and accepts `join`, but akka-apps ignores those joins.
  The meeting has to end in bbb-web (or be created under a new `meetingID`) before it can be used
  again.

There is no other signal that tells a restart from a meeting that ended normally.

**Proposed: the restart ends the meeting everywhere** ([jfederico/bigbluebutton#42](https://github.com/jfederico/bigbluebutton/issues/42)).
akka-apps ends each meeting it finds open at startup as a normal end does: its users are marked
logged out, and it sends `MeetingEndedEvtMsg`, so bbb-web ends the meeting too (`getMeetingInfo`
answers `notFound`, end callbacks run) and its `meetingID` can be created again. A `create` for a
meeting bbb-web still runs is sent to akka-apps again, which ignores it for a meeting it runs, so a
`create` akka-apps missed while it was down takes effect when the client repeats it. Because the
meeting ends, bbb-webrtc-sfu deletes its LiveKit room and SIP trunk (the default `audioBridge=livekit`).
**Proposed, too: its FreeSWITCH conference is ended**
([jfederico/bigbluebutton#46](https://github.com/jfederico/bigbluebutton/issues/46)), as in a normal
end (`EjectAllFromVoiceConfMsg`). This matters for meetings on `audioBridge=bbb-webrtc-sfu`, whose
callers otherwise stay in the conference. `npm run test:proposals` checks both when it may stop
akka-apps.
