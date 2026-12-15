#!/usr/bin/env python3
"""Generate the AsyncAPI 3.1 description of the client WebSocket (graphql-transport-ws).

The protocol's shape is written here once. What changes with the source is read from it at the
given ref: the middleware's limits (config.yml), its rejection ids (rejectionReasons in
connhandler.go, plus the window takeover), the close codes it uses, and what is answered before
joining: operation names (AllowedSubscriptionsForNotInMeetingUsers) in upstream BigBlueButton, root
fields (AllowedRootFieldsBeforeJoining) where jfederico/bigbluebutton#5 is merged. Anything in the
source that this file has no description for is reported as drift, so it cannot be missed silently.

Usage: gen_asyncapi.py <bigbluebutton repo> [ref] [out dir]
"""
import json
import os
import re
import sys

import yaml

sys.path.insert(0, os.path.dirname(__file__))
from bbbsrc import BBBSource  # noqa: E402

MW = "bbb-graphql-middleware"
CONNHANDLER = f"{MW}/internal/websrv/connhandler.go"
CONFIG_GO = f"{MW}/config/Config.go"
CONFIG_YML = f"{MW}/config/config.yml"

# Why each rejection id is sent, and the close code that follows it. Keyed by the id in the source.
REJECTIONS = {
    "param_missing": ("One of the four headers is missing from `payload.headers`.", 4403),
    "too_many_connections": ("The session token already has `max_connections_per_session_token` connections.", 4403),
    "check_authorization_error": ("bbb-web refused the token (unknown token, or a valid token sent without its "
                                  "session cookie), or could not be reached.", 4403),
    "meeting_not_found": ("bbb-web accepted the token but returned no meeting.", 4403),
    "user_not_found": ("bbb-web accepted the token but returned no user.", 4403),
    "connections_limit_exceeded": ("The server is at `max_connections`. Sent right after the upgrade, before "
                                   "`connection_init`.", 1011),
    "joined_another_window_reason": ("Sent to an existing connection when the same session connects with another "
                                     "`X-ClientSessionUUID` (another window).", 4403),
}
# Ids a connection can receive that are not in rejectionReasons: they come from elsewhere.
EXTRA_IDS = {"joined_another_window_reason": "invalidateBrowserConnectionForSessionToken, on a window takeover"}

# Limits from config.yml: key -> (what it limits, what the client gets).
LIMITS = {
    "max_connections": ("Concurrent connections, whole server", "`connections_limit_exceeded`, then close 1011"),
    "max_connections_per_session_token": ("Connections per session token", "`too_many_connections`, then close 4403"),
    "max_connections_per_second": ("New connections per second, whole server", "HTTP 429 before the upgrade"),
    "max_connection_queries_per_minute": ("Queries per minute, per connection", "`error` for that operation"),
    "max_connection_mutations_per_minute": ("Mutations per minute, per connection", "`error` for that operation"),
    "max_connection_concurrent_subscriptions": ("Concurrent subscriptions, per connection", "`error` for that operation"),
    "max_query_length": ("Query length, in characters", "`error` for that operation"),
    "max_query_depth": ("Query depth; the operation counts as a level", "`error` for that operation"),
    "max_query_variables_length": ("Encoded variables, in characters", "`error` for that operation"),
    "max_mutation_length": ("Mutation length, in characters", "`error` for that operation"),
    "websocket_idle_timeout_seconds": ("Seconds without any client message", "close 1000 `idle timeout`"),
}

# How the middleware decides, before the user has joined, whether a query or subscription goes to
# Hasura. Keyed by the rule; the list it reads is in config/Config.go. Mutations are never held.
PRE_JOIN_RULES = {
    "operationName": ("AllowedSubscriptionsForNotInMeetingUsers",
                      "Until the user has joined, the middleware sends a query or subscription to Hasura only if its "
                      "operation name is in `allowed`, whatever it selects. Any other gets no reply and is held until "
                      "the user joins. Mutations are not affected."),
    "rootFields": ("AllowedRootFieldsBeforeJoining",
                   "Until the user has joined, the middleware sends a query or subscription to Hasura only if every "
                   "field it selects at its root is in `allowed`, under any operation name. Any other gets no reply "
                   "and is held until the user joins. Mutations are not affected."),
}

