#!/usr/bin/env python3
"""Check every GraphQL operation the html5 client sends against the contract.

Each gql`...` document in bigbluebutton-html5/imports is parsed (a small GraphQL parser, no
dependencies) and checked against schema/client-schema.json and mutations/catalogue.json:

  - every root field is a contract type, its _aggregate or its _stream, or a contract mutation;
  - every selected field is a field or relationship of its type;
  - every column named in a where, order_by, distinct_on or cursor is a field of its type;
  - every mutation argument is declared, required ones are sent, and the variable's type matches;
  - every variable type is a GraphQL built-in or something the contract declares.

What fails is what html5 does that the contract does not describe: either a gap in the contract or a
place where html5 leans on something it should not. Reads html5 at the commit the contract records.

Usage: gap_html5.py <bigbluebutton repo> [ref] [out dir]
"""
import collections
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(__file__))
from bbbsrc import BBBSource  # noqa: E402

HERE = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
HTML5 = "bigbluebutton-html5/imports"
MW_CONFIG = "bbb-graphql-middleware/config/Config.go"
BUILTIN = {"String", "Int", "Float", "Boolean", "ID"}
TABLE_ARGS = {"where", "order_by", "limit", "offset", "distinct_on"}
STREAM_ARGS = {"cursor", "batch_size", "where"}
AGG_FUNCS = {"sum", "avg", "max", "min", "stddev", "stddev_pop", "stddev_samp", "var_pop", "var_samp", "variance"}


# ------------------------------------------------------------------------------- GraphQL parser

TOKEN = re.compile(r'''
    (?P<skip>[\s,﻿]+|\#[^\n]*)
  | (?P<block>"""(?:\\"""|[^"]|"(?!""))*""")
  | (?P<string>"(?:\\.|[^"\\\n])*")
  | (?P<spread>\.\.\.)
  | (?P<number>-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)
  | (?P<name>[_A-Za-z][_0-9A-Za-z]*)
  | (?P<punct>[!$&()\:=@\[\]{|}])
''', re.X)


class ParseError(Exception):
    pass


def tokenize(text):
    out, pos = [], 0
    while pos < len(text):
        m = TOKEN.match(text, pos)
        if not m:
            raise ParseError(f"unexpected {text[pos:pos + 20]!r}")
        pos = m.end()
        kind = m.lastgroup
        if kind == "skip":
            continue
        if kind == "block":
            kind = "string"
        out.append((kind, m.group()))
    return out


