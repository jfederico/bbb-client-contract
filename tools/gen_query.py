#!/usr/bin/env python3
"""Describe the query language a client may use over the schema: filters, sorting, paging,
aggregates and streams, as Hasura generates them for the bbb_client role.

The rules are derived from the schema part (schema/client-schema.json: each type's columns,
relationships, root fields and whether it allows aggregates) and checked against what a live server
generates (query/introspected.json, written by conformance/tools/introspect-grammar.mjs): every
type's _bool_exp, _order_by, _select_column and _stream_cursor_value_input, the operators of each
scalar's _comparison_exp, and the arguments of plain, _aggregate and _stream root fields. Where the
two differ, the report says so.

Usage: gen_query.py [out dir]   (reads ../schema and <out dir>/introspected.json)
"""
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(__file__))
from bbbsrc import contract_version  # noqa: E402

HERE = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
LOGIC = {"_and": "[{t}_bool_exp!]", "_or": "[{t}_bool_exp!]", "_not": "{t}_bool_exp"}
TABLE_ARGS = {"where": "{t}_bool_exp", "order_by": "[{t}_order_by!]", "limit": "Int", "offset": "Int",
              "distinct_on": "[{t}_select_column!]"}
STREAM_ARGS = {"batch_size": "Int!", "cursor": "[{t}_stream_cursor_input]!", "where": "{t}_bool_exp"}
NUMERIC = {"Int", "numeric", "bigint", "Float", "float8"}


def scalar(f):
    return re.sub(r"[\[\]!]", "", f["type"])


def is_list(f):
    return f["type"].startswith("[") or (f.get("sqlType") or "").endswith("[]")


def targeted(types):
    """type -> the kinds of relationship that reach it."""
    out = {}
    for v in types.values():
        for r in v["relationships"]:
            out.setdefault(r["target"], set()).add(r["kind"])
    return out


def expected(t, types, reach):
    """What Hasura should generate for type t, from the schema part. None: nothing (not served)."""
    rooted = bool(roots(t, types)["query"])
    if not rooted and t not in reach:
        return None
    fields = types[t]["fields"]
    rels = types[t]["relationships"]
    bool_exp = {k: v.format(t=t) for k, v in LOGIC.items()}
    bool_exp.update({f["name"]: f"{scalar(f)}_array_comparison_exp" if is_list(f) else f"{scalar(f)}_comparison_exp"
                     for f in fields})
    order_by = {f["name"]: "order_by" for f in fields}
    for r in rels:
        bool_exp[r["name"]] = f"{r['target']}_bool_exp"
        if r["kind"] == "object":
            order_by[r["name"]] = f"{r['target']}_order_by"
        else:
            # Sorting by an array relationship's aggregate is generated whatever the target allows;
            # filtering by it only where the target allows aggregates.
            order_by[f"{r['name']}_aggregate"] = f"{r['target']}_aggregate_order_by"
            if types[r["target"]].get("allowAggregations"):
                bool_exp[f"{r['name']}_aggregate"] = f"{r['target']}_aggregate_bool_exp"
    # A column enum is needed only where something selects columns: distinct_on on a root field or
    # an array relationship, or an aggregate's count.
    select = sorted(f["name"] for f in fields) if rooted or "array" in reach.get(t, ()) else None
    cursor = {f["name"]: f"[{scalar(f)}!]" if is_list(f) else scalar(f) for f in fields}
    return {"bool_exp": bool_exp, "order_by": order_by, "select_column": select, "stream_cursor_value": cursor}


def roots(t, types):
    v = types[t]
    if v.get("queryRootFields") == [] and v.get("subscriptionRootFields") == []:
        return {"query": [], "subscription": []}
    agg = [f"{t}_aggregate"] if v.get("allowAggregations") else []
    return {"query": [t] + agg, "subscription": [t] + agg + [f"{t}_stream"]}


