#!/usr/bin/env python3
"""Generate the client schema (bbb_client role) from BigBlueButton's Hasura metadata.

Field types are worked out from bbb_schema.sql where a view column maps plainly onto
a table column, a cast or a simple expression. If <out dir>/introspected.json exists
(written by conformance/tools/introspect.mjs from a live server), it fills in the types
that could not be worked out, adds nullability, and every static type is checked
against it.

Usage: gen_schema.py <bigbluebutton repo> [ref] [out dir]
"""
import json
import os
import re
import sys

import yaml

sys.path.insert(0, os.path.dirname(__file__))
from bbbsrc import BBBSource  # noqa: E402

ROLE = "bbb_client"
TABLES = "bbb-graphql-server/metadata/databases/BigBlueButton/tables"
SQL = "bbb-graphql-server/bbb_schema.sql"

HASURA_SCALAR = [
    (r"^(varchar|character varying|text|char|character|uuid|citext)\b", "String"),
    (r"^bool(ean)?$", "Boolean"),
    (r"^(int|integer|int4|serial)$", "Int"),
    (r"^(bigint|int8|bigserial)$", "bigint"),
    (r"^(smallint|int2)$", "smallint"),
    (r"^(numeric|decimal)\b", "numeric"),
    (r"^(double precision|float8|real|float4)$", "float8"),
    (r"^timestamp with time zone|^timestamptz$", "timestamptz"),
    (r"^timestamp\b", "timestamp"),
    (r"^date$", "date"),
    (r"^interval$", "interval"),
    (r"^jsonb$", "jsonb"),
    (r"^json$", "json"),
]


def hasura_scalar(sqltype):
    if not sqltype:
        return "unknown"
    t = sqltype.strip().lower()
    if t.endswith("[]"):  # Hasura serves Postgres arrays as GraphQL lists
        inner = hasura_scalar(t[:-2])
        return "unknown" if inner == "unknown" else f"[{inner}!]"
    for pat, name in HASURA_SCALAR:
        if re.search(pat, t):
            return name
    return "unknown"


# ---------------------------------------------------------------- SQL parsing

def strip_comments(sql):
    return re.sub(r"--[^\n]*", "", sql)


def split_top(s, sep=","):
    out, depth, cur, quote = [], 0, [], None
    for ch in s:
        if quote:
            cur.append(ch)
            if ch == quote:
                quote = None
            continue
        if ch in "'\"":
            quote = ch
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
        if ch == sep and depth == 0:
            out.append("".join(cur))
            cur = []
        else:
            cur.append(ch)
    if "".join(cur).strip():
        out.append("".join(cur))
    return out


def find_top_keyword(s, kw):
    """Position of keyword kw at paren depth 0, outside quotes."""
    depth, quote, i = 0, None, 0
    pat = re.compile(r"\b" + kw + r"\b", re.I)
    while i < len(s):
        ch = s[i]
        if quote:
            if ch == quote:
                quote = None
        elif ch in "'\"":
            quote = ch
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
        elif depth == 0 and pat.match(s, i) and (i == 0 or not (s[i - 1].isalnum() or s[i - 1] == "_")):
            return i
        i += 1
    return -1


def unq(name):
    return name.strip().strip('"')


def parse_tables(sql):
    tables = {}
    for m in re.finditer(r'create\s+(?:unlogged\s+)?table\s+(?:if not exists\s+)?(?:public\.)?"?([\w]+)"?\s*\((.*?)\n\)\s*;', sql, re.I | re.S):
        cols = {}
        for item in split_top(m.group(2)):
            item = item.strip()
            cm = re.match(r'"?([\w]+)"?\s+(.+)', item, re.S)
            if not cm or cm.group(1).lower() in ("constraint", "primary", "foreign", "unique", "check", "exclude"):
                continue
            typ = re.split(r"\s+(not null|null|default|primary|references|unique|check|generated|constraint)\b",
                           cm.group(2).strip(), flags=re.I)[0]
            cols[cm.group(1)] = typ.strip()
        tables[m.group(1)] = cols
    for m in re.finditer(r'alter\s+table\s+"?([\w]+)"?\s+add\s+column\s+(?:if not exists\s+)?"?([\w]+)"?\s+([^;]+?)(?:\s+generated\b|\s+default\b|;)', sql, re.I):
        tables.setdefault(m.group(1), {})[m.group(2)] = m.group(3).strip()
    return tables


