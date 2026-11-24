// Contract B review/approval support (issue #209, PR 1).
//
// Contract B `ega.update-plan` envelopes must be reviewable by the existing
// E1 review store and E2 publication preflight without synthetic A1 plans.
// These tests prove the positive lifecycle, explicit removal authorization,
// and every fail-closed negative path: stale plan/lock, tampered digest,
// reordered/duplicate entries, foreign config digest, missing/rejected review,
// CAS mismatch, idempotent retry and v1 record compatibility.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { createEnvelope } from "../../packages/hashing/dist/index.js";
import {
  HubError,
  acquireSource,
  applyAdoptionPlan,
  buildHub,
  buildHubRelease,
  createAdoptionPlan,
  latestVersionReviews,
  parseSourcesYaml,
  preflightPublication,
  readHubIntakeState,
  readReviewRecords,
  releaseAcquiredSource,
  requireCandidateApproval,
  sourceConfigDigest,
  stageAdoptionPlan,
  versionReviewHistory,
  writeCandidateReview,
} from "../../packages/project/dist/index.js";
import { createImportPlan, emptyRegistryTarget } from "../../packages/registry/dist/index.js";
import { runHubUpdate } from "../../packages/cli/dist/index.js";

const CLI = join(process.cwd(), "packages", "cli", "bin", "ega-skills.mjs");
const NAMESPACE = "upstream";

function git(dir, ...args) {
  execFileSync("git", ["-C", dir, "-c", "user.name=contract-b", "-c", "user.email=contract-b@example.test", "-c", "core.autocrlf=false", ...args], { stdio: "pipe" });
}

function skill(name, body) {
  return `---\nname: ${name}\ndescription: ${name} contract B review fixture skill.\n---\n\n${body}\n`;
}

function writeSkill(root, relative, name, body) {
  const dir = join(root, ...relative.split("/"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), skill(name, body));
}

function runCli(...args) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd: process.cwd(), encoding: "utf8" });
}

function successfulCli(...args) {
  const result = runCli(...args);
  assert.equal(result.status, 0, `${args.join(" ")}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

function codeOf(error) {
  assert.ok(error instanceof HubError, `expected HubError, got ${String(error)}`);
  return error.code;
}

function assertHubCode(fn, code) {
  assert.throws(fn, (error) => {
    assert.equal(codeOf(error), code, error instanceof Error ? error.message : String(error));
    return true;
  });
}

async function assertHubCodeAsync(fn, code) {
  await assert.rejects(fn, (error) => {
    assert.equal(codeOf(error), code, error instanceof Error ? error.message : String(error));
    return true;
  });
}

/** alpha+beta at A. At B, beta changes; gamma may appear and beta may vanish. */
function makeUpdateRepo({ addGamma = false, deleteBeta = false } = {}) {
  const repo = mkdtempSync(join(tmpdir(), "ega-cbr-repo-"));
  git(repo, "init", "-b", "main");
  writeSkill(repo, "skills/alpha", "alpha", "Alpha body A.");
  writeSkill(repo, "skills/beta", "beta", "Beta body A.");
  writeFileSync(join(repo, "LICENSE"), "Contract B fixture license.\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "A");
  const shaA = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

  writeSkill(repo, "skills/beta", "beta", "Beta body B, changed upstream.");
  if (addGamma) writeSkill(repo, "skills/gamma", "gamma", "Gamma body B, new upstream skill.");
  if (deleteBeta) rmSync(join(repo, "skills", "beta"), { recursive: true, force: true });
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "B");
  const shaB = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  return { repo, shaA, shaB };
}

function sourcesYaml(repository, roots) {
  return `schema_version: 1
sources:
  upstream:
    type: git
    repository: ${JSON.stringify(repository)}
    ref: main
    namespace: ${NAMESPACE}
    selection:
      roots:
${roots.map((root) => `        - ${JSON.stringify(root)}`).join("\n")}
    provenance_files:
      - LICENSE
`;
}

/** Adopt the fixture repo at commit A through the real A1 pipeline, including
 *  the initial exact-version approvals preflight needs. */
async function adoptAtA(t, { repo, shaA, roots }) {
  const base = mkdtempSync(join(tmpdir(), "ega-cbr-hub-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const hub = join(base, "hub");
  mkdirSync(hub);
  const acquired = acquireSource({ commit: shaA, provenanceFiles: ["LICENSE"], ref: "main", roots, source: repo, sourceType: "git" });
  let plan;
  try {
    const importPlan = await createImportPlan({ sourcePath: acquired.snapshotDir, namespace: NAMESPACE, target: emptyRegistryTarget() });
    plan = createAdoptionPlan({ hub: readHubIntakeState(hub), importPlan, namespace: NAMESPACE, source: acquired, sourceId: "upstream" });
  } finally {
    releaseAcquiredSource(acquired);
  }
  const planPath = join(base, "adoption-plan.json");
  writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`);
  await stageAdoptionPlan(plan, hub);
  const review = writeCandidateReview({ candidate: plan, decision: "APPROVED", expectedRevision: 0, hubDir: hub });
  assert.equal(review.revision, 1);
  const applied = await applyAdoptionPlan({ hubDir: hub, plan });
  assert.equal(applied.status, "COMMITTED");
  const versions = Object.fromEntries((await buildHub(hub)).skills.map((entry) => [entry.skillId, entry.versionHash]));
  return { base, hub, versions };
}