def compare(exp, live):
    """Differences between the expected and the live input, as readable lines."""
    if live is None:
        return ["not generated"]
    if isinstance(exp, list):
        exp, live = {k: "" for k in exp}, {k: "" for k in live}
    out = []
    for k in sorted(set(exp) | set(live)):
        if k not in live:
            out.append(f"`{k}` expected, not generated")
        elif k not in exp:
            out.append(f"`{k}` generated, not expected")
        elif exp[k] and "…" not in live[k] and live[k].rstrip("!") != exp[k].rstrip("!") and exp[k] != live[k]:
            out.append(f"`{k}`: `{live[k]}`, expected `{exp[k]}`")
    return out


def generate(out_dir, schema_dir=None):
    schema_dir = schema_dir or os.path.join(HERE, "schema")
    schema = json.load(open(os.path.join(schema_dir, "client-schema.json")))
    types = schema["types"]
    live = json.load(open(os.path.join(out_dir, "introspected.json")))
    # The live root fields: from the schema just generated when it has a capture, else the
    # contract's own (drift.py report generates static schemas on both sides).
    roots_file = os.path.join(schema_dir, "introspected.json")
    if not os.path.exists(roots_file):
        roots_file = os.path.join(HERE, "schema", "introspected.json")
    live_roots = json.load(open(roots_file))["moderator"]

    per_type, differences = {}, {}
    reach = targeted(types)
    for t in sorted(types):
        e, r = expected(t, types, reach), roots(t, types)
        lt = live["types"].get(t) or {}
        diffs = {}
        if e is None:
            if any(lt.get(p) for p in ("bool_exp", "order_by", "select_column")):
                diffs["served"] = ["generated, though no root field or relationship reaches it"]
            per_type[t] = {"served": False}
            if diffs:
                differences[t] = diffs
            continue
        for part in ("bool_exp", "order_by", "select_column"):
            if e[part] is None:
                if lt.get(part):
                    diffs[part] = ["generated, not expected"]
                continue
            d = compare(e[part], lt.get(part))
            if d:
                diffs[part] = d
        if r["subscription"]:
            d = compare(e["stream_cursor_value"], lt.get("stream_cursor_value"))
            if d:
                diffs["stream_cursor_value"] = d
        for kind, root in (("query", "query_root"), ("subscription", "subscription_root")):
            have = {x for x in live_roots[root] if re.sub(r"_(aggregate|stream)$", "", x) == t and
                    (x == t or x in (f"{t}_aggregate", f"{t}_stream"))}
            if have != set(r[kind]):
                diffs[f"{kind} roots"] = [f"live `{sorted(have)}`, expected `{r[kind]}`"]
        if diffs:
            differences[t] = diffs
        numeric = sorted(c for c, s in ((f["name"], scalar(f)) for f in types[t]["fields"]) if s in NUMERIC)
        per_type[t] = {
            "served": True,
            "queryRoots": r["query"], "subscriptionRoots": r["subscription"],
            "rowLimit": types[t].get("limit"),
            "filterSort": {"columns": len(types[t]["fields"]), "relationships": len(types[t]["relationships"])},
            "aggregate": bool(types[t].get("allowAggregations")),
            "numericColumns": numeric,
        }

    # Root arguments and aggregate functions, checked on the sample type.
    s = live["sample"]
    root_checks = []
    for kind, field, rule in (("query", s, TABLE_ARGS), ("query", f"{s}_aggregate", TABLE_ARGS),
                              ("subscription", f"{s}_stream", STREAM_ARGS)):
        exp = {k: v.format(t=s) for k, v in rule.items()}
        d = compare(exp, live["rootArgs"][kind].get(field))
        root_checks += [f"`{field}`: {x}" for x in d]

    prov = schema["provenance"]
    result = {
        "provenance": prov,
        "liveCapture": {k: live[k] for k in ("capturedAt", "serverBuild")},
        "rules": {
            "tableArgs": TABLE_ARGS, "streamArgs": STREAM_ARGS, "logic": LOGIC,
            "comparison": {k: sorted(v) if v else None for k, v in live["comparison"].items()},
            "orderBy": live["enums"]["order_by"], "cursorOrdering": live["enums"]["cursor_ordering"],
            "aggregateFunctions": sorted(live["aggregate"]),
            "countArgs": live["aggregate"]["count"],
            "relationshipAggregateFilter": next(iter(live["relAggregate"].values()), {}),
        },
        "types": per_type,
        "differences": differences,
        "rootArgDifferences": root_checks,
    }
    with open(os.path.join(out_dir, "query.json"), "w") as fh:
        json.dump(result, fh, indent=1)
        fh.write("\n")
    with open(os.path.join(out_dir, "README.md"), "w") as fh:
        fh.write(render(result))