CLOSE_CODES = {
    1000: "Idle timeout (`idle timeout`), or a normal close.",
    1011: "Server error: `connections_limit_exceeded`, or Hasura refused the connection (`connection_error`).",
    4403: "Forbidden: follows an `id: \"-1\"` error that says why. Do not reconnect with the same session.",
    4408: "No `connection_init` within the time allowed. Reconnecting is fine.",
}


def source_facts(src):
    conn = src.show(CONNHANDLER)
    m = re.search(r"var rejectionReasons = \[\]string\{(.*?)\}", conn, re.S)
    if m:
        reasons = re.findall(r'"([\w]+)"', m.group(1))
    else:
        # Older sources have no rejectionReasons list: look for the known ids in the middleware code.
        code = "".join(src.show(p) for p in src.ls(f"{MW}/internal") if p.endswith(".go") and not p.endswith("_test.go"))
        reasons = [i for i in REJECTIONS if i not in EXTRA_IDS and f'"{i}"' in code]
    extra = [i for i in EXTRA_IDS if f'"{i}"' in conn]
    codes = sorted({int(c) for c in re.findall(r"websocket\.StatusCode\((\d{4})\)", conn)}
                   | ({1011} if "StatusInternalError" in conn else set())
                   | ({1000} if "StatusNormalClosure" in conn else set()))
    init_timeout = re.search(r"connectionInitTimeout\s*=\s*(\d+)\s*\*\s*time\.Second", conn)
    cfg_go = src.show(CONFIG_GO)
    prejoin = None
    for rule, (var, _) in PRE_JOIN_RULES.items():
        m = re.search(r"var " + var + r" = \[\]string\{(.*?)\}", cfg_go, re.S)
        if m:
            prejoin = {"rule": rule, "allowed": re.findall(r'"([\w]+)"', m.group(1))}
    cfg = yaml.safe_load(src.show(CONFIG_YML))["server"]
    return {"reasons": reasons, "extra": extra, "codes": codes, "prejoin": prejoin, "config": cfg,
            "initTimeout": int(init_timeout.group(1)) if init_timeout else None}