class Parser:
    """Executable documents only: operations and fragments."""

    def __init__(self, text):
        self.t = tokenize(text)
        self.i = 0

    def peek(self, value=None):
        if self.i >= len(self.t):
            return None if value is None else False
        return self.t[self.i] if value is None else self.t[self.i][1] == value

    def take(self, value=None, kind=None):
        if self.i >= len(self.t):
            raise ParseError("unexpected end")
        tok = self.t[self.i]
        if (value is not None and tok[1] != value) or (kind is not None and tok[0] != kind):
            raise ParseError(f"expected {value or kind}, got {tok[1]!r}")
        self.i += 1
        return tok[1]

    def document(self):
        defs = []
        while self.i < len(self.t):
            defs.append(self.definition())
        return defs

    def definition(self):
        if self.peek("{"):
            return {"kind": "query", "name": None, "vars": {}, "sel": self.selset()}
        word = self.take(kind="name")
        if word == "fragment":
            name = self.take(kind="name")
            self.take("on")
            on = self.take(kind="name")
            self.directives()
            return {"kind": "fragment", "name": name, "on": on, "sel": self.selset()}
        if word not in ("query", "mutation", "subscription"):
            raise ParseError(f"unexpected {word!r}")
        name = self.take(kind="name") if self.peek() and self.peek()[0] == "name" else None
        vars_ = {}
        if self.peek("("):
            self.take("(")
            while not self.peek(")"):
                self.take("$")
                v = self.take(kind="name")
                self.take(":")
                vars_[v] = self.type_ref()
                if self.peek("="):
                    self.take("=")
                    self.value()
                self.directives()
            self.take(")")
        self.directives()
        return {"kind": word, "name": name, "vars": vars_, "sel": self.selset()}

    def type_ref(self):
        if self.peek("["):
            self.take("[")
            inner = self.type_ref()
            self.take("]")
            t = f"[{inner}]"
        else:
            t = self.take(kind="name")
        if self.peek("!"):
            self.take("!")
            t += "!"
        return t

    def directives(self):
        out = []
        while self.peek("@"):
            self.take("@")
            out.append(self.take(kind="name"))
            if self.peek("("):
                self.args()
        return out

    def selset(self):
        self.take("{")
        out = []
        while not self.peek("}"):
            out.append(self.selection())
        self.take("}")
        return out

    def selection(self):
        if self.peek("..."):
            self.take("...")
            if self.peek("on"):
                self.take("on")
                on = self.take(kind="name")
                self.directives()
                return {"kind": "inline", "on": on, "sel": self.selset()}
            if self.peek("@") or self.peek("{"):
                self.directives()
                return {"kind": "inline", "on": None, "sel": self.selset()}
            name = self.take(kind="name")
            self.directives()
            return {"kind": "spread", "name": name}
        name = self.take(kind="name")
        alias = None
        if self.peek(":"):
            self.take(":")
            alias, name = name, self.take(kind="name")
        args = self.args() if self.peek("(") else {}
        dirs = self.directives()
        sel = self.selset() if self.peek("{") else None
        return {"kind": "field", "name": name, "alias": alias, "args": args, "dirs": dirs, "sel": sel}

    def args(self):
        self.take("(")
        out = {}
        while not self.peek(")"):
            k = self.take(kind="name")
            self.take(":")
            out[k] = self.value()
        self.take(")")
        return out

    def value(self):
        kind, text = self.peek()
        if text == "$":
            self.take("$")
            return ("var", self.take(kind="name"))
        if text == "[":
            self.take("[")
            items = []
            while not self.peek("]"):
                items.append(self.value())
            self.take("]")
            return ("list", items)
        if text == "{":
            self.take("{")
            obj = {}
            while not self.peek("}"):
                k = self.take(kind="name")
                self.take(":")
                obj[k] = self.value()
            self.take("}")
            return ("obj", obj)
        self.take()
        if kind == "name" and text not in ("true", "false", "null"):
            return ("enum", text)
        return ("lit", text)


# ------------------------------------------------------------------------------------- checker

