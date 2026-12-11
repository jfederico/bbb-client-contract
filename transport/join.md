# 1. Joining: from the API to a session token

Source: BigBlueButton `v4.0.x-develop` at `4d1de5aa8c`. Paths are relative to the
`bigbluebutton` repository.

A client needs three values before it can open the GraphQL connection: a **session token**, an
**auth token** and the **GraphQL endpoint URLs**. All three come from `bbb-web`.

## 1.1 Call `join`

The front end (Greenlight, an LMS plugin, …) builds a signed `join` URL as it does today. What the
client receives depends on `redirect`:

| `redirect` | Response | Use |
| --- | --- | --- |
| `true` (default) | HTTP redirect to `<defaultHTML5ClientUrl>?sessionToken=<token>` (`?waitLayout=1&sessionToken=…` when the user has an enforced layout). The redirect also sets the `bbb-web` HTTP session cookie. | Browser clients that are served from the BBB host. |
| `false` | XML document, below. Also sets the HTTP session cookie on that response. | Any other client. |

```xml
<response>
  <returncode>SUCCESS</returncode>
  <messageKey/>
  <message/>
  <meeting_id>…internal meeting id…</meeting_id>
  <user_id>…internal user id…</user_id>
  <auth_token>…</auth_token>
  <session_token>…16 lower-case alphanumerics…</session_token>
  <guestStatus>ALLOW | WAIT | DENY</guestStatus>
  <url>…html5 client URL with ?sessionToken=…</url>
</response>
```

Template: `bigbluebutton-web/src/main/webapp/WEB-INF/freemarker/join-meeting.ftlx`.
Controller: `ApiController.groovy`, `def join` (token created at the `Util.randomAlphanumeric(16)` line).

**Upstream, the redirect target is always `defaultHTML5ClientUrl`** (`bigbluebutton.properties`).
There is no create or join parameter that picks another client. A different client has to call
`join` with `redirect=false`, or be the page that `defaultHTML5ClientUrl` points to.

**Proposed: `client=<name>`** ([jfederico/bigbluebutton#7](https://github.com/jfederico/bigbluebutton/issues/7), merged into `v4.0.x-develop-loco-0.1` by [#11](https://github.com/jfederico/bigbluebutton/pull/11)).
A new setting, `allowedClientUrls`, lists other clients as comma-separated `name=url` pairs (empty by
default). A `join` with `client=<name>` gets that client's URL, in the redirect and in `<url>`, with
the same query parameters (`sessionToken`, `waitLayout`), joined with `&` when the URL already has a
query string. `client=html5`, or no `client`, is `defaultHTML5ClientUrl` as before. Any other name,
or a URL, is refused with `invalidClient`, through the usual error redirect with `redirect=true`.
Only listed names are accepted, so `join` cannot become an open redirect. `npm run test:proposals`
checks this; the server must list a client for it (see `conformance/README.md`).

## 1.2 The session cookie is part of the token

`bbb-web` accepts a session token only when **the HTTP session that made the `join` call holds it**
(`session[sessionToken] = sessionToken` in `ApiController.groovy`). Every later check
(`ConnectionController.groovy`, `checkGraphqlAuthorization`) passes when:

```
session[sessionToken] != null  ||  meeting.allowRequestsWithoutSession
```

So a client must either:

- **keep the cookies** from its `join` response and send them on the GraphQL WebSocket upgrade
  (the middleware forwards the browser's cookies to `bbb-web`), or
- run in a meeting created with **`allowRequestsWithoutSession=true`** (create parameter; server
  default in `bigbluebutton.properties`, `false` out of the box).

A browser does the first automatically when the client is on the same host as `bbb-web`. A native
or cross-origin client has to do it on purpose. If it does not, the connection is refused with
`messageId` `check_authorization_error` (see [websocket.md](websocket.md#23-rejections)).

## 1.3 Discover the endpoints

```http
GET /bigbluebutton/api
Content-Type: application/json
```

`bbb-web` answers in JSON only when the request carries `Content-Type: application/json`, even
though it is a GET (`ApiController.groovy`, `def index`). Otherwise it answers in XML. The JSON
response includes:

| Field | Default | Meaning |
| --- | --- | --- |
| `version`, `apiVersion` | | BBB API version |
| `graphqlWebsocketUrl` | `<serverURL>/graphql` | WebSocket endpoint (bbb-graphql-middleware) |
| `graphqlApiUrl` | `<serverURL>/api/rest` | Base URL of the REST queries below |

The html5 client builds this URL relative to its own path, so cluster set-ups that mount BBB under
a sub-path keep working (`bigbluebutton-html5/imports/api/bbb-web-api/index.ts`).

## 1.4 Load the meeting's static data (optional)

Two Hasura REST endpoints are served behind `bbb-web`'s authorization check
(`/usr/share/bigbluebutton/nginx/graphql.nginx`, `bbb-graphql-server/metadata/rest_endpoints.yaml`):

| Request | Returns |
| --- | --- |
| `GET <graphqlApiUrl>/meetingStaticData` with header `x-session-token: <token>` | Meeting settings that do not change during the meeting (name, `disabledFeatures`, bridges, logout URL, banner, …) and **the html5 client settings** (`clientSettings.clientSettingsJson`). Cached per meeting by nginx. |
| `GET <graphqlApiUrl>/userMetadata` with header `x-session-token: <token>` | The user's `userdata-*` metadata. |

The html5 client loads `meetingStaticData` before it opens the WebSocket. Another client can skip
it: the same data is available through GraphQL subscriptions.

## 1.5 Guests

When `guestStatus` is `WAIT`, the client still connects (next chapter) and follows
`user_current.guestStatusDetails` (`guestLobbyMessage`, `positionInWaitingQueue`, `isAllowed`)
until it is allowed in. It must not call `userJoinMeeting` before that
(`bigbluebutton-html5/imports/ui/components/join-handler/presenceManager/`).