function checkUpdates(hub, planPath) {
  const result = successfulCli("hub", "check", "upstream", hub, "--output", planPath);
  assert.equal(result.status, "UPDATE_AVAILABLE");
  const document = JSON.parse(readFileSync(planPath, "utf8"));
  assert.equal(document.object_type, "ega.update-plan");
  return document;
}

function reviewUpdate(hub, planPath, decision, revisions, extra = []) {
  const revisionsPath = join(dirname(planPath), `revisions-${decision}-${Object.keys(revisions).length}.json`);
  writeFileSync(revisionsPath, `${JSON.stringify(revisions)}\n`);
  return runCli("hub", "intake", "review", "--candidate", planPath, "--decision", decision, "--expected-revisions", revisionsPath, ...extra, hub);
}

function resignedPlan(payload) {
  return createEnvelope({ object_type: "ega.update-plan", payload, schema_version: 1 });
}

test("CB-01: check -> approve -> update -> build -> preflight READY keeps unchanged approvals", async (t) => {
  const fixture = makeUpdateRepo({ addGamma: true });
  t.after(() => rmSync(fixture.repo, { recursive: true, force: true }));
  const { base, hub, versions: versionsA } = await adoptAtA(t, { ...fixture, roots: ["skills/alpha", "skills/beta"] });

  // A deliberate, reviewed selection-intent change adds gamma's root; the
  // plan binds the current sources.yaml digest rather than the old lock's.
  writeFileSync(join(hub, "sources.yaml"), sourcesYaml(fixture.repo, ["skills/alpha", "skills/beta", "skills/gamma"]));
  const planPath = join(base, "update-plan.json");
  const plan = checkUpdates(hub, planPath);
  assert.equal(plan.payload.source_id, "upstream");
  assert.equal(plan.payload.expected_old.resolved_commit, fixture.shaA);
  assert.equal(plan.payload.target_commit, fixture.shaB);
  assert.deepEqual(plan.payload.changed_skills.map((entry) => entry.skill_ref), ["upstream/beta"]);
  assert.deepEqual(plan.payload.added_skills.map((entry) => entry.skill_ref), ["upstream/gamma"]);
  assert.deepEqual(plan.payload.removed_skills, []);
  // The plan binds the CURRENT sources.yaml intent (gamma's root was added),
  // not the old adopted lock digest.
  assert.equal(plan.payload.source_config_digest, sourceConfigDigest(parseSourcesYaml(readFileSync(join(hub, "sources.yaml"), "utf8")).sources.upstream));

  const approved = reviewUpdate(hub, planPath, "approve", { "upstream/beta": 1, "upstream/gamma": 0 });
  assert.equal(approved.status, 0, approved.stderr);
  assert.equal(JSON.parse(approved.stdout).revision, 2);

  const updated = successfulCli("hub", "update", "--plan", planPath, hub);
  assert.equal(updated.record.resolved_commit, fixture.shaB);

  const build = await buildHub(hub);
  const versions = Object.fromEntries(build.skills.map((entry) => [entry.skillId, entry.versionHash]));
  assert.deepEqual(Object.keys(versions).sort(), ["upstream/alpha", "upstream/beta", "upstream/gamma"]);
  assert.equal(versions["upstream/alpha"], versionsA["upstream/alpha"], "unchanged skill keeps its exact version");
  assert.notEqual(versions["upstream/beta"], versionsA["upstream/beta"]);

  const preflight = await preflightPublication(hub, build);
  assert.equal(preflight.payload.status, "READY");
  assert.deepEqual(preflight.payload.blockers, []);
  assert.deepEqual(preflight.payload.skill_versions, versions);
  assert.equal(preflight.payload.reviews.every((review) => review.decision === "APPROVED"), true);

  // alpha was not part of the update plan, so its original approval is intact.
  const alpha = latestVersionReviews(hub).get("upstream/alpha");
  assert.equal(alpha?.payload.revision, 1);
  assert.equal(alpha?.payload.version_hash, versionsA["upstream/alpha"]);

  // The complete freezing release build still works over the updated Hub.
  const release = await buildHubRelease(hub);
  assert.deepEqual(release.release.payload.skill_versions, {
    "upstream/alpha": versions["upstream/alpha"],
    "upstream/beta": versions["upstream/beta"],
    "upstream/gamma": versions["upstream/gamma"],
  });
});