class Checker:
    def __init__(self, schema, catalogue, middleware_streams=(), streams=None, query=None):
        self.query = query
        self.middleware_streams = set(middleware_streams)
        self.streams = {s["operation"]: s for s in (streams or {}).get("streams", [])}
        self.stream_types = (streams or {}).get("types", {})
        self.served_by_middleware = []      # (file, operation, roots)
        self.types = schema["types"]
        self.mutations = catalogue["mutations"]
        self.parsing = catalogue.get("parsing")
        self.known_types = set(self.types) | set(catalogue.get("inputTypes", {})) | BUILTIN
        for m in self.mutations.values():
            for a in m["args"]:
                self.known_types.add(re.sub(r"[\[\]!]", "", a["type"]))
        for t in self.types.values():
            for f in t["fields"]:
                self.known_types.add(re.sub(r"[\[\]!]", "", f.get("liveType") or f["type"]))
        if query:
            for t, v in query["types"].items():
                if v.get("served"):
                    self.known_types |= {f"{t}_{x}" for x in ("bool_exp", "order_by", "select_column",
                                                              "stream_cursor_input", "stream_cursor_value_input")}
            self.known_types |= {"order_by", "cursor_ordering"} | {f"{k}_comparison_exp" for k in query["rules"]["comparison"]}
        self.gaps = []                       # (kind, file, operation, detail)
        self.used_types = collections.defaultdict(set)   # type -> fields html5 selects
        self.grammar = collections.Counter()  # Hasura query features html5 relies on
        self.unknown_var_types = collections.defaultdict(set)
        self.fragments = {}

    # -- helpers
    def gap(self, kind, detail):
        self.gaps.append((kind, self.file, self.op, detail))

    def offers_root(self, t, field, kind):
        """Whether the query part offers this root field for the operation's kind."""
        if not self.query:
            return True
        q = self.query["types"].get(t, {})
        return field in q.get("subscriptionRoots" if kind == "subscription" else "queryRoots", [])

    def check_operator(self, t, col, op, where):
        if not self.query:
            return
        f = next(x for x in self.types[t]["fields"] if x["name"] == col)
        base = re.sub(r"[\[\]!]", "", f["type"])
        key = base + "_array" if f["type"].startswith("[") or (f.get("sqlType") or "").endswith("[]") else base
        ops = self.query["rules"]["comparison"].get(key)
        if ops is not None and op not in ops:
            self.gap("Operator not in the query language", f"{where} `{col}: {{{op}}}` (`{key}`)")

    def fields_of(self, t):
        return {f["name"] for f in self.types[t]["fields"]}

    def rels_of(self, t):
        return {r["name"]: r for r in self.types[t]["relationships"]}

    # -- documents
    def check_document(self, file, defs):
        self.file = file
        for d in defs:
            if d["kind"] == "fragment":
                continue
            self.op = d["name"] or "(anonymous)"
            self.vars = d["vars"]
            for v, t in d["vars"].items():
                base = re.sub(r"[\[\]!]", "", t)
                if base not in self.known_types:
                    self.unknown_var_types[base].add(self.op)
            if d["name"] in self.middleware_streams:
                roots = [f["name"] for f in self.expand(d["sel"])]
                self.served_by_middleware.append((file, d["name"], roots))
                self.check_stream(d)
                continue
            if (d["name"] or "").startswith("Patched_") and d["name"][8:] in self.middleware_streams:
                self.gap("Middleware stream under a Patched_ name", f"`{d['name']}` goes to Hasura, not the stream")
            if d["kind"] == "mutation":
                self.check_mutation(d)
            else:
                for f in self.expand(d["sel"]):
                    self.check_root(f, d["kind"])

    def expand(self, sel):
        """Fields of a selection set, with fragment spreads and inline fragments flattened."""
        for s in sel:
            if s["kind"] == "field":
                yield s
            elif s["kind"] == "inline":
                yield from self.expand(s["sel"])
            else:
                frag = self.fragments.get(s["name"])
                if frag is None:
                    self.gap("Fragment not found", f"`...{s['name']}`")
                else:
                    yield from self.expand(frag["sel"])

    def check_root(self, f, kind):
        name = f["name"]
        if name == "__typename":
            return
        root_type = name if name in self.types else re.sub(r"_(aggregate|stream)$", "", name)
        if root_type in self.types and not self.offers_root(root_type, name, kind):
            self.gap("Root field the query language does not offer", f"`{name}` ({kind})")
        if name in self.types:
            self.grammar["table query"] += 1
            self.check_table_args(name, f["args"], TABLE_ARGS, f"`{name}`")
            self.check_selection(name, f["sel"], name)
        elif name.endswith("_aggregate") and name[:-10] in self.types:
            t = name[:-10]
            self.grammar["_aggregate"] += 1
            if not self.types[t].get("allowAggregations"):
                self.gap("Aggregate the contract does not allow", f"`{name}`")
            self.check_table_args(t, f["args"], TABLE_ARGS, f"`{name}`")
            self.check_aggregate(t, f["sel"], name)
        elif name.endswith("_stream") and name[:-7] in self.types:
            t = name[:-7]
            self.grammar["_stream"] += 1
            if kind != "subscription":
                self.gap("_stream outside a subscription", f"`{name}`")
            self.check_table_args(t, f["args"], STREAM_ARGS, f"`{name}`")
            self.check_selection(t, f["sel"], name)
        else:
            self.gap("Root field not in the contract", f"`{name}` ({kind})")

    def check_selection(self, t, sel, path):
        if not sel:
            return
        cols, rels = self.fields_of(t), self.rels_of(t)
        for f in self.expand(sel):
            n = f["name"]
            if n == "__typename":
                continue
            if n in cols:
                self.used_types[t].add(n)
                if f["args"]:
                    ftype = next(x for x in self.types[t]["fields"] if x["name"] == n)
                    if set(f["args"]) == {"path"} and re.sub(r"[!]", "", ftype.get("liveType") or ftype["type"]) in ("json", "jsonb"):
                        self.grammar["path on a json column"] += 1
                    else:
                        self.gap("Arguments on a column", f"`{path}.{n}({', '.join(f['args'])})`")
            elif n in rels:
                self.used_types[t].add(n)
                target = rels[n]["target"]
                if rels[n]["kind"] == "array":
                    self.check_table_args(target, f["args"], TABLE_ARGS, f"`{path}.{n}`")
                elif f["args"]:
                    self.gap("Arguments on an object relationship", f"`{path}.{n}`")
                self.check_selection(target, f["sel"], f"{path}.{n}")
            elif n.endswith("_aggregate") and n[:-10] in rels and rels[n[:-10]]["kind"] == "array":
                target = rels[n[:-10]]["target"]
                self.grammar["relationship _aggregate"] += 1
                if not self.types[target].get("allowAggregations"):
                    self.gap("Aggregate the contract does not allow", f"`{path}.{n}`")
                self.check_table_args(target, f["args"], TABLE_ARGS, f"`{path}.{n}`")
                self.check_aggregate(target, f["sel"], f"{path}.{n}")
            else:
                self.gap("Field not in the contract", f"`{path}.{n}` (type `{t}`)")

    def check_aggregate(self, t, sel, path):
        for f in self.expand(sel or []):
            if f["name"] == "aggregate":
                for a in self.expand(f["sel"] or []):
                    if a["name"] == "count":
                        self.grammar["aggregate count"] += 1
                        cols = a["args"].get("columns")
                        if cols:
                            self.check_columns(t, cols, f"`{path}` count columns")
                    elif a["name"] in AGG_FUNCS:
                        self.grammar[f"aggregate {a['name']}"] += 1
                        for c in self.expand(a["sel"] or []):
                            if c["name"] not in self.fields_of(t):
                                self.gap("Field not in the contract", f"`{path}.aggregate.{a['name']}.{c['name']}`")
                    elif a["name"] != "__typename":
                        self.gap("Unknown aggregate function", f"`{path}.aggregate.{a['name']}`")
            elif f["name"] == "nodes":
                self.check_selection(t, f["sel"], f"{path}.nodes")
            elif f["name"] != "__typename":
                self.gap("Field not in the contract", f"`{path}.{f['name']}` (aggregate)")

    def check_table_args(self, t, args, allowed, where):
        for k, v in args.items():
            if k not in allowed:
                self.gap("Argument not in the query grammar", f"{where}({k}:)")
                continue
            self.grammar[k] += 1
            if v[0] == "var":
                self.grammar[f"{k} as a variable"] += 1
                continue
            if k == "where":
                self.check_where(t, v, where)
            elif k == "order_by":
                for item in (v[1] if v[0] == "list" else [v]):
                    self.check_order(t, item, where)
            elif k == "distinct_on":
                self.check_columns(t, v, f"{where} distinct_on")
            elif k == "cursor":
                for item in (v[1] if v[0] == "list" else [v]):
                    if item[0] == "obj":
                        init = item[1].get("initial_value")
                        if init and init[0] == "obj":
                            for c in init[1]:
                                if c not in self.fields_of(t):
                                    self.gap("Column not in the contract", f"{where} cursor `{c}`")

    def check_columns(self, t, v, where):
        for item in (v[1] if v[0] == "list" else [v]):
            if item[0] == "enum" and item[1] not in self.fields_of(t):
                self.gap("Column not in the contract", f"{where} `{item[1]}`")

    def check_where(self, t, v, where):
        if v[0] == "var":
            self.grammar["where as a variable"] += 1
            return
        if v[0] != "obj":
            return
        rels = self.rels_of(t)
        for k, sub in v[1].items():
            if k in ("_and", "_or"):
                for item in (sub[1] if sub[0] == "list" else [sub]):
                    self.check_where(t, item, where)
            elif k == "_not":
                self.check_where(t, sub, where)
            elif k in rels:
                self.grammar["where through a relationship"] += 1
                self.used_types[rels[k]["target"]].add("(filter)")
                self.check_where(rels[k]["target"], sub, where)
            elif k.endswith("_aggregate") and k[:-10] in rels:
                self.grammar["where on an aggregate"] += 1
            elif k in self.fields_of(t):
                if sub[0] == "obj":
                    for op in sub[1]:
                        self.grammar[f"where {op}"] += 1
                        self.check_operator(t, k, op, where)
            else:
                self.gap("Column not in the contract", f"{where} where `{k}` (type `{t}`)")

    def check_order(self, t, v, where):
        if v[0] != "obj":
            return
        rels = self.rels_of(t)
        for k, sub in v[1].items():
            if k in rels:
                self.check_order(rels[k]["target"], sub, where)
            elif k.endswith("_aggregate") and k[:-10] in rels and rels[k[:-10]]["kind"] == "array":
                self.grammar["order_by an aggregate"] += 1
            elif k not in self.fields_of(t):
                self.gap("Column not in the contract", f"{where} order_by `{k}` (type `{t}`)")
            elif sub[0] == "enum" and self.query and sub[1] not in self.query["rules"]["orderBy"]:
                self.gap("Sort order not in the query language", f"{where} order_by `{k}: {sub[1]}`")

    def check_stream(self, d):
        spec = self.streams.get(d["name"])
        if spec is None:
            self.gap("Middleware stream not in the contract", f"`{d['name']}`")
            return
        for f in self.expand(d["sel"]):
            if f["name"] != spec["root"]:
                self.gap("Middleware stream root differs", f"`{f['name']}`, the middleware sends `{spec['root']}`")
                continue
            if f["args"]:
                self.grammar["arguments on a middleware stream (not read)"] += 1
            self.check_stream_selection(spec["typename"], f["sel"], f["name"])

    def check_stream_selection(self, tn, sel, path):
        fields = self.stream_types.get(tn, {})
        for f in self.expand(sel or []):
            if f["name"] == "__typename":
                continue
            v = fields.get(f["name"], "missing")
            if v == "missing":
                self.gap("Field the middleware stream does not send", f"`{path}.{f['name']}`")
            elif isinstance(v, dict):
                self.check_stream_selection(v["object"], f["sel"], f"{path}.{f['name']}")

    def check_mutation(self, d):
        fields = list(self.expand(d["sel"]))
        if len(fields) > 1:
            self.gap("More than one mutation in an operation", ", ".join(f"`{f['name']}`" for f in fields))
        for f in fields:
            m = self.mutations.get(f["name"])
            if m is None:
                self.gap("Mutation not in the contract", f"`{f['name']}`")
                continue
            if f["sel"]:
                self.gap("Selection on a mutation that returns a scalar", f"`{f['name']}`")
            declared = {a["name"]: a["type"] for a in m["args"]}
            for a, v in f["args"].items():
                if a not in declared:
                    if a in (m.get("validatedButNotDeclared") or []):
                        self.gap("Argument the handler reads, missing from actions.graphql",
                                 f"`{f['name']}({a}:)`, listed in `mutations/README.md`")
                    else:
                        self.gap("Argument not declared", f"`{f['name']}({a}:)`")
                elif v[0] != "var":
                    shown = v[1] if v[0] in ("lit", "enum") else v[0]
                    self.gap("Argument sent as a literal, not a variable",
                             f"`{f['name']}({a}: {shown})`" + (", an enum value where the argument is a string"
                                                               if v[0] == "enum" and declared[a].startswith("String") else ""))
                else:
                    sent = self.vars.get(v[1])
                    if sent is None:
                        self.gap("Variable not defined", f"`{f['name']}({a}: ${v[1]})`")
                    elif sent.rstrip("!") != declared[a].rstrip("!"):
                        self.gap("Variable type differs from the declared argument",
                                 f"`{f['name']}({a}:)` sends `{sent}`, declared `{declared[a]}`")
                    elif declared[a].endswith("!") and not sent.endswith("!"):
                        self.gap("Nullable variable for a required argument",
                                 f"`{f['name']}({a}:)` sends `{sent}`, declared `{declared[a]}`")
            for a, t in declared.items():
                if t.endswith("!") and a not in f["args"]:
                    self.gap("Required argument not sent", f"`{f['name']}` omits `{a}: {t}`")


