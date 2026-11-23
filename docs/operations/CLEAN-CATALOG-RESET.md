# Clean catalog reset: operating model and acceptance

Status: **merged and live.** Both reset PRs are merged:

- source catalog reset — `egawilldoit/skills` PR #20;
- platform artifact reset — `egawilldoit/ega-skills` PR #203, merge commit
  `dc5a74a9d2086c2522875b2c1e74cd8cdcf7b908`;
- verifier stabilization — `egawilldoit/ega-skills` PR #204, merge commit
  `1fbca5f1ea9e8344b8d001684478daabf68a4d12`;
- production evidence record — `egawilldoit/ega-skills` PR #205, merge commit
  `b9c55c992595f6cbb9162a88b748027ccfa10b9f`.

**Pre-Work Stabilization Gate: CLOSED — ready for Pilot Skill #1.** All
Definition-of-Done items are evidenced with direct production observations; the
remaining destructive-recovery drill is explicitly separate future work and is
not a precondition for controlled skill creation.

The zero-skill release is live on canonical production
`https://ega-skills-mcp.vercel.app` at release digest
`sha256:92dc7eec94a6dc4c5c61039fec929dd943398d1df618d1b7720a680e16a4fa3c`.

This document records the operating model, the merged resets, the 18 November
verifier identity incident, the parser and identity contracts that now prevent
it, and the production evidence observed after the stabilization merge. It does
not authorize a deployment, alias change, rollback, or production write.

## Operating model

1. The **active catalog is empty** at the reset commit. Zero skills are
   published, discovered, or routed. An empty catalog is a valid state, not an
   error.
2. **Immutable history is preserved.** Previous release identities
   (`previous-hub-release.json`), release artifacts, Git history, database
   tables/roles/migrations, auth, OAuth, RLS, and workspace isolation all remain.
3. **Publication only via `main`.** A reviewed PR lands on `main`; GitHub CI
   publishes the required `ci-gate`; Vercel's native Git integration builds and
   the Deployment Check moves the canonical alias. There is no manual publisher,
   staging/promote command, approval envelope, or hand-moved alias. See
   [AUTOMATIC-RELEASE.md](AUTOMATIC-RELEASE.md).
4. **No automated cross-repository publisher exists or is planned.** The
   boundary is: source PR → source validation → platform artifact PR → reviewed
   merge to `main` → native Vercel Git build → `ci-gate` → alias →
   `verify-release.yml`. Nothing subscribes to a source merge and pushes an
   artifact commit into `ega-skills`; the artifact PR is the reviewed handoff
   between repositories.
5. **A later skill is added the same way.** Discovery is never granted by a
   catalog edit; presentation metadata is non-authoritative (SPEC-004).
6. **No second registry and no bulk re-import.** The single registry is the
   artifact built from immutable source snapshots. Historical fixtures remain
   for contract tests; they are not re-imported into the active catalog.

## Reset record