def build(src, schema_dir, mutations_dir):
    f = source_facts(src)
    cfg = f["config"]
    drift = []
    ids = f["reasons"] + f["extra"]
    drift += [f"rejection id `{i}` is in the source but not described here" for i in ids if i not in REJECTIONS]
    drift += [f"rejection id `{i}` is described here but not in the source" for i in REJECTIONS if i not in ids]
    drift += [f"close code {c} is used in the source but not described here" for c in f["codes"] if c not in CLOSE_CODES]
    drift += [f"config key `{k}` is not described here" for k in cfg
              if k not in LIMITS and k not in ("listen_host", "listen_port", "authorized_cross_origin",
                                               "json_patch_disabled", "subscriptions_allowed_list",
                                               "subscriptions_denied_list")]
    prejoin = f["prejoin"] or {"rule": "unknown", "allowed": []}
    by_name = prejoin["rule"] == "operationName"
    if not f["prejoin"]:
        drift.append("the pre-join rule was not found: neither " + " nor ".join(v for v, _ in PRE_JOIN_RULES.values()))
    if f["initTimeout"] is None:
        drift.append("connectionInitTimeout was not found")

    schema = json.load(open(os.path.join(schema_dir, "client-schema.json")))
    cat = json.load(open(os.path.join(mutations_dir, "catalogue.json")))
    callable_mutations = sorted(n for n, m in cat["mutations"].items() if m.get("handler"))
    readable = sorted(schema["types"])

    p = src.provenance()
    s = {"type": "string"}

    def msg_type(t):
        return {"type": "string", "const": t}

    def op_id(**extra):
        return {"type": "object", "required": ["id", "type"], **extra}

    rejection_ids = sorted(REJECTIONS)
    doc = {
        "asyncapi": "3.1.0",
        "id": "urn:bigbluebutton:client-websocket",
        "info": {
            "title": "BigBlueButton client WebSocket",
            "version": f"{p['contractVersion']}+{p['commit'][:10]}",
            "description": (
                "The GraphQL WebSocket a BigBlueButton 4.0 client uses for everything but media: "
                "`graphql-transport-ws` through `bbb-graphql-middleware`. This document describes the **server**: "
                "`receive` operations are what a client sends, `send` operations what it gets.\n\n"
                f"Generated by `tools/gen_asyncapi.py` from BigBlueButton `{p['describe']}` (`{p['commit'][:10]}`). "
                "Do not edit by hand.\n\n"
                "What can be read is in `../schema/client-schema.graphql`; what can be changed, in "
                "`../mutations/catalogue.json`. How a client gets here (join, session cookie) and keeps the session "
                "alive (an HTTP round trip plus a mutation every 10 s) is in `../transport`; those parts are HTTP and "
                "are summarised under `x-bbb-session`."),
        },
        "defaultContentType": "application/json",
        "servers": {
            "bbb": {
                "host": "{host}",
                "protocol": "wss",
                "description": "The BigBlueButton server. The URL is `graphqlWebsocketUrl` from the API index "
                               "(`GET /bigbluebutton/api` with `Content-Type: application/json`).",
                "variables": {"host": {"default": "bbb.example.com"}},
            }
        },
        "channels": {
            "graphql": {
                "address": "/graphql",
                "title": "GraphQL over WebSocket",
                "description": (
                    "Open with sub-protocol `graphql-transport-ws` and the cookies from `join`. The first client "
                    f"message must be `connection_init`, within {f['initTimeout'] or 30} s. Operations are "
                    "multiplexed by `id`."),
                "servers": [{"$ref": "#/servers/bbb"}],
                "messages": {
                    "connectionInit": {"$ref": "#/components/messages/connectionInit"},
                    "connectionAck": {"$ref": "#/components/messages/connectionAck"},
                    "terminalError": {"$ref": "#/components/messages/terminalError"},
                    "ping": {"$ref": "#/components/messages/ping"},
                    "pong": {"$ref": "#/components/messages/pong"},
                    "subscribe": {"$ref": "#/components/messages/subscribe"},
                    "next": {"$ref": "#/components/messages/next"},
                    "error": {"$ref": "#/components/messages/error"},
                    "complete": {"$ref": "#/components/messages/complete"},
                },
                "bindings": {"ws": {
                    "bindingVersion": "0.1.0",
                    "method": "GET",
                    "headers": {"type": "object", "properties": {
                        "Sec-WebSocket-Protocol": {"type": "string", "const": "graphql-transport-ws"},
                        "Cookie": {"type": "string", "description": "The cookies from the `join` response, including "
                                   "the bbb-web session cookie. Required unless the meeting sets "
                                   "`allowRequestsWithoutSession`."}}}}},
            }
        },
        "operations": {
            "initialise": {
                "action": "receive",
                "channel": {"$ref": "#/channels/graphql"},
                "title": "Start the connection",
                "description": "The server checks the session with bbb-web and loads the user's session variables, "
                               "then acknowledges, or sends a terminal error and closes.",
                "messages": [{"$ref": "#/channels/graphql/messages/connectionInit"}],
                "reply": {"channel": {"$ref": "#/channels/graphql"},
                          "messages": [{"$ref": "#/channels/graphql/messages/connectionAck"},
                                       {"$ref": "#/channels/graphql/messages/terminalError"}]},
            },
            "keepAlive": {
                "action": "send",
                "channel": {"$ref": "#/channels/graphql"},
                "title": "Keep-alive ping",
                "description": "The server pings; the client answers with `pong`.",
                "messages": [{"$ref": "#/channels/graphql/messages/ping"}],
                "reply": {"channel": {"$ref": "#/channels/graphql"},
                          "messages": [{"$ref": "#/channels/graphql/messages/pong"}]},
            },
            "execute": {
                "action": "receive",
                "channel": {"$ref": "#/channels/graphql"},
                "title": "Run a query, subscription or mutation",
                "description": (
                    "Queries and subscriptions go to Hasura; mutations go to bbb-graphql-actions and return `true` "
                    "once published for Akka, not once applied. Until the user has joined, a query or "
                    "subscription that `x-bbb-preJoin` does not allow gets no reply at all; it is held and "
                    "answered after joining."),
                "messages": [{"$ref": "#/channels/graphql/messages/subscribe"}],
                "reply": {"channel": {"$ref": "#/channels/graphql"},
                          "messages": [{"$ref": "#/channels/graphql/messages/next"},
                                       {"$ref": "#/channels/graphql/messages/error"},
                                       {"$ref": "#/channels/graphql/messages/complete"}]},
            },
            "stop": {
                "action": "receive",
                "channel": {"$ref": "#/channels/graphql"},
                "title": "Stop a subscription",
                "messages": [{"$ref": "#/channels/graphql/messages/complete"}],
            },
            "endSession": {
                "action": "send",
                "channel": {"$ref": "#/channels/graphql"},
                "title": "End the connection",
                "description": "Sent before a 4403 close, when the server refuses or ends the connection. "
                               "A meeting ending is not one of these: it arrives as data (`meeting.ended`, "
                               "`user_current.loggedOut`) and the client closes.",
                "messages": [{"$ref": "#/channels/graphql/messages/terminalError"}],
            },
        },
        "components": {
            "messages": {
                "connectionInit": {
                    "name": "connection_init", "title": "connection_init",
                    "summary": "Client to server. Authenticates the connection.",
                    "payload": {"$ref": "#/components/schemas/ConnectionInit"},
                    "examples": [{"name": "html5", "payload": {"type": "connection_init", "payload": {"headers": {
                        "X-Session-Token": "abcdefghij123456",
                        "X-ClientSessionUUID": "6694c1e8-74ca-4f4b-951a-5857423c5d09",
                        "X-ClientType": "HTML5", "X-ClientIsMobile": "false"}}}}],
                },
                "connectionAck": {"name": "connection_ack", "title": "connection_ack",
                                  "payload": {"type": "object", "required": ["type"],
                                              "properties": {"type": msg_type("connection_ack")}}},
                "terminalError": {
                    "name": "error", "title": "Terminal error (id -1)",
                    "summary": "Why the server refuses or ends this connection. A close follows.",
                    "description": "Sent as a message because Chromium-based browsers cannot read close reasons. "
                                   "See `x-bbb-rejections` for each id and the close code that follows.",
                    "payload": {"$ref": "#/components/schemas/TerminalError"},
                    "examples": [{"name": "unknownToken", "payload": {"id": "-1", "type": "error", "payload": [
                        {"messageId": "check_authorization_error", "message": "Error while checking authorization"}]}}],
                },
                "ping": {"name": "ping", "title": "ping",
                         "payload": {"type": "object", "required": ["type"], "properties": {
                             "type": msg_type("ping"), "payload": {"type": "object"}}},
                         "examples": [{"payload": {"type": "ping", "payload": {"message": "keepalive"}}}]},
                "pong": {"name": "pong", "title": "pong",
                         "payload": {"type": "object", "required": ["type"], "properties": {
                             "type": msg_type("pong"), "payload": {"type": "object"}}}},
                "subscribe": {
                    "name": "subscribe", "title": "subscribe",
                    "summary": "Client to server. Starts a query, subscription or mutation.",
                    "payload": {"$ref": "#/components/schemas/Subscribe"},
                    "examples": [
                        {"name": "userCurrent", "summary": "The first subscription: must use this operation name.",
                         "payload": {"id": "1", "type": "subscribe", "payload": {
                             "operationName": "userCurrentSubscription",
                             "query": "subscription userCurrentSubscription { user_current { userId authToken joined } }",
                             "variables": {}}}},
                        {"name": "joinMeeting", "summary": "A mutation: one per operation, arguments as variables.",
                         "payload": {"id": "2", "type": "subscribe", "payload": {
                             "operationName": "UserJoin",
                             "query": "mutation UserJoin($authToken: String!, $clientType: String!, "
                                      "$clientIsMobile: Boolean!) { userJoinMeeting(authToken: $authToken, "
                                      "clientType: $clientType, clientIsMobile: $clientIsMobile) }",
                             "variables": {"authToken": "…", "clientType": "HTML5", "clientIsMobile": False}}}}],
                },
                "next": {
                    "name": "next", "title": "next",
                    "summary": "Server to client. A result: full, or a JSON patch for `Patched_` operations.",
                    "payload": {"$ref": "#/components/schemas/Next"},
                },
                "error": {
                    "name": "error", "title": "error",
                    "summary": "Server to client. The operation failed; the connection stays open.",
                    "description": "Limits, validation and permission errors. Mutation errors read "
                                   "`<mutation>: <reason>`, e.g. `Permission Denied (not moderator).`",
                    "payload": {"$ref": "#/components/schemas/OperationError"},
                },
                "complete": {"name": "complete", "title": "complete",
                             "summary": "Either direction: the operation is over, or the client stops it.",
                             "payload": op_id(properties={"id": s, "type": msg_type("complete")})},
            },
            "schemas": {
                "ConnectionInit": {
                    "type": "object", "required": ["type", "payload"],
                    "properties": {
                        "type": msg_type("connection_init"),
                        "payload": {"type": "object", "required": ["headers"], "properties": {"headers": {
                            "type": "object", "description": "Sent in the message, not as HTTP headers.",
                            "required": ["X-Session-Token", "X-ClientSessionUUID", "X-ClientType", "X-ClientIsMobile"],
                            "properties": {
                                "X-Session-Token": {"type": "string", "description": "`session_token` from `join`."},
                                "X-ClientSessionUUID": {"type": "string", "format": "uuid", "description":
                                    "Created once per window or app session and reused on reconnection. Another value "
                                    "for the same token takes the session over from the other window."},
                                "X-ClientType": {"type": "string", "description": "Free text; html5 sends `HTML5`."},
                                "X-ClientIsMobile": {"type": "string", "enum": ["true", "false"]},
                            }}}},
                    },
                },
                "TerminalError": {
                    "type": "object", "required": ["id", "type", "payload"],
                    "properties": {
                        "id": {"type": "string", "const": "-1"},
                        "type": msg_type("error"),
                        "payload": {"type": "array", "minItems": 1, "items": {
                            "type": "object", "required": ["messageId"], "properties": {
                                "messageId": {"type": "string", "description":
                                    "One of `x-bbb-rejections`, or an id forwarded from Akka (e.g. "
                                    "`session_token_replaced`).", "examples": rejection_ids},
                                "message": s}}},
                    },
                },
                "Subscribe": op_id(required=["id", "type", "payload"], properties={
                    "id": {"type": "string", "description": "Unique among this connection's running operations."},
                    "type": msg_type("subscribe"),
                    "payload": {"type": "object", "required": ["query"], "properties": {
                        "query": {"type": "string", "maxLength": cfg.get("max_query_length")},
                        "operationName": {"type": "string", "description":
                            ("Required in practice: before joining it decides whether the operation is answered "
                             "(`x-bbb-preJoin`), and a `Patched_` prefix asks for JSON-patch updates." if by_name else
                             "A `Patched_` prefix asks for JSON-patch updates. Before joining, what is answered is "
                             "decided by the root fields, not the name (`x-bbb-preJoin`).")},
                        "variables": {"type": "object"},
                        "extensions": {"type": "object"}}},
                }),
                "Next": op_id(required=["id", "type", "payload"], properties={
                    "id": s, "type": msg_type("next"),
                    "payload": {"oneOf": [
                        {"$ref": "#/components/schemas/ExecutionResult"},
                        {"$ref": "#/components/schemas/PatchResult"}]},
                }),
                "ExecutionResult": {"type": "object", "properties": {
                    "data": {"type": ["object", "null"], "not": {"required": ["patch"]},
                             "description": "The full result, keyed by root field."},
                    "errors": {"type": "array", "items": {"$ref": "#/components/schemas/GraphQLError"}}}},
                "PatchResult": {
                    "type": "object", "required": ["data"],
                    "description": "Only for operations named `Patched_…`. Apply `patch` (RFC 6902) to the previous "
                                   "full result for the root field; the empty array beside it is a placeholder.",
                    "properties": {"data": {"type": "object", "required": ["patch"], "properties": {
                        "patch": {"type": "array", "items": {"type": "object", "required": ["op", "path"],
                                  "properties": {"op": {"enum": ["add", "remove", "replace", "move", "copy", "test"]},
                                                 "path": s, "from": s, "value": {}}}}},
                        "additionalProperties": {"type": "array", "maxItems": 0}}}},
                "OperationError": op_id(required=["id", "type", "payload"], properties={
                    "id": s, "type": msg_type("error"),
                    "payload": {"type": "array", "items": {"$ref": "#/components/schemas/GraphQLError"}}}),
                "GraphQLError": {"type": "object", "required": ["message"], "properties": {
                    "message": s, "path": {"type": "array"}, "extensions": {"type": "object"}}},
            },
        },
        "x-bbb-source": p,
        "x-bbb-rejections": [
            {"messageId": i, "when": REJECTIONS[i][0], "closeCode": REJECTIONS[i][1]}
            for i in ids if i in REJECTIONS],
        "x-bbb-closeCodes": {str(c): CLOSE_CODES.get(c, "undescribed") for c in sorted(set(f["codes"]) | set(CLOSE_CODES))},
        "x-bbb-preJoin": {
            "rule": prejoin["rule"],
            "description": PRE_JOIN_RULES[prejoin["rule"]][1] if prejoin["rule"] in PRE_JOIN_RULES else "Not found.",
            "source": f"{CONFIG_GO}, " + PRE_JOIN_RULES.get(prejoin["rule"], ("?",))[0],
            "allowed": prejoin["allowed"]},
        "x-bbb-limits": {k: {"default": cfg.get(k), "limits": LIMITS[k][0], "whenExceeded": LIMITS[k][1]}
                         for k in LIMITS if k in cfg},
        "x-bbb-session": {
            "join": "GET /bigbluebutton/api/join?…&redirect=false returns session_token and auth_token, and sets the "
                    "bbb-web session cookie. See ../transport/join.md.",
            "joinMeeting": ("After connection_ack, subscribe to user_current "
                            + ("as userCurrentSubscription, " if by_name else "(any operation name), ")
                            + "call userJoinMeeting with its authToken, then wait for user_current.joined. "
                            "See ../transport/session.md."),
            "heartbeat": "Every 10 s: GET /bigbluebutton/rtt-check, then the mutation userSetConnectionAlive with "
                         "its X-Request-Id. See ../transport/session.md.",
            "readableTypes": len(readable),
            "callableMutations": len(callable_mutations),
        },
    }
    return doc, drift, f


