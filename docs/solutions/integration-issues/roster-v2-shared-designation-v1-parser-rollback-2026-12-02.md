---

title: A v2 shared-service roster is not rollback-safe on the v1 parser (mixed blocks parse as v1)
date: 2026-12-02
category: integration-issues
module: space-bus
problem_type: integration_issue
component: roster-manifest
symptoms:

- "an older @fro.bot/space-bus refuses a roster whose server block is `{ shared: { registrationPath } }` with 'neither was present'"
- "an older package silently accepts a hand-written `{ baseUrl, shared }` or `{ managed, shared }` block as plain v1"
  root_cause: wrong_api
  resolution_type: code_fix
  severity: medium
  tags:
- roster
- spacebus-json
- v2
- rollback
- unknown-key-stripping

---

# v2 shared designation vs. the released v1 roster parser

`server.shared: { registrationPath }` (operator-authored, mutually exclusive
with `baseUrl`/`managed`) is read only by this package. The released v1
parser (v0.17.0) is a non-strict zod object that **strips unknown `server`
keys**. Characterized against the real v0.17.0 sources in
`src/old-parser-characterization.test.ts`:

| Roster                                 | v0.17.0 (old)                                                                  | this package                                                         |
| -------------------------------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------- |
| pure v2                                | refused ("neither was present"); cannot load, register or edit; file untouched | accepted as v2; v1 operations refuse it before discovery/credentials |
| `shared` + `baseUrl`                   | **accepted as v1 external** (`shared` dropped)                                 | rejected                                                             |
| `shared` + `managed`                   | **accepted as v1 managed** (spawn-eligible)                                    | rejected                                                             |
| project edit on a mixed roster         | **rewrites the file and drops `shared`**                                       | rejected, file untouched                                             |
| registry entry pointing at a v2 roster | still resolves (registry never parses); loading then fails                     | unchanged                                                            |
| any v1 roster                          | parses identically                                                             | parses identically                                                   |

## Rollback scope

- Rolling the controller back to a v1 package is **not supported for v2
  rosters**. Rollback means pointing at, or restoring, a v1 roster.
- The v1 package cannot be made to reject a mixed block retroactively. This
  package never writes one and refuses to read one, but a hand-written mixed
  roster opened by an old package is treated as v1 (including spawning for
  `managed`). Do not hand-author mixed blocks; keep the v2 roster separate
  from any v1 roster an old controller might open.
- The designation is operator-only: there is no tool or API that creates,
  repoints or converts one (`bus_registry` `create`, `editServer` and
  `createRoster` all refuse `shared`). Registry/project edits preserve it
  verbatim.