| Step | Repository / artifact | State |
| --- | --- | --- |
| 1 | `egawilldoit/skills` PR #20 (base `5ec137b05995219d11ff6633263fc855bf6fbeab`) | **Merged.** Active skills removed; history, license, notices, validation scripts, and the historical fixture pin `8f264fc5fcb5691694c3653287f4d9370c5b025c` kept. The reset of source `main` must not rewrite the pin: the historical baseline stays pinned for source-manager tests. |
| 2 | `egawilldoit/ega-skills` PR #203 | **Merged** at `dc5a74a9d2086c2522875b2c1e74cd8cdcf7b908`. Zero-skill `hub-release.json`, matching `release-package.json`, regenerated catalog, empty-state console, `previous-hub-release.json` retained. |
| 3 | Native Vercel production publish from `main` | The production alias is assigned only after the required `ci-gate` Deployment Check succeeds (`requires: deployment-url`, `blocks: deployment-alias`, `targets: ["production"]`). |
| 4 | Canonical release identity | Zero skills; release digest `sha256:92dc7eec94a6dc4c5c61039fec929dd943398d1df618d1b7720a680e16a4fa3c`. |
| 5 | Hardened verifier production run | **Green.** See [Production evidence](#production-evidence-after-pr-204). |

The gate that binds the platform steps is `ci-gate`; the deployment check that
binds the Vercel step is the production Deployment Check whose stable external
name is also `ci-gate`. They are related but not interchangeable: GitHub CI
publishes the commit status, and Vercel records the deployment check that gates
the alias.

## 18 November verifier incident (run #44354677718)

`verify-release.yml` run #44354677718 failed with exit 3 and **did not recover**.
The failure was in the verifier, not in GitHub CI or Vercel promotion:

- The event supplied `deployment_id: null` and
  `deployment_url: https://ega-skills-mt1ha2nue-egas-projects-4fb87621.vercel.app`.
- `verify-live.mjs` sent the **full URL** to `GET /v13/deployments/...`. Vercel
  answers that shape with 404; the 404 was swallowed, leaving the immutable id
  unresolved.
- `readCiGateState` short-circuited on the null id and synthesized a local
  `pending` gate without ever calling `/v2/deployments/.../check-runs`.
- The real `ci-gate` check had already concluded `succeeded` at 17:05:17Z
  (GitHub run 44353977256, job 134979233990). The verifier started at 17:05:22Z,
  so the gate was green while the verifier reported a pending local fiction.
- Exit 3 means "not promoted", so the workflow correctly did **not** invoke
  `recover-production.mjs`. Production stayed on the zero-skill release.

The remedy is the contract below: resolve identity first, never synthesize gate
state, and only recover after a genuine post-promotion live failure (exit 4).

## Deployment identity contract

`scripts/release/verify-live.mjs` now establishes the immutable deployment
identity before reading the gate, alias, or digest:

1. **Parse the event URL.** `new URL(...)`; `https` is required for real hosts.
   `http` is accepted only for the explicit loopback test seam
   (`127.0.0.1`, `localhost`, `::1`). Non-loopback hosts must match a Vercel
   deployment hostname (`<label>.vercel.app`).
2. **Send only a bare key.** The API receives the bare hostname or an explicit
   `dpl_...` id — never a full origin. The reader rejects anything containing
   `/` or `://`.
3. **Prefer but validate an explicit id.** `EGA_VERIFY_TARGET_DEPLOYMENT_ID`
   must match `/^dpl_[A-Za-z0-9]+$/`.
4. **Prove the deployment.** The resolved object must return a `dpl_...` id,
   `projectId` equal to `VERCEL_PROJECT_ID`, and — when
   `EGA_VERIFY_SOURCE_SHA`/`config.sourceSha` is configured —
   `meta.githubCommitSha` equal to that SHA. A missing recorded SHA when one is
   expected is unresolved, not a pass.
5. **Bound the retries.** Network errors, `429`, and `5xx` get three attempts
   with a short fixed delay, then fail. `404`, other `4xx`, malformed payloads,
   and auth failures fail immediately.
6. **Fail closed as `identity_unresolved`.** Any failure produces
   `failure_diagnostic: "identity_unresolved"` with a reason and exit 2. Exit 2
   never triggers recovery.
7. **Report the immutable id.** `summary.deployment_id` is the resolved
   `dpl_...` id. The alias comparison uses that exact value.

## `ci-gate` parser contract

The live payload comes from
`GET /v2/deployments/<dpl_id>/check-runs?teamId=...` and is wrapped as
`{ "runs": [ ... ] }`. A sanitized real run from 18 November:

```json
{
  "id": "ckr_2d133ff5-ebd7-4756-aa77-ed32f3a50ed7",
  "name": "GitHub CI gate",
  "checkId": "chk_c4931e4c-c852-4bfd-87bb-301ca72abb02",
  "deploymentId": "dpl_2LYVeyU2FmuHzgJTUCLhxdhSr2BX",
  "projectId": "prj_64LVYA9KOYL9sA2ONRNBzJmt9WAG",
  "source": { "kind": "git-provider", "provider": "github", "externalCheckName": "ci-gate" },
  "requires": "deployment-url",
  "blocks": "deployment-alias",
  "targets": ["production"],
  "status": "completed",
  "conclusion": "succeeded",
  "externalId": "134979233990",
  "externalUrl": "https://github.com/egawilldoit/ega-skills/actions/runs/44353977256/job/134979233990",
  "timeout": 300,
  "createdAt": 1795021304530,
  "updatedAt": 1795021517582,
  "completedAt": 1795021517582
}
```

The parser contract is:

- **Stable identity:** match only runs whose
  `source.externalCheckName === "ci-gate"`. The display name
  (`"GitHub CI gate"`) is presentation and must not satisfy the gate, and an
  unrelated green check must not either.
- **Pass:** only `status === "completed"` with `conclusion === "succeeded"`.
  `"success"` is accepted solely as the documented legacy/mock equivalent (the
  live platform was observed only with `"succeeded"`).
- **Pending:** `queued`, `in_progress`, `neutral`, or no conclusion yet,
  including a completed run with no conclusion.
- **Fail:** `failed`, `failure`, `timeout`, `timed_out`, `canceled`, `cancelled`,
  `skipped`, an unexpected non-terminal conclusion, a missing required check, a
  malformed payload, or a check-runs API error.
- **Provider link:** `externalUrl`; fall back to `url` or `details_url` for
  older/mock payloads. The live payload has **no** `url` field.
- **Never synthesize:** a missing or unresolved deployment id is
  `identity_unresolved`; an API error is a hard gate failure, not pending.

## Verifier exit contract

| Diagnostic | Exit | Meaning | Recovery |
| --- | --- | --- | --- |
| `identity_unresolved` | 2 | No immutable deployment identity could be proven | Never |
| `gate_pending` | 3 | Required `ci-gate` was never positively confirmed | Never |
| `gate_failed` | 3 | Required `ci-gate` failed, is missing, or is malformed | Never |
| `alias_mismatch` | 3 | Alias did not move to the resolved deployment | Never |
| `digest_mismatch` | 4 | Canonical deployment is promoted but not healthy on the expected digest | Yes, workflow recovery |

Green requires all of: a resolved `dpl_...` id, alias target equal to that exact
id, `/healthz` = 200, `/readyz` = 200 with the expected release digest, and
`ci-gate` success. A null or malformed id returns `identity_unresolved`
immediately without polling.

`verify-release.yml` invokes `scripts/release/recover-production.mjs` only on
exit 4 and only when the summary supplies a deployment id. Identity, gate, and
alias failures therefore cannot trigger a rollback.

## Historical acceptance matrix (pre-merge)

Evidence labels: **local** (VM run), **hosted** (GitHub Actions on the then
current PR head), **mocked HTTP** (isolated origin/Vercel test servers),
**historical** (collected before the reset merge), **not production**.

| ID | Scenario | Verification | Historical result |
| --- | --- | --- | --- |
| A1 | Valid empty catalog accepted | `tests/ci/clean-catalog-regression.test.mjs` | **PASS** — local + hosted |
| A2 | Invalid manifests still fail | Same file plus `tests/release/clean-release-lifecycle.test.mjs` | **PASS** — local + hosted |
| A3 | Stale generated catalog fails CI | Same file: `catalog:check` on stale/missing/current temp outputs | **PASS** — local + hosted |
| A4 | Empty release builds and validates | `tests/release/clean-release-lifecycle.test.mjs` | **PASS** — local + hosted |
| A5 | Empty discovers nothing | Release-scoped FTS search on empty artifact returns `[]` | **PASS** — local + hosted |
| A6 | Add → publish → discover | One skill added to a temp hub, new digest, FTS finds it | **PASS** — local + hosted |
| A7 | Post-promotion verification of empty release | `tests/release/verify-live.test.mjs` V1–V6, V12 | **PASS** — local, mocked HTTP |
| A8 | Rollback identity preserved | `previous-hub-release.json` present, valid, distinct; package digest bound | **PASS** — local + hosted |
| A9 | Security gates remain active | `tests/ci/classify-changes.test.mjs`, `tests/release/ci-release-path.test.mjs`, hosted RLS/PostgreSQL jobs | **PASS** — local + hosted |
| A10 | Docs match behavior | This document, `REGENERATE.md`, artifact README | **PASS** — historical revision |
| A11 | First skill from an empty source catalog | Planner, source validator, and lifecycle tests | **PASS** — local |
| A12 | Zero → one → two → one → zero | `tests/integration/catalog-reset-lifecycle.test.mjs` with the source reset checkout | **PASS** — local, not hosted |
| A13 | Populated and non-TStack live verification | `verify-live.test.mjs` V7–V11 | **PASS** — local, mocked HTTP |
| A14 | Deployment-URL identity and strict gate | `verify-live.test.mjs`: real payload fixture, `identity_unresolved`, false-green regressions | **PASS** — local, mocked HTTP; production run pending |

Pre-merge hosted milestones: platform head `e2959a77` passed all selected checks
including `ci-gate` in run `44335560709`; source head `40cbece` passed
`validate-head` and `validate-merge` in run `44330540715`. Later repair commits
were rechecked on the same PRs. The cross-repository lifecycle test is local
evidence only; platform CI does not provide a source checkout and does not run
it. These results are historical code evidence, not acceptance of the merged
production release.

## Skill lifecycle after the reset

1. **Zero-skill release verification.** `verify-live.mjs` proves the immutable
   deployment id, the exact alias target, `/healthz` and `/readyz` on the
   expected digest, and `ci-gate` success before the catalog checks. With
   `snapshot_rows=0` it verifies the four authenticated MCP tools, requires
   `search` to return exactly `[]` bound to the expected release digest, performs
   zero inspect and zero L2 content reads, and reports `skill_count=0`,
   `inspected=0`, `search_result_count=0` with `ok: true`. Populated releases
   keep full inspect/L2 coverage; a release with no `t3dotgg/*` skills probes the
   first pinned manifest skill and requires it in search.
2. **First skill.** The source catalog is empty by design. In the console, Add
   skill remains available; with no neighbors the UI explains that no competing
   skills exist and sends the explicit `null` sentinel for `negative_expected`
   and `collision_expected`. The planner inserts metadata and provenance into
   the canonical empty generator tables (`= {}` / `= []`), writes SKILL.md,
   ega.yaml and agents/openai.yaml, and records a real trigger case. Source CI
   validates the case: the negative and collision examples must be meaningful
   and must not describe the target itself.
3. **Routing expectations before competitors exist.** `null` means "no competing
   skill exists", not "validation skipped". A named neighbor must be an existing
   pinned source skill. `null` stays valid after a second skill is added.
4. **Second skill.** The console restores neighbor selectors (with an explicit
   "No competing skill" option). The planner requires named neighbors to exist
   and rejects unknown or malformed values.
5. **Removing the last skill.** Removal reconciles referencing trigger cases,
   deletes the skill directory, removes the exact generator entries and returns
   both tables to their canonical typed empty forms. Source CI must pass again.
6. **Regenerate and validate a release.** Follow
   [`reset-inputs/REGENERATE.md`](../../packages/mcp/artifact/reset-inputs/REGENERATE.md):
   use `hub release preview --policy` and `hub release export`, then run
   `pnpm generate:catalog`, `pnpm catalog:check`, `pnpm release:verify`, and
   `node scripts/hosted/validate-artifact.mjs packages/mcp/artifact`. Never
   hand-edit immutable artifacts.
7. **Review vs automatic release.** Changes live in reviewed PRs. Only a merge
   to `main` triggers the native Vercel production build; `ci-gate` must succeed
   before the canonical alias moves, and `verify-release.yml` verifies and can
   invoke the existing recovery flow. Vercel previews are not production
   acceptance.
8. **Historical recovery.** The 126-skill release, the 117-skill predecessor,
   the 858 superseded blobs and the pinned discovery report remain in Git at
   base `f76f3a674069fde70e082ff73130b71d33a63c0d`. Historical contract tests
   read that immutable fixture from Git
   (`tests/fixtures/historical-artifact.mjs`); if the commit is missing the
   helper fails with an actionable fetch instruction rather than skipping.

## CI gates that must stay active

- Change classification is fail-closed: release-sensitive paths (workflows,
  `scripts/release/`, `scripts/ci/`, `packages/mcp/artifact/`, lockfiles,
  Supabase) always select `full`.
- `ci-gate` is unconditional (`always()`) and requires every selected job,
  including Linux foundation checks and both shards, plus real Windows shards
  when Windows is selected.
- `catalog:check` fails on a stale or missing generated catalog.
- Artifact validation, RLS/isolation, OAuth, and `specs:check` remain required.
- `scripts/ci/test-ownership.json` fails closed on discovered-test drift; new
  tests must be registered there.

## Production evidence (after PR #204)

Evidence labels below are **hosted production** (GitHub Actions, Vercel REST,
canonical HTTPS probes) or **not proven**. No mocked result is counted as live.

| Item | Observed evidence |
| --- | --- |
| Stabilization merge | PR #204 merged at `1fbca5f1ea9e8344b8d001684478daabf68a4d12`; main CI run `45171221447` passed, including `ci-gate`. |
| Native publish | Vercel Git production deployment `dpl_7HVfsFYrivka3wSfZWSfGgjzQBQD` (`ega-skills-th4n6j1do-…`), READY, `meta.githubCommitSha = 1fbca5f…`, `ref = main`. The canonical alias was assigned by Vercel after the required check; no manual promotion. |
| Required check | Real `/v2/deployments/dpl_7HVfs…/check-runs` payload: `{runs:[1]}`, `source.externalCheckName = ci-gate`, `name = GitHub CI gate`, `status = completed`, `conclusion = succeeded`, link in `externalUrl`. |
| Health and digest | Canonical `/healthz` 200 `{"status":"ok"}`; `/readyz` 200 `{"status":"ready"}` with digest `sha256:92dc7eec94a6dc4c5c61039fec929dd943398d1df618d1b7720a680e16a4fa3c`. |
| Verifier first run | Run `45171816046` (deployment_status) failed with exit 2 and `failure_diagnostic: identity_unresolved` because the stored GitHub `VERCEL_TOKEN` returned HTTP 403. This was a credential failure, not a verifier bug: the code failed closed, did not recover, and the alias stayed on the merge-SHA deployment. |
| Credential repair | A replacement team-scoped Vercel token was validated read-only against `/v2/user`, `/v13/deployments/{hostname}`, `/v4/aliases/{alias}` and `/v2/deployments/{id}/check-runs` (all 200), then stored as the `VERCEL_TOKEN` GitHub secret. |
| Green verifier | Run `45174809527` (`workflow_dispatch` for the exact merge SHA, deployment URL and id) succeeded: `ok: true`, `exit_code: 0`, `failure_diagnostic: null`, `deployment_id = canonical_alias_target = dpl_7HVfs…`, `release_digest` as above, `skill_count = 0`, `snapshot_rows = 0`, `verified_at = 2026-11-23T12:29:48.517Z`. Checks: `deployment_ready`, `canonical_alias`, `tools/list`, `inspect_all` (0), `get_content_l2` (0), `search_empty` (0). No recovery ran and no alias write occurred. |
| Authenticated MCP | The green run's `tools/list` exposed exactly `get_content`, `inspect`, `resolve`, `search`; the zero-skill release performed zero inspect and zero L2 content reads and `search_empty` reported zero results bound to the expected digest. The raw `[]` body is not printed in the summary. |
| Gate in verifier summary | The success path does not append a `ci-gate` entry to `checks`; `waitForCanonical` returns green only when its gate sample is `success`, and the real Vercel check-run above independently confirms `conclusion: succeeded`. |
| Source editor guards | Read-only negative checks on the deployed console: unauthenticated `GET /api/source-editor` and `/api/source-skills` → 401 `E_WEB_UNAUTHENTICATED`; wrong Origin → 403 `E_SOURCE_ORIGIN`. The positive owner path and non-owner rejection are **not proven** locally. |

## Production Source Editor proof (23 November 2026)

Read-only GETs were issued against the canonical console origin
`https://ega-skills-web-console.vercel.app` (exact match for
`EGA_SOURCE_EDITOR_ORIGIN`, no trailing slash). Two short-lived Supabase user
sessions were minted from the allowlisted owner subject
`a230b33c-7160-46e9-80de-da6ea00dab26` and from a separate non-allowlisted
user. All credentials were held in `0600` files under `/tmp` and deleted
immediately after the checks; no token, admin key, or
`EGA_SOURCE_GITHUB_TOKEN` value was printed or recorded.

| Caller | Endpoint | Origin header | HTTP | Redacted result |
| --- | --- | --- | --- | --- |
| Owner | `GET /api/source-editor` | canonical | **200** | `{"enabled":true}` |
| Owner | `GET /api/source-skills` | canonical | **200** | `{"source":"egawilldoit/skills","published":false,"sha":"e1c1b7e7730fcf4293b7d4e282b1044a21d4cf42","offset":0,"limit":30,"total":0,"items":[]}` |
| Non-owner | `GET /api/source-editor` | canonical | **403** | `{"error":{"code":"E_SOURCE_FORBIDDEN","message":"This account cannot manage source skills."}}` |
| Unauthenticated | `GET /api/source-editor` | canonical | **401** | `{"error":{"code":"E_WEB_UNAUTHENTICATED",...}}` |
| Owner | `GET /api/source-editor` | `https://example.invalid` | **403** | `{"error":{"code":"E_SOURCE_ORIGIN","message":"Request origin is not allowed."}}` |

The `200` from `/api/source-skills` proves the deployed
`EGA_SOURCE_GITHUB_TOKEN` can read `egawilldoit/skills` `main` through
`SourceGithub.mainSha()` and `SourceGithub.snapshot()` without exposing the
token: the response reports the exact zero-skill source SHA and an empty item
list. No proposal, import, upload, or other POST route was called; no source
branch, commit, or PR was created or changed. Security guards were not modified.

## Evidence boundaries

**Established facts**

- Source reset PR #20 and platform reset PR #203 are merged; `main` is
  `dc5a74a9d2086c2522875b2c1e74cd8cdcf7b908` after the platform merge.
- The zero-skill release is live on canonical production at digest
  `sha256:92dc7eec94a6dc4c5c61039fec929dd943398d1df618d1b7720a680e16a4fa3c`.
- The 18 November verifier run failed on deployment-URL identity resolution and
  locally synthesized gate state, not on GitHub `ci-gate` or Vercel promotion.

**Historical local/hosted/mocked evidence**

- The pre-merge acceptance matrix above, including hosted PR CI and mocked-HTTP
  verifier coverage. This evidence remains valid for the code and heads it
  exercised, but it is not production acceptance.

**Production evidence now on record**

- PR #204 exact-head and synthetic-merge CI passed, then main CI run
  `45171221447` passed; the PR checks page is authoritative for the submitted
  revision.
- Green verifier run `45174809527` for merge SHA `1fbca5f…`, with the resolved
  immutable id, matching alias target, expected digest, zero-skill MCP surface,
  `failure_diagnostic: null`, and no recovery.
- Live identity resolution and gate classification were additionally dry-run
  against the real Vercel API with the hardened code and against the canonical
  production check-run payload; the full-origin 404 was reproduced as the
  original root cause.

**Still unproven / explicitly deferred**

- Destructive recovery remains undemonstrated on a disposable live Vercel
  project. That is a separate future operations drill and must never be
  performed on canonical production; focused tests do not substitute for live
  platform evidence.
- `egawilldoit/skills` PR #11 (draft video-knowledge addition) and PR #6 (older
  source documentation) remain quarantined pending a separate, deliberately
  reviewed decision. No skill was added and no PR was unquarantined during
  stabilization.