def expr_type(expr, aliases, rels):
    e = expr.strip()
    # A scalar subquery, "(select <expr> from ...)": its type is that of <expr>. Without this the
    # comparisons in its WHERE clause would make it look boolean.
    sub = re.fullmatch(r"(?is)\(\s*select\s+(.+?)\s+from\b.*\)", e)
    if sub and not re.search(r"(?i)\bselect\b", sub.group(1)):
        return expr_type(sub.group(1), {}, rels)
    cast = re.search(r"::\s*([a-z][a-z0-9 _]*(?:\(\d+(?:,\d+)?\))?(?:\[\])?)\s*$", e, re.I)
    if cast:
        return cast.group(1)
    m = re.fullmatch(r'("?[\w]+"?)\s*\.\s*"?([\w]+)"?', e)
    if m:
        src = aliases.get(unq(m.group(1)))
        return rels.get(src, {}).get(m.group(2)) if src else None
    m = re.fullmatch(r'"?([\w]+)"?', e)
    if m:
        if m.group(1).lower() in ("true", "false"):
            return "boolean"
        for src in dict.fromkeys(aliases.values()):
            if m.group(1) in rels.get(src, {}):
                return rels[src][m.group(1)]
        return None
    if re.match(r"(?is)^case\b.*\bthen\s+(true|false)\b.*\bend$", e):
        return "boolean"
    if re.match(r"(?i)^(count)\s*\(", e):
        return "bigint"
    if re.match(r"(?i)^(coalesce|max|min)\s*\(", e):
        inner = split_top(e[e.index("(") + 1:e.rindex(")")])
        for part in inner:
            t = expr_type(part, aliases, rels)
            if t:
                return t
    if re.search(r"->>\s*'[^']*'$", e):
        return "text"
    if re.match(r"(?i)^(exists|not exists)\b|.*\b(is (not )?null|is (not )?true|is (not )?false)$", e) or \
            re.search(r"\s(=|<>|!=|<|>|<=|>=)\s", e) and not re.search(r"(?i)\bcase\b", e):
        return "boolean"
    if re.match(r"(?i)^(json_build_object|jsonb_build_object|json_agg|jsonb_agg|to_jsonb|row_to_json)\s*\(", e):
        return "jsonb" if "jsonb" in e.lower().split("(")[0] else "json"
    if re.match(r"(?i)^(array_agg)\s*\(", e):
        return None
    if re.match(r"(?i)^(to_timestamp|now)\s*\(", e):
        return "timestamp with time zone"
    if re.match(r"(?i)^'.*'$", e):
        return "text"
    return None


def parse_views(sql, rels):
    views = {}
    for m in re.finditer(r'create\s+(?:or\s+replace\s+)?view\s+(?:public\.)?"?([\w]+)"?\s+as\s+(.*?);', sql, re.I | re.S):
        name, body = m.group(1), m.group(2).strip()
        body = re.sub(r"^\(\s*", "", body)
        sel = re.match(r"(?is)select\s+(distinct\s+(on\s*\([^)]*\)\s*)?)?", body)
        if not sel:
            continue
        rest = body[sel.end():]
        fpos = find_top_keyword(rest, "from")
        if fpos < 0:
            continue
        items, tail = rest[:fpos], rest[fpos:]
        aliases = {}
        kw = r"(?:on|where|join|left|right|inner|cross|group|order|limit|union|lateral|using|full|outer|natural|having|window)\b"
        for am in re.finditer(r'(?i)\b(?:from|join)\s+(?:public\.)?("?[\w]+"?)(?:\s+(?:as\s+)?(?!' + kw + r')("?[\w]+"?))?', tail):
            t = unq(am.group(1))
            aliases.setdefault(t, t)
            a = am.group(2)
            if a and unq(a).lower() not in ("on", "where", "join", "left", "right", "inner", "cross", "group",
                                             "order", "limit", "union", "lateral", "using", "full", "outer"):
                aliases.setdefault(unq(a), t)  # first wins: the outer query comes first
        cols = {}
        for item in split_top(items):
            item = item.strip()
            if item == "*":
                for src_table in dict.fromkeys(aliases.values()):
                    cols.update(rels.get(src_table, {}))
                continue
            star = re.fullmatch(r'("?[\w]+"?)\s*\.\s*\*', item)
            if star:
                cols.update(rels.get(aliases.get(unq(star.group(1)), ""), {}))
                continue
            with_as = re.search(r'(?is)\s+as\s+"?([\w]+)"?\s*$', item)
            plain = re.fullmatch(r'(?:"?[\w]+"?\s*\.\s*)?"?([\w]+)"?(?:\s*::\s*[\w ]+(?:\[\])?)?', item)
            bare = re.search(r'(?is)(?<=[\s)])"?([\w]+)"?\s*$', item)
            if with_as:
                out, expr = with_as.group(1), item[:with_as.start()]
            elif plain:
                out, expr = plain.group(1), item
            elif bare and bare.group(1).lower() not in ("end", "true", "false", "null"):
                out, expr = bare.group(1), item[:bare.start()]
            else:
                continue
            cols[out] = expr_type(expr, aliases, rels)
        views[name] = cols
        rels[name] = {k: v for k, v in cols.items() if v}
    return views


