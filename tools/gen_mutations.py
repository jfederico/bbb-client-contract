#!/usr/bin/env python3
"""Generate the client mutation catalogue from BigBlueButton's Hasura actions and bbb-graphql-actions.

At runtime bbb-graphql-middleware sends mutations straight to bbb-graphql-actions; Hasura's
actions.graphql is NOT on that path. The handlers' input validation is therefore the effective
argument contract, and actions.graphql is reported against it.

For each mutation: GraphQL arguments (actions.graphql), allowed roles (actions.yaml), the role
checks and input validation done in bbb-graphql-actions/src/actions/<name>.ts, the Akka message(s)
it publishes, and whether the html5 client uses it. Checks done later inside Akka are NOT visible
here and need a manual review.

Usage: gen_mutations.py <bigbluebutton repo> [ref] [out dir]
"""
import json
import os
import re
import sys

import yaml

sys.path.insert(0, os.path.dirname(__file__))
from bbbsrc import BBBSource  # noqa: E402

GQL = "bbb-graphql-server/metadata/actions.graphql"
YAML = "bbb-graphql-server/metadata/actions.yaml"
ACTIONS = "bbb-graphql-actions/src/actions"
ROLE = "bbb_client"
MW_ACTIONS = "bbb-graphql-middleware/internal/gql_actions"

# How the middleware reads a mutation's name and arguments, by the function that does it.
PARSING = {
    "regularExpressions": ("func parseGraphQLMutation(",
                           "The middleware reads mutations with regular expressions, not a GraphQL parser: **send "
                           "one mutation per operation and pass every argument as a `$variable`.** Inline literals "
                           "reach the handler as raw text, and object values break. " + "[jfederico/bigbluebutton#6](https://github.com/jfederico/bigbluebutton/issues/6)" + " proposes a GraphQL "
                           "parser."),
    "graphqlParser": ("func resolveMutation(",
                      "The middleware reads mutations with a GraphQL parser: the operation `operationName` chooses, "
                      "fragments, aliases, `@skip`/`@include`, and arguments as literals of their types or as "
                      "`$variables` with their defaults. **One mutation per operation**: an operation with more "
                      "than one is refused and none runs. A `null` literal does not parse (graphql-go v0.8.1)."),
}

GUARDS = {
    "throwErrorIfNotModerator": "moderator",
    "throwErrorIfNotPresenter": "presenter",
    "throwErrorIfNotPresenterNorModerator": "presenter or moderator",
}
AREAS = ["allUsers", "breakoutRoom", "camera", "caption", "chat", "externalVideo", "guestUsers",
         "mediaGroup", "meetingLayout", "meeting", "plugin", "poll", "presAnnotation", "presentation",
         "sharedNotes", "timer", "user"]
AREA_LABEL = {"presAnnotation": "presentation", "meetingLayout": "meeting", "allUsers": "user"}


def area_of(name):
    for a in sorted(AREAS, key=len, reverse=True):
        if name.startswith(a):
            return AREA_LABEL.get(a, a)
    return re.match(r"[a-z]+", name).group(0)


def parse_graphql(text):
    muts, inputs = {}, {}
    for m in re.finditer(r"type\s+Mutation\s*\{\s*(\w+)\s*(\((.*?)\))?\s*:\s*([\w\[\]!]+)\s*\}", text, re.S):
        args = []
        for a in re.finditer(r"(\w+)\s*:\s*([\w\[\]!]+)", m.group(3) or ""):
            args.append({"name": a.group(1), "type": a.group(2)})
        muts[m.group(1)] = {"args": args, "returns": m.group(4)}
    for m in re.finditer(r"input\s+(\w+)\s*\{(.*?)\}", text, re.S):
        inputs[m.group(1)] = [{"name": a.group(1), "type": a.group(2)}
                              for a in re.finditer(r"(\w+)\s*:\s*([\w\[\]!]+)", m.group(2))]
    return muts, inputs