- The 18 November URL failure is reproduced in unit tests; the live fix is
  evidenced by the dry-run and the green verifier runs above, not by this
  document alone.

The production Source Editor proof above closes the final gate item. The next
work is the controlled Pilot Skill #1 lifecycle: create one real skill in the
console, submit and review a source PR, regenerate the platform artifact in a
separate PR, then let native CI/Vercel publish and verify it. Do not proceed to
Skill #2 or bulk catalog growth until Skill #1 succeeds end to end.

## References

- [AUTOMATIC-RELEASE.md](AUTOMATIC-RELEASE.md) — authoritative production path.
- [RELEASE-2.0-RUNBOOK.md](RELEASE-2.0-RUNBOOK.md) — release runbook.
- [source-skill-manager.md](source-skill-manager.md) — source proposal validation boundary.
- [ci-optimization.md](ci-optimization.md) — CI selection, ownership, rollback.
- [`docs/specs/`](../../docs/specs/) — frozen behavioral contracts.
- Verifier: [`scripts/release/verify-live.mjs`](../../scripts/release/verify-live.mjs).
- Regression tests: [`tests/release/verify-live.test.mjs`](../../tests/release/verify-live.test.mjs),
  [`tests/ci/clean-catalog-regression.test.mjs`](../../tests/ci/clean-catalog-regression.test.mjs),
  [`tests/release/clean-release-lifecycle.test.mjs`](../../tests/release/clean-release-lifecycle.test.mjs).
- Hosted evidence: [stabilization PR #204](https://github.com/egawilldoit/ega-skills/pull/204),
  [main CI run 45171221447](https://github.com/egawilldoit/ega-skills/actions/runs/45171221447),
  [failed verifier run 45171816046](https://github.com/egawilldoit/ega-skills/actions/runs/45171816046),
  [green verifier run 45174809527](https://github.com/egawilldoit/ega-skills/actions/runs/45174809527).