# ------------------------------------------------------------ Hasura metadata

def load_types(src):
    # Hasura serves only the files tables.yaml includes; a metadata file left out of it is not served.
    included = re.findall(r'!include\s+"?([^"\s]+\.yaml)', src.show(f"{TABLES}/tables.yaml"))
    tables = {}
    for name in included:
        d = yaml.safe_load(src.show(f"{TABLES}/{name}")) or {}
        tables[d["table"]["name"]] = d
    gqlname = {t: ((d.get("configuration") or {}).get("custom_name") or t) for t, d in tables.items()}
    return tables, gqlname


def build(src):
    sql = strip_comments(src.show(SQL))
    rels = parse_tables(sql)
    views = parse_views(sql, rels)
    tables, gqlname = load_types(src)
    idents, ndocs = src.html5_gql_identifiers()

    types = {}
    for t, d in tables.items():
        sel = [x for x in d.get("select_permissions") or [] if x.get("role") == ROLE]
        if not sel:
            continue
        perm = sel[0]["permission"]
        sqlcols = views.get(t) or rels.get(t) or {}
        cols = perm.get("columns") or []
        if cols == "*":
            cols = list(sqlcols)
        ccn = (d.get("configuration") or {}).get("column_config") or {}
        fields = []
        for c in cols:
            sqlt = sqlcols.get(c)
            fields.append({"name": (ccn.get(c) or {}).get("custom_name") or c,
                           "column": c, "sqlType": sqlt, "type": hasura_scalar(sqlt)})
        relationships = []
        for kind in ("object", "array"):
            for r in d.get(f"{kind}_relationships") or []:
                using = r.get("using") or {}
                target = ((using.get("manual_configuration") or {}).get("remote_table") or {}).get("name")
                fk = using.get("foreign_key_constraint_on")
                if not target and isinstance(fk, dict):
                    target = (fk.get("table") or {}).get("name")
                relationships.append({"name": r["name"], "kind": kind,
                                      "target": gqlname.get(target, target) if target else None})
        q = perm.get("query_root_fields")
        s = perm.get("subscription_root_fields")
        types[gqlname[t]] = {
            "sqlView": t,
            "fields": fields,
            "relationships": relationships,
            "rowFilter": perm.get("filter") or {},
            "limit": perm.get("limit"),
            "allowAggregations": bool(perm.get("allow_aggregations")),
            "queryRootFields": q, "subscriptionRootFields": s,
            "comment": d.get("comment"),
        }

    # html5 usage: top-level names, then follow relationships named in gql documents
    used = {n for n in types if n in idents or f"{n}_aggregate" in idents or f"{n}_stream" in idents}
    via = {n: "root" for n in used}
    changed = True
    while changed:
        changed = False
        for n in sorted(used):  # sorted: a set's order changes from run to run
            for r in types[n]["relationships"]:
                if r["target"] in types and r["name"] in idents and r["target"] not in used:
                    used.add(r["target"])
                    via[r["target"]] = f"{n}.{r['name']}"
                    changed = True
    for n, t in types.items():
        t["html5"] = {"used": n in used, "via": via.get(n),
                      "fieldsReferenced": sorted(f["name"] for f in t["fields"] if n in used and f["name"] in idents)}
    return {"provenance": src.provenance(), "role": ROLE, "html5GqlDocuments": ndocs,
            "types": dict(sorted(types.items()))}


# ------------------------------------------------------------ live schema