def parse_handler(ts):
    guards = sorted({GUARDS[g] for g in GUARDS if re.search(r"\b" + g + r"\s*\(", ts)})
    validated = []
    # Each throwErrorIfInvalidInput(<target>, [...]) call checks the fields that follow it, up to the next
    # call. A target other than `input` is a value inside an argument (an item of a list, or a json
    # argument's object), so its fields are nested, not arguments.
    calls = [(c.start(), c.group(1)) for c in re.finditer(r"throwErrorIfInvalidInput\(\s*(\w+)", ts)]
    for m in re.finditer(r"\{\s*name\s*:\s*['\"](\w+)['\"]\s*,\s*type\s*:\s*['\"](\w+)['\"]\s*,\s*required\s*:\s*(true|false)", ts):
        target = next((t for pos, t in reversed(calls) if pos < m.start()), "input")
        v = {"name": m.group(1), "type": m.group(2), "required": m.group(3) == "true"}
        if target != "input":
            v["in"] = target
        validated.append(v)
    other_checks = sorted({g for g in re.findall(r"\b(throwErrorIf\w+)\s*\(", ts)
                           if g not in GUARDS and g != "throwErrorIfInvalidInput"})
    errors = sorted(set(re.findall(r"new\s+ValidationError\(\s*[`'\"](.*?)[`'\"]\s*,\s*(\d+)", ts)))
    events = sorted(set(re.findall(r"[`'\"]([A-Z][A-Za-z0-9]+(?:Msg|Cmd|Evt|Req|Request))[`'\"]", ts)))
    session_vars = sorted(set(v.lower() for v in re.findall(r"['\"](x-hasura-[\w-]+)['\"]", ts, re.I)))
    return {"roleGuard": guards or ["any participant"], "validatedInput": validated,
            "otherChecks": other_checks, "explicitErrors": [{"message": e, "status": int(s)} for e, s in errors],
            "akkaMessages": events, "sessionVariables": session_vars}


def mutation_parsing(src):
    """How the middleware reads mutations at this ref: a key of PARSING, or "unknown"."""
    code = "".join(src.show(p) for p in src.ls(MW_ACTIONS) if p.endswith(".go") and not p.endswith("_test.go"))
    for name, (marker, _) in PARSING.items():
        if marker in code:
            return name
    return "unknown"


def build(src):
    muts, inputs = parse_graphql(src.show(GQL))
    meta = {a["name"]: a for a in (yaml.safe_load(src.show(YAML)) or {}).get("actions") or []}
    handlers = {os.path.basename(p)[:-3]: p for p in src.ls(ACTIONS)
                if p.endswith(".ts") and not p.endswith(".test.ts")}
    idents, ndocs = src.html5_gql_identifiers()
    html5_args = {}
    for doc in src.html5_docs:
        if not re.search(r"\bmutation\b", doc):
            continue
        for m in re.finditer(r"\b(\w+)\s*\(([^()]*)\)", doc):
            if m.group(1) in muts or m.group(1) in meta:
                html5_args.setdefault(m.group(1), set()).update(re.findall(r"(\w+)\s*:", m.group(2)))

    catalogue, issues = {}, []
    for name in sorted(set(muts) | set(meta) | set(handlers)):
        m = meta.get(name, {})
        roles = [p.get("role") for p in m.get("permissions") or []]
        if name in meta and ROLE not in roles:
            continue
        entry = {
            "area": area_of(name),
            "args": muts.get(name, {}).get("args", []),
            "returns": muts.get(name, {}).get("returns"),
            "kind": (m.get("definition") or {}).get("kind"),
            "comment": m.get("comment"),
            "html5Uses": name in idents,
            "handler": handlers.get(name),
            "declaredInHasura": name in meta,
        }
        if name in handlers:
            entry.update(parse_handler(src.show(handlers[name])))
            declared = {a["name"] for a in entry["args"]}
            nested = {f["name"] for a in entry["args"] for f in inputs.get(re.sub(r"[\[\]!]", "", a["type"]), [])}
            checked = {v["name"] for v in entry["validatedInput"] if "in" not in v}
            inside = {v["name"] for v in entry["validatedInput"] if "in" in v}
            entry["argsNotValidated"] = sorted(declared - checked)
            entry["validatedNestedFields"] = sorted(((checked - declared) & nested) | (inside - declared))
            missing = sorted(checked - declared - nested)
            entry["validatedButNotDeclared"] = missing
            required_missing = [v["name"] for v in entry["validatedInput"] if v["required"] and v["name"] in missing]
            if required_missing:
                issues.append(f"`{name}`: the handler requires {', '.join('`'+x+'`' for x in required_missing)}, "
                              "missing from `actions.graphql`.")
        else:
            issues.append(f"`{name}` is declared in Hasura but has no handler in `{ACTIONS}`: calling it returns an error.")
        sent = html5_args.get(name)
        if sent is not None:
            entry["html5SendsArgs"] = sorted(sent)
            undeclared = sorted(sent - {a["name"] for a in entry["args"]})
            if undeclared:
                issues.append(f"`{name}`: html5 sends {', '.join('`'+x+'`' for x in undeclared)}, "
                              "missing from `actions.graphql`.")
        if name not in meta:
            issues.append(f"`{name}` has a handler but is not declared in Hasura. The middleware still forwards it, "
                          "so it is callable.")
        elif name not in muts:
            issues.append(f"`{name}` has permissions in actions.yaml but no definition in actions.graphql.")
        catalogue[name] = entry
    return {"provenance": src.provenance(), "role": ROLE, "parsing": mutation_parsing(src), "html5GqlDocuments": ndocs,
            "inputTypes": inputs, "mutations": catalogue, "issues": issues}


