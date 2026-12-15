#!/usr/bin/env python3
"""Keep the contract in step with the BigBlueButton source.

  drift.py check  <bigbluebutton repo>
      Regenerate everything from the commit the contract records and compare with the committed
      files. Fails (exit 1) if any differs: a hand edit, or a generator changed without regenerating.

  drift.py report <bigbluebutton repo> <old ref> <new ref> [-o report.md] [--fail-on-change]
      What changed in the client API between two refs: types and fields, row filters, mutations and
      their guards, the pre-join rule, rejection ids, close codes and limits. Either ref may be
      "contract", the commit the contract records. With --fail-on-change, exits 2 if anything did.

Both read the source with git show, so the repository's working tree is never touched.
"""
import argparse
import difflib
import json
import os
import shutil
import sys
import tempfile

import yaml

sys.path.insert(0, os.path.dirname(__file__))
from bbbsrc import BBBSource  # noqa: E402
import gap_html5  # noqa: E402
import gen_asyncapi  # noqa: E402
import gen_mutations  # noqa: E402
import gen_query  # noqa: E402
import gen_streams  # noqa: E402
import gen_schema  # noqa: E402

HERE = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
GENERATED = {
    "schema": ["client-schema.json", "client-schema.graphql", "README.md"],
    "mutations": ["catalogue.json", "mutations.graphql", "README.md"],
    "asyncapi": ["asyncapi.yaml", "README.md"],
    "streams": ["streams.json", "streams.graphql", "README.md"],
    "query": ["query.json", "README.md"],
    "html5": ["gaps.json", "README.md"],
}


def generate_all(src, root, live_from=None):
    """Generate the three parts under <root>. live_from: a schema dir whose introspected.json to merge."""
    schema_dir, mut_dir = os.path.join(root, "schema"), os.path.join(root, "mutations")
    os.makedirs(schema_dir, exist_ok=True)
    live = bool(live_from and os.path.exists(os.path.join(live_from, "introspected.json")))
    if live:
        shutil.copy(os.path.join(live_from, "introspected.json"), schema_dir)
    gen_schema.generate(src, schema_dir, live=live)
    gen_mutations.generate(src, mut_dir)
    gen_asyncapi.generate(src, os.path.join(root, "asyncapi"), schema_dir, mut_dir)
    gen_streams.generate(src, os.path.join(root, "streams"))
    # The query part reads the schema just generated and the live capture kept in the contract.
    query_dir = os.path.join(root, "query")
    os.makedirs(query_dir, exist_ok=True)
    if os.path.abspath(query_dir) != os.path.join(HERE, "query"):
        shutil.copy(os.path.join(HERE, "query", "introspected.json"), query_dir)
    gen_query.generate(query_dir, schema_dir=schema_dir)
    gap_html5.generate(src, os.path.join(root, "html5"), contract_root=root)


def recorded_commit():
    commits = {}
    for part, f in (("schema", "client-schema.json"), ("mutations", "catalogue.json")):
        commits[part] = json.load(open(os.path.join(HERE, part, f)))["provenance"]["commit"]
    commits["asyncapi"] = yaml.safe_load(open(os.path.join(HERE, "asyncapi", "asyncapi.yaml")))["x-bbb-source"]["commit"]
    commits["streams"] = json.load(open(os.path.join(HERE, "streams", "streams.json")))["provenance"]["commit"]
    commits["query"] = json.load(open(os.path.join(HERE, "query", "query.json")))["provenance"]["commit"]
    commits["html5"] = json.load(open(os.path.join(HERE, "html5", "gaps.json")))["provenance"]["commit"]
    return commits


# --------------------------------------------------------------------------------------- check

def check(repo):
    commits = recorded_commit()
    if len(set(commits.values())) != 1:
        print("The parts were generated from different commits:")
        for part, c in commits.items():
            print(f"  {part}: {c[:10]}")
        return 1
    commit = next(iter(commits.values()))
    print(f"Regenerating from {commit[:10]}, the commit the contract records")
    failed = 0
    with tempfile.TemporaryDirectory() as tmp:
        generate_all(BBBSource(repo, commit), tmp, live_from=os.path.join(HERE, "schema"))
        for part, files in GENERATED.items():
            for f in files:
                mine, fresh = os.path.join(HERE, part, f), os.path.join(tmp, part, f)
                a = open(mine).read().splitlines() if os.path.exists(mine) else []
                b = open(fresh).read().splitlines()
                if a == b:
                    print(f"  ok       {part}/{f}")
                    continue
                failed += 1
                print(f"  DIFFERS  {part}/{f}")
                diff = list(difflib.unified_diff(a, b, f"committed/{part}/{f}", f"regenerated/{part}/{f}", lineterm="", n=1))
                print("\n".join("           " + d for d in diff[:30]))
                if len(diff) > 30:
                    print(f"           … {len(diff) - 30} more lines")
    if failed:
        print(f"{failed} generated file(s) are not what the generators produce. Regenerate them (see README.md).")
    return 1 if failed else 0