def write_readme(doc, drift, facts, path):
    p = doc["x-bbb-source"]
    out = [
        "# AsyncAPI",
        "",
        f"`asyncapi.yaml` is an [AsyncAPI 3.1](https://www.asyncapi.com/docs/reference/specification/v3.1.0) "
        f"description of the client WebSocket, generated by `tools/gen_asyncapi.py` from BigBlueButton "
        f"`{p['describe']}` (`{p['commit'][:10]}`). Do not edit by hand.",
        "",
        "It describes the **server**: `receive` operations are what a client sends, `send` operations what it gets.",
        "The GraphQL documents themselves are not repeated here: what can be read is in "
        "[`../schema`](../schema), what can be changed in [`../mutations`](../mutations).",
        "",
        "| Operation | Client sends | Server answers |",
        "| --- | --- | --- |",
        "| `initialise` | `connection_init` | `connection_ack`, or an `id: \"-1\"` error and a close |",
        "| `keepAlive` | `pong`, in answer | `ping`, first |",
        "| `execute` | `subscribe` | `next`, `error`, `complete` |",
        "| `stop` | `complete` | — |",
        "| `endSession` | — | an `id: \"-1\"` error, then close 4403 |",
        "",
        "What plain AsyncAPI has no field for is under `x-bbb-*`, read from the source each time:",
        "",
        f"- `x-bbb-rejections`: {len(doc['x-bbb-rejections'])} rejection ids, from `rejectionReasons` in "
        "`websrv/connhandler.go` and the window takeover.",
        f"- `x-bbb-closeCodes`: {', '.join(doc['x-bbb-closeCodes'])}.",
        "- `x-bbb-preJoin`: what is answered before joining: " + (
            f"the {len(facts['prejoin']['allowed'])} operation names in `allowed`."
            if facts["prejoin"] and facts["prejoin"]["rule"] == "operationName" else
            "operations whose root fields are all in `allowed` (" + ", ".join(f"`{x}`" for x in (facts["prejoin"] or {}).get("allowed", [])) + ")."),
        f"- `x-bbb-limits`: {len(doc['x-bbb-limits'])} defaults from the middleware's `config.yml`. Operators can "
        "change them.",
        "- `x-bbb-session`: the HTTP steps around the socket (join, heartbeat), pointing to `../transport`.",
        "",
        "Validate with the official AsyncAPI CLI (fetched from npm, outside this repo; the CLI may send anonymous "
        "usage metrics unless turned off, see its documentation):",
        "",
        "```sh",
        "npx --yes @asyncapi/cli validate asyncapi/asyncapi.yaml",
        "```",
        "",
        "## Drift",
        "",
    ]
    out += [f"- {d}" for d in drift] if drift else [
        "Nothing: every rejection id, close code and config key in the source is described."]
    open(path, "w").write("\n".join(out) + "\n")