def fmt_args(args):
    return ", ".join(f"{a['name']}: {a['type']}" for a in args)


def write_sdl(cat, path):
    p = cat["provenance"]
    lines = [f"# BigBlueButton client mutations, role `{cat['role']}`.",
             f"# Client contract {p['contractVersion']}. Generated by tools/gen_mutations.py from {p['describe']} "
             f"({p['commit'][:10]}). Do not edit by hand.",
             "# Every mutation returns true once its message is published for Akka; the effect arrives",
             "# later through subscriptions. Role guards below are the ones in bbb-graphql-actions only.", ""]
    by_area = {}
    for n, m in cat["mutations"].items():
        by_area.setdefault(m["area"], []).append((n, m))
    lines.append("type Mutation {")
    for area in sorted(by_area):
        lines.append(f"  # ---- {area}")
        for n, m in by_area[area]:
            guard = ", ".join(m.get("roleGuard") or ["no handler"])
            akka = ", ".join(m.get("akkaMessages") or []) or "-"
            lines.append(f"  # allowed: {guard} | akka: {akka}{' | not used by html5' if not m['html5Uses'] else ''}")
            args = fmt_args(m["args"])
            lines.append(f"  {n}{'(' + args + ')' if args else ''}: {m['returns'] or 'unknown'}")
    lines += ["}", ""]
    for name, fields in sorted(cat["inputTypes"].items()):
        lines.append(f"input {name} {{")
        lines += [f"  {f['name']}: {f['type']}" for f in fields]
        lines += ["}", ""]
    open(path, "w").write("\n".join(lines))