def render(r):
    prov, rules, types = r["provenance"], r["rules"], r["types"]
    unserved = [t for t, v in types.items() if not v["served"]]
    types = {t: v for t, v in types.items() if v["served"]}
    rooted = [t for t, v in types.items() if v["queryRoots"]]
    agg_root = [t for t, v in types.items() if f"{t}_aggregate" in v["queryRoots"]]
    rel_only = [t for t, v in types.items() if not v["queryRoots"]]
    capped = {t: v["rowLimit"] for t, v in types.items() if v["rowLimit"]}
    cmp_ = rules["comparison"]
    common = sorted(set.intersection(*(set(v) for k, v in cmp_.items() if v and not k.endswith("_array"))))
    L = [
        "# Query language", "",
        f"Client contract **{contract_version()}**. Generated by `tools/gen_query.py` from `schema/` "
        f"(BigBlueButton `{prov['describe']}`, `{prov['commit'][:10]}`), checked against a live server on "
        f"{r['liveCapture']['capturedAt']} (`introspected.json`). Do not edit by hand.", "",
        "Every query and subscription is Hasura's generated GraphQL over the types in `schema/`. This is the "
        "part of it a client may rely on. Files: `query.json` (the same, for tools), `introspected.json` "
        "(the live capture, written by `conformance/tools/introspect-grammar.mjs`).", "",
        "## Root fields", "",
        f"- **{len(rooted)} types** can be read from the root, as a query or a subscription:",
        "  `T(where, order_by, limit, offset, distinct_on): [T!]!`.",
        f"- **{len(agg_root)} of them** also have `T_aggregate` with the same arguments: "
        + ", ".join(f"`{t}`" for t in agg_root) + ".",
        f"- **Every one of the {len(rooted)}** has `T_stream(batch_size: Int!, cursor: [T_stream_cursor_input]!, "
        "where)`, as a subscription only.",
        f"- **{len(rel_only)} types** are reached only through a relationship of another type: "
        + ", ".join(f"`{t}`" for t in rel_only) + ".",
        *([f"- **Not served at all:** " + ", ".join(f"`{t}`" for t in unserved) + ". `schema/` lists it from its "
            "metadata file, but nothing reaches it: no root field, and no relationship. (For "
            "`breakoutRoom_lastJoinedRoom`, the file is not included in Hasura's `tables.yaml`.)"] if unserved else []),
        "- There is no `T_by_pk`. " + ("No type caps its rows." if not capped else
                                       "Row caps: " + ", ".join(f"`{t}` {n}" for t, n in capped.items()) + "."),
        "- Every row is already limited to the user's own meeting (and where noted in `schema/`, to the user); "
        "a `where` can only narrow it.", "",
        "## `where`: `T_bool_exp`", "",
        "- `_and: [T_bool_exp!]`, `_or: [T_bool_exp!]`, `_not: T_bool_exp`.",
        "- **Each field** of `T`: `{ <operator>: value }`, with the operators of its scalar type below.",
        "- **Each relationship:** the target's `bool_exp`; for an object relationship the row must have one "
        "that matches, for an array relationship at least one.",
        "- **An array relationship whose target allows aggregates** also has `<name>_aggregate`: "
        + ", ".join(f"`{k}`" for k in rules["relationshipAggregateFilter"].get("bool_exp", {})) +
        ". `count` takes " + ", ".join(f"`{k}: {v}`" for k, v in rules["relationshipAggregateFilter"].get("count", {}).items()) + ".",
        "", "| Scalar | Operators |", "| --- | --- |",
        f"| every scalar | {', '.join(f'`{o}`' for o in common)} |",
    ]
    for k, v in sorted(cmp_.items(), key=lambda kv: (kv[0].endswith("_array"), kv[0].lower())):
        if k.endswith("_array"):
            L.append(f"| `{k[:-6]}` list column | {', '.join(f'`{o}`' for o in v)} |" if v else f"| `{k[:-6]}` list column | none |")
            continue
        extra = [o for o in (v or []) if o not in common]
        L.append(f"| `{k}` | {', '.join(f'`{o}`' for o in extra) if extra else '—'} |" if v else f"| `{k}` | none: not filterable |")
    L += ["", "`_in` and `_nin` take a list. `_is_null` takes a `Boolean`. The `String` pattern operators use SQL "
          "`LIKE`/`ILIKE`, `SIMILAR TO` and POSIX regular expressions.", "",
          "## `order_by`: `[T_order_by!]`", "",
          "- **Each field:** " + ", ".join(f"`{o}`" for o in rules["orderBy"]) + ".",
          "- **An object relationship:** the target's `order_by`.",
          "- **An array relationship whose target allows aggregates:** `<name>_aggregate` with `count` and, "
          "per column, `max` and `min`.",
          "- The list is applied in order. `distinct_on` needs `order_by` to start with the same columns.", "",
          "## `limit`, `offset`, `distinct_on`", "",
          "`limit: Int` and `offset: Int` page the rows; `distinct_on: [T_select_column!]` keeps the first row of "
          "each distinct combination of those columns. `T_select_column` is an enum of `T`'s fields.", "",
          "## `T_aggregate`", "",
          "`{ aggregate { ... } nodes { ...T } }`. Under `aggregate`: `count(columns: [T_select_column!], "
          "distinct: Boolean): Int!` for every type; " + ", ".join(f"`{f}`" for f in rules["aggregateFunctions"] if f != "count") +
          " for the numeric columns, each `{ <column> }`.", "",
          "## `T_stream` (subscriptions)", "",
          "- `cursor: [{ initial_value: { <column>: value, ... }, ordering: " +
          " | ".join(f"`{o}`" for o in rules["cursorOrdering"]) + " }]` and `batch_size: Int!`.",
          "- Rows arrive in batches of at most `batch_size`, in cursor order, starting after `initial_value`; "
          "each batch has only rows not sent before. Rows that change after they were sent are not sent again.",
          "- The cursor column should be one whose values only grow, such as a creation time.", ""]
    L += ["## Differences from the live server", ""]
    if not r["differences"] and not r["rootArgDifferences"]:
        L.append("None: every type's generated inputs and root fields match these rules.")
    else:
        L.append("Where what the server generates is not what the rules above give:")
        L.append("")
        for t, parts in r["differences"].items():
            L.append(f"- **`{t}`**: " + "; ".join(f"{p}: {', '.join(d)}" for p, d in parts.items()))
        for x in r["rootArgDifferences"]:
            L.append(f"- {x}")
    L += ["", "## Per type", "", "| Type | Query roots | Subscription roots | Fields | Rels | Numeric columns |",
          "| --- | --- | --- | ---: | ---: | --- |"]
    for t, v in types.items():
        L.append(f"| `{t}` | {', '.join(f'`{x}`' for x in v['queryRoots']) or '—'} | "
                 f"{', '.join(f'`{x}`' for x in v['subscriptionRoots']) or '—'} | {v['filterSort']['columns']} | "
                 f"{v['filterSort']['relationships']} | {', '.join(f'`{x}`' for x in v['numericColumns']) or '—'} |")
    return "\n".join(L) + "\n"


def main():
    out = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, "query")
    generate(out)
    print(f"wrote {out}")


if __name__ == "__main__":
    main()