test("CB-02: removal needs explicit authorization, keeps history and never invents a version", async (t) => {
  const fixture = makeUpdateRepo({ deleteBeta: true });
  t.after(() => rmSync(fixture.repo, { recursive: true, force: true }));
  const { base, hub, versions: versionsA } = await adoptAtA(t, { ...fixture, roots: ["skills/alpha", "skills/beta"] });

  // A reviewed selection-intent change narrows the roots to the parent folder;
  // beta no longer exists at commit B, so the plan removes it.
  writeFileSync(join(hub, "sources.yaml"), sourcesYaml(fixture.repo, ["skills"]));
  const planPath = join(base, "removal-plan.json");
  const plan = checkUpdates(hub, planPath);
  assert.deepEqual(plan.payload.removed_skills.map((entry) => entry.skill_ref), ["upstream/beta"]);
  assert.equal(plan.payload.removed_skills[0].version_hash, versionsA["upstream/beta"], "removal carries the OLD hash only");
  assert.deepEqual(plan.payload.added_skills, []);
  assert.deepEqual(plan.payload.changed_skills, []);

  const before = readReviewRecords(hub).length;
  const unauthorized = reviewUpdate(hub, planPath, "approve", { "upstream/beta": 1 });
  assert.notEqual(unauthorized.status, 0);
  assert.match(unauthorized.stderr, /E_REVIEW/);
  assert.equal(readReviewRecords(hub).length, before, "unauthorized approval writes nothing");

  const authorized = reviewUpdate(hub, planPath, "approve", { "upstream/beta": 1 }, ["--authorize-removals"]);
  assert.equal(authorized.status, 0, authorized.stderr);

  const updated = successfulCli("hub", "update", "--plan", planPath, hub);
  assert.equal(updated.record.resolved_commit, fixture.shaB);

  const records = readReviewRecords(hub).filter((record) => record.payload.skill_id === "upstream/beta");
  assert.deepEqual(records.map((record) => record.payload.approval_kind), ["VERSION", "REMOVAL"]);
  assert.deepEqual(records.map((record) => record.payload.revision), [1, 2]);
  assert.equal(records[1].payload.version_hash, versionsA["upstream/beta"]);
  assert.equal(records[1].payload.decision, "APPROVED");

  const build = await buildHub(hub);
  assert.deepEqual(build.skills.map((entry) => entry.skillId), ["upstream/alpha"]);
  const preflight = await preflightPublication(hub, build);
  assert.equal(preflight.payload.status, "READY");
  assert.deepEqual(Object.keys(preflight.payload.skill_versions), ["upstream/alpha"]);

  const release = await buildHubRelease(hub);
  assert.deepEqual(release.release.payload.skill_versions, { "upstream/alpha": versionsA["upstream/alpha"] });
});