# ------------------------------------------------------------------------------------- report

def extract(src):
    """Every gql`...` document in html5: [(file, text, dynamic)]."""
    out = []
    for p in src.ls(HTML5):
        if re.search(r"\.(ts|tsx|js|jsx)$", p):
            text = src.show(p)
            for d in re.findall(r"gql\s*`(.*?)`", text, re.S):
                out.append((p, d, ("patched" if "Patched_" in text else "plugin") if "${" in d else None))
    return out


def generate(src, out_dir, contract_root=HERE):
    schema = json.load(open(os.path.join(contract_root, "schema", "client-schema.json")))
    catalogue = json.load(open(os.path.join(contract_root, "mutations", "catalogue.json")))
    config = src.show(MW_CONFIG)
    block = re.search(r"StreamingSubscriptionsManagedByMiddleware = \[\]string\{(.*?)\}", config, re.S)
    consts = dict(re.findall(r'(Op\w+)\s*=\s*"([^"]+)"', config))
    streams = [consts[c] for c in re.findall(r"Op\w+", block.group(1))] if block else []
    spath = os.path.join(contract_root, "streams", "streams.json")
    qpath = os.path.join(contract_root, "query", "query.json")
    chk = Checker(schema, catalogue, streams, json.load(open(spath)) if os.path.exists(spath) else None,
                  json.load(open(qpath)) if os.path.exists(qpath) else None)
    docs = extract(src)
    parsed, dynamic, failed = [], [], []
    for file, text, dyn in docs:
        if dyn:
            dynamic.append((file, dyn))
            continue
        try:
            parsed.append((file, Parser(text).document()))
        except ParseError as e:
            failed.append((file, str(e)))
    for _, defs in parsed:
        for d in defs:
            if d["kind"] == "fragment":
                chk.fragments[d["name"]] = d
    counts = collections.Counter()
    for file, defs in parsed:
        for d in defs:
            counts[d["kind"]] += 1
        chk.check_document(file, defs)

    ops_total = sum(v for k, v in counts.items() if k != "fragment")
    ops_with_gaps = {(g[1], g[2]) for g in chk.gaps}
    by_kind = collections.defaultdict(list)
    for kind, file, op, detail in chk.gaps:
        by_kind[kind].append((file, op, detail))

    # The contract's own reading of html5 (identifiers), against this parse.
    mw_types = {re.sub(r"_stream$", "", r) for _, _, roots in chk.served_by_middleware for r in roots}
    scan_used = {t for t, v in schema["types"].items() if v.get("html5", {}).get("used")} - mw_types
    parse_used = set(chk.used_types)
    mut_scan = {m for m, v in catalogue["mutations"].items() if v.get("html5Uses")}
    mut_parse = set()
    for _, defs in parsed:
        for d in defs:
            if d["kind"] == "mutation":
                mut_parse |= {s["name"] for s in d["sel"] if s["kind"] == "field"}

    os.makedirs(out_dir, exist_ok=True)
    prov = src.provenance()
    result = {
        "provenance": prov,
        "documents": len(docs), "operations": dict(counts), "dynamic": sorted(set(dynamic)),
        "servedByMiddleware": [{"file": f, "operation": o, "roots": r} for f, o, r in sorted(chk.served_by_middleware)],
        "middlewareStreams": streams,
        "unparsed": failed,
        "operationsWithGaps": len(ops_with_gaps), "operationsTotal": ops_total,
        "gaps": {k: [{"file": f, "operation": o, "detail": d} for f, o, d in sorted(v)] for k, v in sorted(by_kind.items())},
        "queryGrammar": dict(sorted(chk.grammar.items())),
        "variableTypesNotInContract": {k: sorted(v) for k, v in sorted(chk.unknown_var_types.items())},
        "crossCheck": {
            "typesScanOnly": sorted(scan_used - parse_used), "typesParseOnly": sorted(parse_used - scan_used),
            "mutationsScanOnly": sorted(mut_scan - mut_parse), "mutationsParseOnly": sorted(mut_parse - mut_scan),
        },
    }
    with open(os.path.join(out_dir, "gaps.json"), "w") as fh:
        json.dump(result, fh, indent=1)
        fh.write("\n")
    with open(os.path.join(out_dir, "README.md"), "w") as fh:
        fh.write(render(result, prov))