def merge_live(schema, path):
    """Fill unknown types and nullability from a live introspection, and check static types."""
    if not os.path.exists(path):
        return
    live = json.load(open(path))
    served = live["moderator"]
    check = {"capturedAt": live["capturedAt"], "serverBuild": live.get("serverBuild"),
             "rolesDiffer": live["moderator"] != live["viewer"],
             "agree": 0, "filled": [], "mismatch": [], "notServed": [], "servedOnly": [], "typesNotServed": []}
    for name, t in schema["types"].items():
        lt = served.get(name)
        if not lt:
            check["typesNotServed"].append(name)
            continue
        known = {f["name"] for f in t["fields"]} | {r["name"] for r in t["relationships"]}
        check["servedOnly"] += [f"{name}.{k}" for k in lt
                                if k not in known and not re.search(r"(_aggregate|_by_pk|_stream)$", k)]
        for f in t["fields"]:
            ft = lt.get(f["name"])
            if ft is None:
                check["notServed"].append(f"{name}.{f['name']}")
                continue
            f["liveType"] = ft
            base = ft[:-1] if ft.endswith("!") else ft
            if f["type"] == "unknown" and "…" not in base:
                f["type"], f["typeSource"] = base, "live"
                check["filled"].append(f"{name}.{f['name']}")
            elif re.fullmatch(re.escape(base).replace("…", r"\w+"), f["type"]):
                check["agree"] += 1  # "…" is a name the depth limit cut off
            elif f["type"] != "unknown":
                check["mismatch"].append(f"{name}.{f['name']}: static {f['type']}, live {ft}")
            f["nonNull"] = ft.endswith("!") and bool(re.fullmatch(re.escape(base).replace("…", r"\w+"), f["type"]))
    schema["liveCheck"] = check


# ------------------------------------------------------------------- writers

def filter_summary(f):
    s = json.dumps(f, separators=(",", ":"))
    keys = sorted(set(re.findall(r'"(X-Hasura-[\w-]+)"', s, re.I)), key=str.lower)
    return ", ".join(k.lower() for k in keys) if keys else ("none" if not f else "static condition")


def write_sdl(schema, path):
    p = schema["provenance"]
    lines = [f"# BigBlueButton client schema, role `{schema['role']}`.",
             f"# Client contract {p['contractVersion']}. Generated by tools/gen_schema.py from {p['describe']} "
             f"({p['commit'][:10]}). Do not edit by hand.",
             "# Derived from Hasura metadata and bbb_schema.sql. Nullability (!) and the types marked",
             "# `# live` come from introspecting a live server (see README.md); `unknown` is neither.",
             "# Each type is also served as <type>_aggregate (where allowed) and <type>_stream.", ""]
    for name, t in schema["types"].items():
        tag = f"used by html5 ({t['html5']['via']})" if t["html5"]["used"] else "not used by html5"
        lines.append(f"# view: {t['sqlView']} | row filter on: {filter_summary(t['rowFilter'])} | {tag}")
        if t.get("comment"):
            lines.append(f"# {t['comment']}")
        lines.append(f"type {name} {{")
        for f in t["fields"]:
            note = "  # live" if f.get("typeSource") == "live" else ""
            lines.append(f"  {f['name']}: {f['type']}{'!' if f.get('nonNull') else ''}{note}")
        for r in t["relationships"]:
            tgt = r["target"] or "unknown"
            lines.append(f"  {r['name']}: {'[' + tgt + '!]!' if r['kind'] == 'array' else tgt}")
        lines += ["}", ""]
    open(path, "w").write("\n".join(lines))


