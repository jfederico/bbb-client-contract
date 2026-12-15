# Versioning

The contract has its own version, in `VERSION`, separate from BigBlueButton's. Every generated
file records it with the BigBlueButton commit it describes: `0.1.0+5765cf7259` in the AsyncAPI
document, and `Client contract 0.1.0` in the header of the schema and mutation files. A client
that says it supports contract `0.1` knows exactly which API that is.

## What a version number means

[Semantic versioning](https://semver.org), applied to what a client sees:

| Change to the client API | 1.0 and later | Before 1.0 |
| --- | --- | --- |
| **Breaking:** a type, field, mutation or argument removed or renamed; a new required argument; a field that can now be null; a tighter role guard or validation; a changed rejection id, close code, limit or pre-join rule; a change to the join, session or heartbeat flow | major | minor |
| **Compatible:** a new type, field, mutation or optional argument; a looser guard, validation or limit | minor | minor or patch |
| **None:** documentation, generator fixes, the same API recorded at a newer BigBlueButton commit | patch | patch |

`tools/drift.py report` lists every change of these kinds between two commits. A new version
starts from its report.

## Deprecation

Nothing is removed from one version to the next without warning:

1. What will go is marked deprecated in a version, under **Deprecated** in `CHANGELOG.md`, with
   what replaces it. It keeps working.
2. It stays at least until the next minor BigBlueButton release (4.0 → 4.1) and at least 6
   months, whichever is longer.
3. It is removed only in a version that counts as breaking (above).

Before 1.0, step 2 is shorter: at least one contract minor version. The generators do not yet
mark deprecated fields in the files themselves (as GraphQL `@deprecated`); until they do,
`CHANGELOG.md` is the record.

## BigBlueButton releases

The contract is generated from `v4.0.x-develop`, where changes land first and `drift` sees them
early. A BigBlueButton release is the reference point: when a release is tagged, run

```sh
python3 tools/drift.py report ~/xdev/bigbluebutton contract <release tag>
```

and record the result in `CHANGELOG.md`: either the release implements this version unchanged,
or the changes are listed (and lead to a new version).

## Cutting a version

1. Set `VERSION`.
2. Regenerate from the commit it describes (see `README.md`), then `python3 tools/drift.py check`.
3. Run the conformance suite against a server built from that commit.
4. Add the version to `CHANGELOG.md`, with the drift report's changes since the last one.
5. Commit and tag `v<version>`.