def render(r, prov):
    ops = r["operations"]
    L = [
        "# html5 against the contract", "",
        f"Client contract **{prov['contractVersion']}**. Generated by `tools/gap_html5.py` from BigBlueButton "
        f"`{prov['describe']}` (`{prov['commit'][:10]}`). Do not edit by hand.", "",
        "Every GraphQL document in `bigbluebutton-html5/imports` is parsed and checked against `schema/` and "
        "`mutations/`. A gap is something html5 sends that the contract does not describe. Each one is either "
        "missing from the contract or a place where html5 leans on more than a contract client may.", "",
        f"- **{r['documents']} documents**: {ops.get('query', 0)} queries, {ops.get('subscription', 0)} subscriptions, "
        f"{ops.get('mutation', 0)} mutations and {ops.get('fragment', 0)} fragments.",
        f"- **{r['operationsTotal'] - r['operationsWithGaps']} of {r['operationsTotal']} operations** check clean; "
        f"**{r['operationsWithGaps']}** have at least one gap.",
    ]
    plugin = [f for f, why in r["dynamic"] if why == "plugin"]
    patched = [f for f, why in r["dynamic"] if why == "patched"]
    if patched:
        L.append("- " + ", ".join(f"`{f.split('/')[-1]}`" for f in patched) + " renames subscriptions to `Patched_<name>` "
                 "at run time, to receive JSON patches (`transport/websocket.md`). The documents it renames are checked "
                 "under their own names.")
    if plugin:
        L.append(f"- **{len(plugin)} files run a document a plugin supplies**, as the user: "
                 + ", ".join(f"`{'/'.join(f.split('/')[-2:])}`" for f in plugin) + ". Whatever a plugin sends is "
                 "outside the contract.")
    if r["servedByMiddleware"]:
        L.append(f"- **{len(r['servedByMiddleware'])} subscriptions are answered by bbb-graphql-middleware itself**, "
                 "not by Hasura. See below.")
    if r["unparsed"]:
        L.append(f"- **{len(r['unparsed'])} documents did not parse**: "
                 + "; ".join(f"`{f}` ({e})" for f, e in r["unparsed"]) + ".")
    L += ["", "## Gaps", ""]
    if not r["gaps"]:
        L.append("None.")
    else:
        L += ["| Kind | Count |", "| --- | ---: |"]
        L += [f"| {k} | {len(v)} |" for k, v in r["gaps"].items()]
        for k, v in r["gaps"].items():
            L += ["", f"### {k}", "", "| Operation | File | Detail |", "| --- | --- | --- |"]
            L += [f"| `{g['operation']}` | `{g['file'].replace('bigbluebutton-html5/imports/', '')}` | {g['detail']} |" for g in v]
    if r["servedByMiddleware"]:
        L += ["", "## Subscriptions the middleware answers itself", "",
              "bbb-graphql-middleware serves these from its own Redis events, chosen by the operation name "
              f"(`StreamingSubscriptionsManagedByMiddleware` in `{MW_CONFIG}`): a client must use these names. They "
              "are described in `streams/`, and html5's documents for them are checked against it above.", "",
              "| Operation | Root | File |", "| --- | --- | --- |"]
        L += [f"| `{x['operation']}` | {', '.join(f'`{y}`' for y in x['roots'])} | "
              f"`{x['file'].replace('bigbluebutton-html5/imports/', '')}` |" for x in r["servedByMiddleware"]]
    L += ["", "## The query language html5 uses", "",
          "Hasura's `where`, `order_by`, `limit`, `offset`, `distinct_on`, `_aggregate` and `_stream`, described in "
          "`query/`. Root fields, filter operators and sort orders are checked against it above. html5 uses:", "",
          "| Feature | Uses |", "| --- | ---: |"]
    L += [f"| `{k}` | {v} |" for k, v in r["queryGrammar"].items()]
    if r["variableTypesNotInContract"]:
        L += ["", "Variable types html5 declares that the contract does not list by name. They are Hasura's generated "
              "inputs, whose shape `query/` gives by rule (`T_bool_exp`, `T_order_by`, ...):", "",
              "| Type | Operations |", "| --- | --- |"]
        L += [f"| `{k}` | {', '.join(f'`{o}`' for o in v)} |" for k, v in r["variableTypesNotInContract"].items()]
    cc = r["crossCheck"]
    L += ["", "## Against the contract's own reading of html5", "",
          "`schema/` and `mutations/` mark what html5 uses by scanning identifiers in its documents. This parse "
          "follows the documents' structure instead; types only the middleware's streams name are left out. "
          "Where they differ:", ""]
    rows = [("Types the scan marks used, not reached here", cc["typesScanOnly"]),
            ("Types reached here, not marked used", cc["typesParseOnly"]),
            ("Mutations the scan marks used, not sent here", cc["mutationsScanOnly"]),
            ("Mutations sent here, not marked used", cc["mutationsParseOnly"])]
    if not any(v for _, v in rows):
        L.append("No differences.")
    else:
        L += ["| | |", "| --- | --- |"]
        L += [f"| {k} | {', '.join(f'`{x}`' for x in v) or '—'} |" for k, v in rows]
    L += ["", "## Not covered", "",
          "- What html5 puts in a mutation's object arguments at run time. For example, it sends `allPages` and "
          "`presId` in each `breakoutRoomCreate` room, which the `BreakoutRoom` input does not declare. This report "
          "reads documents, not the code that fills their variables.",
          "- What html5 reads outside GraphQL: its settings (`clientSettings`), the BBB API and web endpoints, and "
          "media (LiveKit, FreeSWITCH).", ""]
    return "\n".join(L)


def main():
    repo = sys.argv[1] if len(sys.argv) > 1 else "."
    if len(sys.argv) > 2:
        ref = sys.argv[2]
    else:
        ref = json.load(open(os.path.join(HERE, "schema", "client-schema.json")))["provenance"]["commit"]
    out = sys.argv[3] if len(sys.argv) > 3 else os.path.join(HERE, "html5")
    generate(BBBSource(repo, ref), out)
    print(f"wrote {out}")


if __name__ == "__main__":
    main()