def write_readme(cat, path):
    p = cat["provenance"]
    ms = cat["mutations"]
    count = lambda pred: sum(1 for m in ms.values() if pred(m))  # noqa: E731
    out = [
        "# Client mutations",
        "",
        f"Client contract **{p['contractVersion']}**. Generated by `tools/gen_mutations.py` from BigBlueButton "
        f"`{p['describe']}` (`{p['commit'][:10]}`). Do not edit by hand.",
        "",
        "## How mutations behave",
        "",
        "- All client writes go through these mutations; the `bbb_client` role cannot write to any table directly.",
        "- **`bbb-graphql-middleware` sends each mutation straight to `bbb-graphql-actions`; Hasura is not on this "
        "path.** The action service checks the caller's role and the input, then publishes a message for Akka "
        "(`to-akka-apps-redis-channel`). So the handlers' input validation is the real argument contract, and "
        "`actions.graphql` is documentation that has drifted from it (see *Issues found*).",
        "- " + PARSING.get(cat["parsing"], (None, "How the middleware reads mutations was not recognised at this "
                                                  "ref."))[1],
        "- Per connection: at most 2000 mutations a minute and 10,000 characters per mutation (middleware "
        "`config.yml` defaults). Over the limit, the middleware answers `Mutation failed (<operation>): ...`.",
        "- **A mutation returns `true` once the message is published, not once it has taken effect.** Akka may still "
        "ignore or reject it. The client sees the outcome only through its subscriptions.",
        "- Rejections from `bbb-graphql-actions` come back as an error with HTTP status 400 or 403 and the message "
        "`<mutation>: <reason>`, e.g. `Permission Denied (not moderator).`",
        "- Hasura's role permissions on actions are not checked either: any connected client can call any mutation "
        "that has a handler. The role guard in the handler, and Akka, are what restrict it.",
        "- Checks done inside Akka are not visible here. The **Allowed** column is a minimum, not the full rule.",
        "",
        "## Summary",
        "",
        f"- **{len(ms)} mutation names**: {count(lambda m: m['declaredInHasura'])} declared in Hasura for `{cat['role']}`, "
        f"plus {count(lambda m: not m['declaredInHasura'])} that only have a handler. "
        f"**{count(lambda m: m.get('handler'))} are callable** (they have a handler); "
        f"**{count(lambda m: m['html5Uses'])}** are used by the html5 client.",
        f"- Role guard in the action service: **{count(lambda m: 'moderator' in (m.get('roleGuard') or []))}** moderator only, "
        f"**{count(lambda m: 'presenter' in (m.get('roleGuard') or []))}** presenter only, "
        f"**{count(lambda m: 'presenter or moderator' in (m.get('roleGuard') or []))}** presenter or moderator, "
        f"**{count(lambda m: m.get('roleGuard') == ['any participant'])}** any participant.",
        f"- **{count(lambda m: m.get('argsNotValidated'))}** mutations accept arguments that the action service does not "
        "validate itself. Nothing else checks those, since Hasura is not on the path.",
        "",
    ]
    if cat["issues"]:
        out += ["## Issues found", "",
            "Mismatches between Hasura's `actions.graphql`, the action handlers and the html5 client. Because "
            "Hasura is not on the mutation path, argument mismatches do not break calls today, but a client built "
            "from `actions.graphql` would send the wrong arguments.", ""] + [f"- {i}" for i in cat["issues"]] + [""]
    out += ["## Catalogue", "",
            "| Mutation | Area | Allowed | Arguments | Akka message | html5 |",
            "| --- | --- | --- | --- | --- | :---: |"]
    for n, m in sorted(ms.items(), key=lambda x: (x[1]["area"], x[0])):
        args = ", ".join(f"`{a['name']}`" for a in m["args"]) or "—"
        akka = ", ".join(f"`{e}`" for e in m.get("akkaMessages") or []) or ("—" if m.get("handler") else "no handler")
        out.append(f"| `{n}` | {m['area']} | {', '.join(m.get('roleGuard') or ['—'])} | {args} | {akka} | "
                   f"{'yes' if m['html5Uses'] else '—'} |")
    out += ["", "Full detail, including validated inputs and explicit error messages, is in `catalogue.json`. "
            "The GraphQL definitions are in `mutations.graphql`."]
    open(path, "w").write("\n".join(out) + "\n")


def generate(src, out):
    """Write the mutation catalogue files to <out>."""
    cat = build(src)
    os.makedirs(out, exist_ok=True)
    json.dump(cat, open(os.path.join(out, "catalogue.json"), "w"), indent=1)
    write_sdl(cat, os.path.join(out, "mutations.graphql"))
    write_readme(cat, os.path.join(out, "README.md"))
    return cat


def main():
    repo = sys.argv[1]
    ref = sys.argv[2] if len(sys.argv) > 2 else "HEAD"
    out = sys.argv[3] if len(sys.argv) > 3 else os.path.join(os.path.dirname(__file__), "..", "mutations")
    cat = generate(BBBSource(repo, ref), out)
    ms = cat["mutations"]
    print(f"mutations={len(ms)} html5={sum(m['html5Uses'] for m in ms.values())} "
          f"no_akka_msg={sum(1 for m in ms.values() if m.get('handler') and not m.get('akkaMessages'))} "
          f"issues={len(cat['issues'])}")


if __name__ == "__main__":
    main()