test("CB-03: missing approval blocks update; rejection blocks update but not the published version", async (t) => {
  const fixture = makeUpdateRepo();
  t.after(() => rmSync(fixture.repo, { recursive: true, force: true }));
  const { base, hub, versions } = await adoptAtA(t, { ...fixture, roots: ["skills/alpha", "skills/beta"] });

  const planPath = join(base, "plan-missing.json");
  checkUpdates(hub, planPath);
  await assertHubCodeAsync(() => runHubUpdate({ hub, plan: planPath }), "E_REVIEW");

  const rejected = reviewUpdate(hub, planPath, "reject", { "upstream/beta": 1 });
  assert.equal(rejected.status, 0, rejected.stderr);
  await assertHubCodeAsync(() => runHubUpdate({ hub, plan: planPath }), "E_REVIEW");

  // The rejection concerns beta's NEW version; the currently built version is
  // still exactly approved and remains publishable until the update is applied.
  const current = await preflightPublication(hub);
  assert.equal(current.payload.status, "READY");
  assert.equal(current.payload.skill_versions["upstream/beta"], versions["upstream/beta"]);
  assert.equal((await buildHub(hub)).skills.length, 2);
});

test("CB-04: stale plan fails closed at review and at update", async (t) => {
  const fixture = makeUpdateRepo();
  t.after(() => rmSync(fixture.repo, { recursive: true, force: true }));
  const { base, hub } = await adoptAtA(t, { ...fixture, roots: ["skills/alpha", "skills/beta"] });

  const planPath = join(base, "plan.json");
  const plan = checkUpdates(hub, planPath);
  const approved = reviewUpdate(hub, planPath, "approve", { "upstream/beta": 1 });
  assert.equal(approved.status, 0, approved.stderr);
  successfulCli("hub", "update", "--plan", planPath, hub);

  assertHubCode(() => writeCandidateReview({ candidate: plan, decision: "APPROVED", expectedRevision: 2, hubDir: hub }), "E_PLAN_STALE");
  await assertHubCodeAsync(() => runHubUpdate({ hub, plan: planPath }), "E_PLAN_STALE");
});

test("CB-05: tampered plan digest fails closed", async (t) => {
  const fixture = makeUpdateRepo();
  t.after(() => rmSync(fixture.repo, { recursive: true, force: true }));
  const { base, hub } = await adoptAtA(t, { ...fixture, roots: ["skills/alpha", "skills/beta"] });

  const planPath = join(base, "plan-tampered.json");
  const plan = checkUpdates(hub, planPath);
  const tampered = { ...plan, digest: `sha256:${"0".repeat(64)}` };
  writeFileSync(planPath, `${JSON.stringify(tampered, null, 2)}\n`);

  assertHubCode(() => writeCandidateReview({ candidate: tampered, decision: "APPROVED", expectedRevision: 1, hubDir: hub }), "E_PLAN_DIGEST");
  await assertHubCodeAsync(() => runHubUpdate({ hub, plan: planPath }), "E_PLAN_DIGEST");
});

test("CB-06: reordered and duplicate entries fail closed", async (t) => {
  const fixture = makeUpdateRepo({ addGamma: true });
  t.after(() => rmSync(fixture.repo, { recursive: true, force: true }));
  const { base, hub } = await adoptAtA(t, { ...fixture, roots: ["skills/alpha", "skills/beta"] });
  writeFileSync(join(hub, "sources.yaml"), sourcesYaml(fixture.repo, ["skills/alpha", "skills/beta", "skills/gamma"]));

  const planPath = join(base, "plan.json");
  const plan = checkUpdates(hub, planPath);
  const foreignHash = `sha256:${"1".repeat(64)}`;

  const reordered = resignedPlan({
    ...structuredClone(plan.payload),
    added_skills: [
      { skill_ref: "upstream/zzz", version_hash: foreignHash },
      { skill_ref: "upstream/gamma", version_hash: plan.payload.added_skills[0].version_hash },
    ],
  });
  assertHubCode(() => writeCandidateReview({ candidate: reordered, decision: "APPROVED", expectedRevision: 1, hubDir: hub }), "E_PLAN_SCHEMA");

  const duplicated = resignedPlan({
    ...structuredClone(plan.payload),
    added_skills: [{ ...plan.payload.added_skills[0] }, { ...plan.payload.added_skills[0] }],
  });
  assertHubCode(() => writeCandidateReview({ candidate: duplicated, decision: "APPROVED", expectedRevision: 1, hubDir: hub }), "E_PLAN_SCHEMA");

  const crossListed = resignedPlan({
    ...structuredClone(plan.payload),
    removed_skills: [{ skill_ref: "upstream/gamma", version_hash: foreignHash }],
  });
  assertHubCode(() => writeCandidateReview({ candidate: crossListed, decision: "APPROVED", expectedRevision: 1, hubDir: hub }), "E_PLAN_SCHEMA");
});