# -------------------------------------------------------------------------------------- report

def load(root):
    return (json.load(open(os.path.join(root, "schema", "client-schema.json"))),
            json.load(open(os.path.join(root, "mutations", "catalogue.json"))),
            yaml.safe_load(open(os.path.join(root, "asyncapi", "asyncapi.yaml"))))


def added_removed(old, new):
    return sorted(set(new) - set(old)), sorted(set(old) - set(new))


def compare(old, new):
    """Return {section: [lines]} of what changed between two generated contracts."""
    (s0, m0, a0), (s1, m1, a1) = old, new
    out = {}

    t0, t1 = s0["types"], s1["types"]
    lines = []
    add, rem = added_removed(t0, t1)
    lines += [f"type `{t}` added{' (used by html5)' if t1[t]['html5']['used'] else ''}" for t in add]
    lines += [f"type `{t}` removed" for t in rem]
    for name in sorted(set(t0) & set(t1)):
        f0 = {f["name"]: f["type"] for f in t0[name]["fields"]}
        f1 = {f["name"]: f["type"] for f in t1[name]["fields"]}
        fa, fr = added_removed(f0, f1)
        lines += [f"`{name}.{f}` added: {f1[f]}" for f in fa]
        lines += [f"`{name}.{f}` removed" for f in fr]
        lines += [f"`{name}.{f}`: {f0[f]} → {f1[f]}" for f in sorted(set(f0) & set(f1))
                  if f0[f] != f1[f] and "unknown" not in (f0[f], f1[f])]
        r0 = {r["name"]: r["target"] for r in t0[name]["relationships"]}
        r1 = {r["name"]: r["target"] for r in t1[name]["relationships"]}
        ra, rr = added_removed(r0, r1)
        lines += [f"`{name}.{r}` relationship added → {r1[r]}" for r in ra]
        lines += [f"`{name}.{r}` relationship removed" for r in rr]
        if t0[name]["rowFilter"] != t1[name]["rowFilter"]:
            lines.append(f"`{name}` row filter changed: {gen_schema.filter_summary(t0[name]['rowFilter'])} → "
                         f"{gen_schema.filter_summary(t1[name]['rowFilter'])}")
    out["Schema"] = lines

    mu0, mu1 = m0["mutations"], m1["mutations"]
    lines = []
    add, rem = added_removed(mu0, mu1)
    lines += [f"`{m}` added ({gen_mutations.fmt_args(mu1[m]['args'])})" for m in add]
    lines += [f"`{m}` removed" for m in rem]
    label = {"regularExpressions": "regular expressions", "graphqlParser": "a GraphQL parser"}
    if m0.get("parsing") != m1.get("parsing"):
        lines.append(f"mutations read with {label.get(m0.get('parsing'), m0.get('parsing'))} → "
                     f"with {label.get(m1.get('parsing'), m1.get('parsing'))}")
    for name in sorted(set(mu0) & set(mu1)):
        x, y = mu0[name], mu1[name]
        if x["args"] != y["args"]:
            lines.append(f"`{name}` arguments: ({gen_mutations.fmt_args(x['args'])}) → ({gen_mutations.fmt_args(y['args'])})")
        for key, label in (("roleGuard", "role guard"), ("validatedInput", "validated input"),
                           ("akkaMessages", "Akka messages")):
            if x.get(key) != y.get(key):
                lines.append(f"`{name}` {label}: {json.dumps(x.get(key))} → {json.dumps(y.get(key))}")
        if bool(x.get("handler")) != bool(y.get("handler")):
            lines.append(f"`{name}` {'now has' if y.get('handler') else 'no longer has'} a handler")
        if x.get("declaredInHasura") != y.get("declaredInHasura"):
            lines.append(f"`{name}` {'now' if y.get('declaredInHasura') else 'no longer'} declared in Hasura")
    out["Mutations"] = lines

    lines = []
    p0, p1 = a0["x-bbb-preJoin"], a1["x-bbb-preJoin"]
    label = {"operationName": "operation name", "rootFields": "root field"}
    if p0["rule"] != p1["rule"]:
        lines.append(f"pre-join rule: by {label.get(p0['rule'], p0['rule'])} ({', '.join(p0['allowed'])}) → "
                     f"by {label.get(p1['rule'], p1['rule'])} ({', '.join(p1['allowed'])})")
    else:
        what = label.get(p1["rule"], p1["rule"])
        add, rem = added_removed(p0["allowed"], p1["allowed"])
        lines += [f"pre-join {what} `{n}` allowed" for n in add] + [f"pre-join {what} `{n}` no longer allowed" for n in rem]
    j0 = {r["messageId"]: r["closeCode"] for r in a0["x-bbb-rejections"]}
    j1 = {r["messageId"]: r["closeCode"] for r in a1["x-bbb-rejections"]}
    add, rem = added_removed(j0, j1)
    lines += [f"rejection `{i}` added (close {j1[i]})" for i in add] + [f"rejection `{i}` removed" for i in rem]
    lines += [f"rejection `{i}`: close {j0[i]} → {j1[i]}" for i in set(j0) & set(j1) if j0[i] != j1[i]]
    add, rem = added_removed(a0["x-bbb-closeCodes"], a1["x-bbb-closeCodes"])
    lines += [f"close code {c} added" for c in add] + [f"close code {c} removed" for c in rem]
    l0, l1 = a0["x-bbb-limits"], a1["x-bbb-limits"]
    add, rem = added_removed(l0, l1)
    lines += [f"limit `{k}` added: {l1[k]['default']}" for k in add] + [f"limit `{k}` removed" for k in rem]
    lines += [f"limit `{k}`: {l0[k]['default']} → {l1[k]['default']}" for k in sorted(set(l0) & set(l1))
              if l0[k]["default"] != l1[k]["default"]]
    out["WebSocket"] = lines
    return out