class _Dumper(yaml.SafeDumper):
    pass


def _str(dumper, data):
    style = "|" if "\n" in data else None
    return dumper.represent_scalar("tag:yaml.org,2002:str", data, style=style)


_Dumper.add_representer(str, _str)


def generate(src, out, schema_dir, mutations_dir):
    """Write asyncapi.yaml and README.md to <out>, from the source and the generated schema and catalogue."""
    doc, drift, facts = build(src, schema_dir, mutations_dir)
    os.makedirs(out, exist_ok=True)
    with open(os.path.join(out, "asyncapi.yaml"), "w") as fh:
        fh.write("# Generated by tools/gen_asyncapi.py. Do not edit by hand.\n")
        yaml.dump(doc, fh, Dumper=_Dumper, sort_keys=False, allow_unicode=True, width=110)
    write_readme(doc, drift, facts, os.path.join(out, "README.md"))
    return doc, drift, facts


def main():
    repo = sys.argv[1]
    ref = sys.argv[2] if len(sys.argv) > 2 else "HEAD"
    here = os.path.join(os.path.dirname(__file__), "..")
    out = sys.argv[3] if len(sys.argv) > 3 else os.path.join(here, "asyncapi")
    doc, drift, facts = generate(BBBSource(repo, ref), out, os.path.join(here, "schema"), os.path.join(here, "mutations"))
    print(f"rejections={len(doc['x-bbb-rejections'])} closeCodes={list(doc['x-bbb-closeCodes'])} "
          f"preJoin={(facts['prejoin'] or {}).get('rule')}:{len((facts['prejoin'] or {}).get('allowed', []))} limits={len(doc['x-bbb-limits'])} drift={len(drift)}")
    for d in drift:
        print("  drift:", d)


if __name__ == "__main__":
    main()