test("CB-07: foreign source config digest fails closed", async (t) => {
  const fixture = makeUpdateRepo();
  t.after(() => rmSync(fixture.repo, { recursive: true, force: true }));
  const { base, hub } = await adoptAtA(t, { ...fixture, roots: ["skills/alpha", "skills/beta"] });

  const planPath = join(base, "plan.json");
  const plan = checkUpdates(hub, planPath);
  const foreign = resignedPlan({ ...structuredClone(plan.payload), source_config_digest: `sha256:${"f".repeat(64)}` });
  assertHubCode(() => writeCandidateReview({ candidate: foreign, decision: "APPROVED", expectedRevision: 1, hubDir: hub }), "E_LOCK_MISMATCH");
  const foreignPath = join(base, "plan-foreign.json");
  writeFileSync(foreignPath, `${JSON.stringify(foreign, null, 2)}\n`);
  await assertHubCodeAsync(() => runHubUpdate({ hub, plan: foreignPath }), "E_LOCK_MISMATCH");
});

test("CB-08: CAS mismatch and idempotent retry preserve the batch semantics", async (t) => {
  const fixture = makeUpdateRepo();
  t.after(() => rmSync(fixture.repo, { recursive: true, force: true }));
  const { base, hub } = await adoptAtA(t, { ...fixture, roots: ["skills/alpha", "skills/beta"] });

  const planPath = join(base, "plan.json");
  const plan = checkUpdates(hub, planPath);
  assertHubCode(() => writeCandidateReview({ candidate: plan, decision: "APPROVED", expectedRevisions: { "upstream/beta": 0 }, hubDir: hub }), "E_REVIEW");
  assert.equal(readReviewRecords(hub).filter((record) => record.payload.skill_id === "upstream/beta").length, 1);

  const first = writeCandidateReview({ candidate: plan, decision: "APPROVED", expectedRevisions: { "upstream/beta": 1 }, hubDir: hub });
  assert.equal(first.records[0].payload.revision, 2);
  const count = readReviewRecords(hub).length;
  const retry = writeCandidateReview({ candidate: plan, decision: "APPROVED", expectedRevisions: { "upstream/beta": 1 }, hubDir: hub });
  assert.equal(retry.request_id, first.request_id);
  assert.equal(readReviewRecords(hub).length, count);
  assertHubCode(() => writeCandidateReview({ candidate: plan, decision: "APPROVED", expectedRevisions: { "upstream/beta": 1 }, hubDir: hub, reason: "different request" }), "E_REVIEW");
});

test("CB-09: actor text is audit metadata only and cannot authorize or alter a plan", async (t) => {
  const fixture = makeUpdateRepo();
  t.after(() => rmSync(fixture.repo, { recursive: true, force: true }));
  const { base, hub } = await adoptAtA(t, { ...fixture, roots: ["skills/alpha", "skills/beta"] });

  const planPath = join(base, "plan.json");
  const plan = checkUpdates(hub, planPath);
  const rejected = writeCandidateReview({ actor: "MORTAKI0", candidate: plan, decision: "REJECTED", expectedRevisions: { "upstream/beta": 1 }, hubDir: hub });
  assert.equal(rejected.records[0].payload.actor, "MORTAKI0");
  await assertHubCodeAsync(() => runHubUpdate({ hub, plan: planPath }), "E_REVIEW");

  const forged = resignedPlan({ ...structuredClone(plan.payload), actor: "MORTAKI0" });
  const forgedPath = join(base, "plan-forged-actor.json");
  writeFileSync(forgedPath, `${JSON.stringify(forged, null, 2)}\n`);
  await assertHubCodeAsync(() => runHubUpdate({ hub, plan: forgedPath }), "E_PLAN_SCHEMA");
});

