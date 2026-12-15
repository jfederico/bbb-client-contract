#!/usr/bin/env python3
"""Describe the subscriptions bbb-graphql-middleware answers itself, from its source.

bbb-graphql-middleware serves a few subscriptions without Hasura: it picks them by operation name
(StreamingSubscriptionsManagedByMiddleware in config/Config.go) and sends each subscriber the rows it
builds from Redis events in internal/streaming_server. For each one this reads the operation name,
the root field and __typename of what it sends, the fields and their types, the Redis events that
produce it, and whether a new subscriber gets a replay of the latest state.

Usage: gen_streams.py <bigbluebutton repo> [ref] [out dir]
"""
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(__file__))
from bbbsrc import BBBSource  # noqa: E402

MW = "bbb-graphql-middleware"
CONFIG = f"{MW}/config/Config.go"
STREAMING = f"{MW}/internal/streaming_server"
GO_TYPES = {"string": "String", "bool": "Boolean", "float64": "Float", "int": "Int", "int64": "Int"}


def go_block(text, start):
    """The text between the brace at start and its match."""
    depth = 0
    for i in range(start, len(text)):
        if text[i] == "{":
            depth += 1
        elif text[i] == "}":
            depth -= 1
            if depth == 0:
                return text[start + 1:i]
    raise ValueError("unbalanced braces")


def entries(body):
    """Top-level "key": value entries of a Go map literal body."""
    out, i = [], 0
    for m in re.finditer(r'"(\w+)":\s*', body):
        if m.start() < i:
            continue
        j = m.end()
        lit = re.match(r"map\[string\](?:any|interface\{\})\{", body[j:])
        if lit:
            brace = j + lit.end() - 1
            inner = go_block(body, brace)
            out.append((m.group(1), ("map", inner)))
            i = brace + len(inner) + 2
        else:
            end = body.find("\n", j)
            out.append((m.group(1), ("expr", body[j:end].strip().rstrip(","))))
            i = end
    return out


def infer(expr, text):
    """The GraphQL type of a Go value, from how the source makes it."""
    if expr.startswith("now.Format("):
        return "timestamptz"
    if expr in ("true", "false"):
        return "Boolean"
    if expr.startswith('"'):
        return "String"
    if expr.endswith("Header.UserId") or expr.endswith("Header.MeetingId"):
        return "String"
    if re.fullmatch(r"\w+", expr):
        m = re.search(rf"\b{expr}(?:\s*,\s*\w+)?\s*:?=\s*([^\n]+)", text)
        if m:
            a = re.search(r"\.\((\w+)\)\s*$", m.group(1).strip())
            if a:
                return GO_TYPES.get(a.group(1), "json")
            if re.search(r'\["\w+"\]\s*$', m.group(1).strip()):
                return "json"  # an untyped value from the event body, passed through
            return infer(m.group(1).strip(), text)
        p = re.search(rf"\b{expr}\s+(\w+)[,)]", text)  # a function parameter
        if p:
            return GO_TYPES.get(p.group(1), "unknown")
    return None  # copied from another row (item["x"]): typed where that row is built


def read_rows(text):
    """Every row literal (a map with a __typename) in a file: typename -> {field: type or nested}."""
    rows = {}
    for m in re.finditer(r"map\[string\](?:any|interface\{\})\{", text):
        body = go_block(text, m.end() - 1)
        top = entries(body)
        tn = next((v[1] for k, v in top if k == "__typename" and v[0] == "expr"), None)
        if not tn:
            continue
        fields = rows.setdefault(tn.strip('"'), {})
        for k, (kind, v) in top:
            if k == "__typename":
                continue
            if kind == "map":
                sub = next((x[1].strip('"') for kk, x in entries(v) if kk == "__typename" and x[0] == "expr"), None)
                fields.setdefault(k, {"object": sub})
            else:
                t = infer(v, text)
                if t and (k not in fields or fields[k] in (None, "unknown")):
                    fields[k] = t
                else:
                    fields.setdefault(k, None)
    return rows