def report(repo, old_ref, new_ref, out_path, fail_on_change):
    contract = next(iter(recorded_commit().values()))
    old_ref, new_ref = (contract if r == "contract" else r for r in (old_ref, new_ref))
    old_src, new_src = BBBSource(repo, old_ref), BBBSource(repo, new_ref)
    with tempfile.TemporaryDirectory() as tmp:
        # Static only on both sides: a live introspection describes one server, not a ref.
        generate_all(old_src, os.path.join(tmp, "old"))
        generate_all(new_src, os.path.join(tmp, "new"))
        changes = compare(load(os.path.join(tmp, "old")), load(os.path.join(tmp, "new")))
        _, _, a1 = load(os.path.join(tmp, "new"))
    total = sum(len(v) for v in changes.values())
    md = [f"# Client API drift: `{old_src.describe}` → `{new_src.describe}`", "",
          f"From `{old_src.commit[:10]}` to `{new_src.commit[:10]}`. Generated by `tools/drift.py report`.", ""]
    if not total:
        md.append("No change to the client API.")
    else:
        md.append(f"**{total} change(s)** to the client API.")
        for section, lines in changes.items():
            md += ["", f"## {section} ({len(lines)})", ""] + ([f"- {x}" for x in lines] if lines else ["No change."])
    undocumented = [d for d in gen_asyncapi.build(new_src, os.path.join(HERE, "schema"), os.path.join(HERE, "mutations"))[1]]
    if undocumented:
        md += ["", "## Not described by the generators yet", ""] + [f"- {d}" for d in undocumented]
    text = "\n".join(md) + "\n"
    if out_path:
        open(out_path, "w").write(text)
    print(text)
    return 2 if fail_on_change and (total or undocumented) else 0


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("check")
    c.add_argument("repo")
    r = sub.add_parser("report")
    r.add_argument("repo")
    r.add_argument("old")
    r.add_argument("new")
    r.add_argument("-o", "--output")
    r.add_argument("--fail-on-change", action="store_true")
    a = ap.parse_args()
    if a.cmd == "check":
        sys.exit(check(a.repo))
    sys.exit(report(a.repo, a.old, a.new, a.output, a.fail_on_change))


if __name__ == "__main__":
    main()