def write_readme(schema, path):
    p = schema["provenance"]
    ts = schema["types"]
    nf = sum(len(t["fields"]) for t in ts.values())
    unk = sum(1 for t in ts.values() for f in t["fields"] if f["type"] == "unknown")
    used = [n for n, t in ts.items() if t["html5"]["used"]]
    nlive = sum(1 for t in ts.values() for f in t["fields"] if f.get("typeSource") == "live")
    out = [
        "# Client schema",
        "",
        f"Client contract **{p['contractVersion']}**. Generated by `tools/gen_schema.py` from BigBlueButton "
        f"`{p['describe']}` (`{p['commit'][:10]}`). Do not edit by hand.",
        "",
        f"- **{len(ts)} types** readable by the `{schema['role']}` role, with **{nf} fields** and "
        f"**{sum(len(t['relationships']) for t in ts.values())} relationships**.",
        f"- **{len(used)} types** are used by the html5 client: requested at the top level or reached through a relationship "
        f"named in one of its {schema['html5GqlDocuments']} GraphQL documents.",
        f"- **{nf - unk - nlive} of {nf} field types** were worked out from `bbb_schema.sql`"
        + (f", **{nlive}** were read from a live server" if nlive else "")
        + (f". **{unk}** are still `unknown`." if unk else ". None is unknown."),
        "- Clients cannot write to any table directly; every change goes through a mutation (see `../mutations`).",
        "",
        "Files: `client-schema.graphql` (readable SDL), `client-schema.json` (full detail, including row filters).",
        "",
        "The **Row filter on** column lists the session variables each view filters by, which is what keeps a "
        "client inside its own meeting and user.",
        "",
        "| Type | Fields | Rels | Row filter on | html5 | Reached via |",
        "| --- | ---: | ---: | --- | :---: | --- |",
    ]
    for n, t in ts.items():
        out.append(f"| `{n}` | {len(t['fields'])} | {len(t['relationships'])} | {filter_summary(t['rowFilter'])} | "
                   f"{'yes' if t['html5']['used'] else '—'} | {t['html5']['via'] or ''} |")
    lc = schema.get("liveCheck")
    if lc:
        nf_checked = lc["agree"] + len(lc["mismatch"])
        out += ["", "## Checked against a live server", "",
                f"`conformance/tools/introspect.mjs` read the schema type by type on {lc['capturedAt']}, from a server "
                f"running `{lc['serverBuild'] or 'unrecorded build'}`, as a moderator and as a viewer "
                "(`introspected.json`). Merged by `tools/gen_schema.py`.", "",
                f"- **{lc['agree']} of {nf_checked}** static types agree with the live schema."
                + ("" if not lc["mismatch"] else f" **{len(lc['mismatch'])} do not:**"),
                *[f"  - `{m}`" for m in lc["mismatch"]],
                f"- **{len(lc['filled'])}** types the static analysis could not work out were taken from the live schema.",
                f"- Moderator and viewer see {'**different**' if lc['rolesDiffer'] else 'the same'} types and fields; "
                "what differs between them is rows, through the row filters above.",
                "- Static, but not served by that server (newer than its build, or removed):",
                *[f"  - type `{x}`" for x in lc["typesNotServed"]],
                *[f"  - field `{x}`" for x in lc["notServed"]],
                ]
        if lc["servedOnly"]:
            out += ["- Served, but not in the static schema:", *[f"  - `{x}`" for x in lc["servedOnly"]]]
    open(path, "w").write("\n".join(out) + "\n")


def generate(src, out, live=True):
    """Write the schema files to <out>. With live, merge <out>/introspected.json if it is there."""
    schema = build(src)
    if live:
        merge_live(schema, os.path.join(out, "introspected.json"))
    os.makedirs(out, exist_ok=True)
    json.dump(schema, open(os.path.join(out, "client-schema.json"), "w"), indent=1)
    write_sdl(schema, os.path.join(out, "client-schema.graphql"))
    write_readme(schema, os.path.join(out, "README.md"))
    return schema


def main():
    repo = sys.argv[1]
    ref = sys.argv[2] if len(sys.argv) > 2 else "HEAD"
    out = sys.argv[3] if len(sys.argv) > 3 else os.path.join(os.path.dirname(__file__), "..", "schema")
    schema = generate(BBBSource(repo, ref), out)
    ts = schema["types"]
    nf = sum(len(t["fields"]) for t in ts.values())
    unk = sum(1 for t in ts.values() for f in t["fields"] if f["type"] == "unknown")
    print(f"types={len(ts)} fields={nf} typed={nf - unk} unknown={unk} "
          f"html5_used={sum(t['html5']['used'] for t in ts.values())}")
    lc = schema.get("liveCheck")
    if lc:
        print(f"live check: agree={lc['agree']} mismatch={len(lc['mismatch'])} filled={len(lc['filled'])} "
              f"not_served={len(lc['notServed'])}+{len(lc['typesNotServed'])} types served_only={len(lc['servedOnly'])}")
        for m in lc["mismatch"]:
            print("  mismatch", m)


if __name__ == "__main__":
    main()