def generate(src, out_dir):
    config = src.show(CONFIG)
    consts = dict(re.findall(r'(Op\w+)\s*=\s*"([^"]+)"', config))
    block = re.search(r"StreamingSubscriptionsManagedByMiddleware = \[\]string\{(.*?)\}", config, re.S)
    ops = re.findall(r"Op\w+", block.group(1))
    files = {p: src.show(p) for p in src.ls(STREAMING) if p.endswith(".go") and not p.endswith("_test.go")}
    replays = re.findall(r"case config\.(Op\w+):", files.get(f"{STREAMING}/replays.go", ""))
    rediscli = src.show(f"{MW}/internal/websrv/rediscli.go")

    streams, types = [], {}
    for const in ops:
        name = consts[const]
        home = [p for p, t in files.items() if re.search(rf"ActiveStreamings\[config\.{const}\]", t)]
        text = "\n".join(files[p] for p in home)
        roots = sorted(set(re.findall(r'"(\w+_stream)":\s*(?:\[\]any\{|items)', text)))
        rows = read_rows(text)
        for tn, fields in rows.items():
            merged = types.setdefault(tn, {})
            for k, v in fields.items():
                if merged.get(k) in (None, "unknown"):
                    merged[k] = v
        handlers = re.findall(r"func (Handle\w+)\(", text)
        events = []
        for h in handlers:
            ev = re.search(rf'messageName == "(\w+)" \{{\s*go streamingserver\.{h}\(', rediscli)
            events.append(ev.group(1) if ev else h)
        top = [tn for tn in rows if not any(isinstance(v, dict) and v.get("object") == tn
                                            for r in rows.values() for v in r.values())]
        streams.append({
            "operation": name, "root": roots[0] if len(roots) == 1 else roots,
            "typename": top[0] if len(top) == 1 else top,
            "events": events, "replayOnSubscribe": const in replays,
            "source": [p.replace(f"{MW}/", "") for p in sorted(home)],
        })

    os.makedirs(out_dir, exist_ok=True)
    prov = src.provenance()
    with open(os.path.join(out_dir, "streams.json"), "w") as fh:
        json.dump({"provenance": prov, "streams": streams, "types": types}, fh, indent=1)
        fh.write("\n")
    with open(os.path.join(out_dir, "streams.graphql"), "w") as fh:
        fh.write(render_sdl(prov, streams, types))
    with open(os.path.join(out_dir, "README.md"), "w") as fh:
        fh.write(render_md(prov, streams, types))


def gql_type(v):
    if isinstance(v, dict):
        return v["object"] or "unknown"
    return v or "unknown"


def render_sdl(prov, streams, types):
    L = ["# Subscriptions bbb-graphql-middleware answers itself, not Hasura.",
         f"# Client contract {prov['contractVersion']}. Generated by tools/gen_streams.py from {prov['describe']} "
         f"({prov['commit'][:10]}). Do not edit by hand.",
         "# Chosen by operation name. Every row carries every field below, whatever the document selects;",
         "# the document's arguments are not read. See transport/websocket.md.", "",
         "type Subscription {"]
    for s in streams:
        L.append(f"  # operation name: {s['operation']} | from: {', '.join(s['events'])}"
                 + (" | replays the latest state on subscribe" if s["replayOnSubscribe"] else ""))
        L.append(f"  {s['root']}: [{s['typename']}!]!")
    L.append("}")
    for tn in sorted(types):
        L += ["", f"type {tn} {{"]
        L += [f"  {k}: {gql_type(v)}" for k, v in types[tn].items()]
        L.append("}")
    return "\n".join(L) + "\n"


def render_md(prov, streams, types):
    L = ["# Middleware streams", "",
         f"Client contract **{prov['contractVersion']}**. Generated by `tools/gen_streams.py` from BigBlueButton "
         f"`{prov['describe']}` (`{prov['commit'][:10]}`). Do not edit by hand.", "",
         f"bbb-graphql-middleware answers **{len(streams)} subscriptions** itself, without Hasura. It picks them by "
         "**operation name**, so a client must use these names exactly. Each row carries every field listed, "
         "whatever the document selects, and the document's arguments are not read. How rows are delivered, "
         "and to whom: `transport/websocket.md`.", "",
         "Files: `streams.graphql` (readable SDL), `streams.json` (the same, for tools).", "",
         "| Operation name | Root field | Row type | From (Redis) | Replay on subscribe |",
         "| --- | --- | --- | --- | :---: |"]
    for s in streams:
        L.append(f"| `{s['operation']}` | `{s['root']}` | `{s['typename']}` | "
                 f"{', '.join(f'`{e}`' for e in s['events'])} | {'yes' if s['replayOnSubscribe'] else '—'} |")
    for tn in sorted(types):
        L += ["", f"## `{tn}`", "", "| Field | Type |", "| --- | --- |"]
        L += [f"| `{k}` | `{gql_type(v)}` |" for k, v in types[tn].items()]
    return "\n".join(L) + "\n"


def main():
    repo = sys.argv[1] if len(sys.argv) > 1 else "."
    here = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
    ref = sys.argv[2] if len(sys.argv) > 2 else \
        json.load(open(os.path.join(here, "schema", "client-schema.json")))["provenance"]["commit"]
    out = sys.argv[3] if len(sys.argv) > 3 else os.path.join(here, "streams")
    generate(BBBSource(repo, ref), out)
    print(f"wrote {out}")


if __name__ == "__main__":
    main()
