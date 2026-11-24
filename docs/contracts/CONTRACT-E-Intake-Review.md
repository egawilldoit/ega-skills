# Contract E1/E2: intake review and publication preflight

This contract adds the manual review boundary to the intake workflow. It does
not change the frozen importer, preparation, adoption, release, or MCP
contracts.

## Review records

Per-Skill review records are append-only JSON artifact envelopes under:

```text
intake/approvals/<namespace>/<name>/r000001.json
```

Each record has `object_type: ega.intake-review`. `schema_version: 2` payloads
have exactly these fields:

```json
{
  "candidate_digest": "sha256:<64 lowercase hex>",
  "skill_id": "namespace/name",
  "version_hash": "sha256:<64 lowercase hex>",
  "approval_kind": "VERSION|REMOVAL",
  "decision": "APPROVED|REJECTED",
  "revision": 1,
  "previous_review_digest": "sha256:<64 lowercase hex>|null",
  "actor": "local",
  "reason": "human-readable reason"
}
```

`VERSION` approves the exact produced bytes named by `version_hash`. `REMOVAL`
authorizes deleting the exact old version named by `version_hash`; it never
invents or approves a new version. Frozen `schema_version: 1` records and
batches remain readable: `approval_kind` defaults to `VERSION`, and the v1
projection digest preimage is preserved unchanged. Existing v1 and v2 records
may be mixed in one append-only revision chain.

The envelope digest is the record identity. The candidate digest and version
hash are both required; an approval never means “approve the current bytes.”
Records form a contiguous per-Skill revision chain. New decisions are
committed as one immutable batch envelope under
`intake/review-batches/b-<request-id>.json`; the per-Skill records exposed by
the reader are committed projections whose identity includes the batch digest,
not independently published files. The batch filename must equal its
`request_id`; unknown or mismatched names fail closed. A batch has exactly
these payload fields:

```json
{
  "candidate_digest": "sha256:<64 lowercase hex>",
  "decisions": [{
    "skill_id": "namespace/name",
    "version_hash": "sha256:<64 lowercase hex>",
    "approval_kind": "VERSION|REMOVAL",
    "expected_revision": 0,
    "revision": 1,
    "previous_review_digest": null,
    "decision": "APPROVED|REJECTED"
  }],
  "actor": "local",
  "reason": "human-readable reason",
  "request_id": "sha256:<64 lowercase hex>"
}
```

The complete batch is written to a temporary file and exposed by one atomic
rename while holding the Hub mutation lock. `--expected-revision N` is a
shorthand for every selected Skill ID; mixed histories use
`--expected-revisions <json-file>` with exactly the candidate Skill IDs as
keys. An exact retry converges on the deterministic request ID; a different
request with an old revision fails stale/conflicting.

## Contract B plan-scoped review

Contract B `ega.update-plan` candidates (including material plans with no
canonical skill entries) additionally require one immutable plan-scoped record:

```text
intake/plan-approvals/<candidate-digest-without-sha256-prefix>.json
```

`object_type: ega.intake-plan-review`, `schema_version: 1`, payload:

```json
{
  "candidate_digest": "sha256:<64 lowercase hex>",
  "decision": "APPROVED|REJECTED",
  "removals_authorized": false,
  "actor": "local",
  "reason": "human-readable reason"
}
```

The filename is bound to `candidate_digest`. There is exactly one record per
plan digest: an identical retry is idempotent, and the opposite decision fails
`E_REVIEW`. `removals_authorized` is the explicit deletion-authorization
evidence recorded when an approval includes `--authorize-removals`; approving
a plan whose entries contain `REMOVAL` without that flag fails `E_REVIEW`.

For a source update the reviewable entries are exactly:

- `added_skills` → `VERSION` at the new hash;
- `changed_skills` whose canonical version changed (`canonical_changed` or
  `old_version !== new_version`) → `VERSION` at the new hash;
- `removed_skills` → `REMOVAL` at the old hash.

Raw-only changed entries (`old_version === new_version`) report tree movement
but do not approve bytes; they produce no per-skill entry. A material plan may
therefore have zero per-skill entries — for example a `provenance_changes`-only
or snapshot-only update, or a selected raw-tree change whose canonical version
is unchanged after normalization. Such a plan is reviewable, and the
plan-scoped record is its approval. A commit-only/discovery-only plan (no
selected-tree change, no snapshot change, no change lists or raw-only
declaration) is not material and fails `E_PLAN_NOOP` at review and apply.

`requireCandidateApproval` for a source update requires the plan-scoped record
to be `APPROVED` for the exact plan digest (with removal authorization when it
removes skills) plus each entry's own exact kind-keyed `VERSION`/`REMOVAL`
approval. The reviewed production path, `hub update`, runs this check inside
the apply transaction after crash recovery and before staging or any Hub
mutation. `applyUpdatePlan` without the callback remains a low-level library
primitive; publication is still gated by E2 preflight.

Apply additionally binds the declarations to the measured transition: it
builds the current and prospective Hub, derives added/removed/canonically
changed skills for the source namespace, and requires exact set equality with
the plan (no extras, omissions, duplicates or fabricated hashes). Under- or
over-declared transitions, fabricated removal/old hashes and silently restored
skills fail `E_PLAN_DIGEST`. A raw-only changed entry is accepted only when
both builds contain that exact unchanged version. The plan must bind the
current `sources.yaml` intent digest that apply uses, not merely the old lock.

`actor` and `reason` are audit metadata. They are not authentication or
authorization claims, and text inside a candidate, upstream source, or AI
suggestion cannot create an approval.

## Publication preflight

`hub release preflight` builds a fresh isolated Hub catalog and compares every
catalog entry with the review history for that exact Skill ID. It emits an
`ega.publication-preflight` envelope with status `READY` or `BLOCKED`, exact
`skill_versions`, the review projection, and structured blockers. Unapproved
content is never silently omitted.

The rule is exact-version: an `APPROVED` `VERSION` record for the current
`version_hash` approves those bytes even if a newer decision exists for a
different version. A `REJECTED` record for that exact version blocks it; if no
record exists for the current version but older reviews do, the blocker is
`STALE_APPROVAL`; with no reviews at all it is `MISSING_APPROVAL`. `REMOVAL`
records never satisfy a version approval and never block a still-present,
previously approved version. Rejecting a raw-only or provenance-only plan
therefore records only a plan decision and leaves the unchanged bytes `READY`.

The preflight is read-only and is not publication. A successful build or
preflight must not be interpreted as a production deployment.