test("CB-10: v1 review records and batches still read as VERSION approvals", async (t) => {
  const fixture = makeUpdateRepo();
  t.after(() => rmSync(fixture.repo, { recursive: true, force: true }));
  const { hub } = await adoptAtA(t, { ...fixture, roots: ["skills/alpha", "skills/beta"] });

  // Convert the committed v2 adoption batch into the frozen v1 shape.
  const batchDir = join(hub, "intake", "review-batches");
  const batches = readdirSync(batchDir).filter((name) => name.endsWith(".json"));
  assert.ok(batches.length > 0);
  for (const name of batches) {
    const batch = JSON.parse(readFileSync(join(batchDir, name), "utf8"));
    const decisions = batch.payload.decisions.map(({ approval_kind: _dropped, ...rest }) => rest);
    const legacy = createEnvelope({ object_type: "ega.intake-review-batch", payload: { ...batch.payload, decisions }, schema_version: 1 });
    rmSync(join(batchDir, name));
    writeFileSync(join(batchDir, `b-${legacy.payload.request_id.replace(/^sha256:/, "")}.json`), `${JSON.stringify(legacy, null, 2)}\n`);
  }
  const legacyName = readdirSync(batchDir).find((name) => name.endsWith(".json"));
  assert.ok(legacyName);
  assert.equal(JSON.parse(readFileSync(join(batchDir, legacyName), "utf8")).schema_version, 1);
  const projected = readReviewRecords(hub);
  assert.equal(projected.length, 2);
  assert.equal(projected.every((record) => record.payload.approval_kind === "VERSION"), true);
  assert.deepEqual(projected.map((record) => record.payload.revision), [1, 1]);
  assert.equal((await preflightPublication(hub)).payload.status, "READY");
  assert.equal(versionReviewHistory(hub).size, 2);

  // A directly authored v1 record file is also accepted and normalized.
  const legacyHub = mkdtempSync(join(tmpdir(), "ega-cbr-v1-record-"));
  t.after(() => rmSync(legacyHub, { recursive: true, force: true }));
  const legacyRecord = createEnvelope({
    object_type: "ega.intake-review",
    payload: {
      actor: "owner",
      candidate_digest: `sha256:${"a".repeat(64)}`,
      decision: "APPROVED",
      previous_review_digest: null,
      reason: "legacy approval",
      revision: 1,
      skill_id: "legacy/alpha",
      version_hash: `sha256:${"b".repeat(64)}`,
    },
    schema_version: 1,
  });
  mkdirSync(join(legacyHub, "intake", "approvals", "legacy", "alpha"), { recursive: true });
  writeFileSync(join(legacyHub, "intake", "approvals", "legacy", "alpha", "r000001.json"), `${JSON.stringify(legacyRecord, null, 2)}\n`);
  const [read] = readReviewRecords(legacyHub);
  assert.equal(read.payload.approval_kind, "VERSION");
  assert.equal(read.schema_version, 1);
});

test("CB-11: approval is required by the public apply path and leaves no side effects", async (t) => {
  const fixture = makeUpdateRepo();
  t.after(() => rmSync(fixture.repo, { recursive: true, force: true }));
  const { base, hub } = await adoptAtA(t, { ...fixture, roots: ["skills/alpha", "skills/beta"] });

  const planPath = join(base, "plan.json");
  const plan = checkUpdates(hub, planPath);
  const lockBefore = readFileSync(join(hub, "sources.lock.yaml"), "utf8");
  const betaBefore = readFileSync(join(hub, "external", "upstream", "repo", "skills", "beta", "SKILL.md"), "utf8");

  await assertHubCodeAsync(() => runHubUpdate({ hub, plan: planPath }), "E_REVIEW");
  assertHubCode(() => requireCandidateApproval(hub, plan), "E_REVIEW");
  assert.equal(readFileSync(join(hub, "sources.lock.yaml"), "utf8"), lockBefore);
  assert.equal(readFileSync(join(hub, "external", "upstream", "repo", "skills", "beta", "SKILL.md"), "utf8"), betaBefore);
  assert.equal(existsSync(join(hub, ".hub-journal.json")), false);
  assert.equal(existsSync(join(hub, ".staging")), false);
});
