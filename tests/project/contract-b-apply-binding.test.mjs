// Round-2 binding tests for Contract B review support (issue #209).
//
// These prove the apply-time declarations are bound to the measured
// current -> prospective transition, that material zero-entry plans are
// reviewable through a plan-scoped record, that the approval gate runs after
// crash recovery, and that the review binds the exact configuration apply uses.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createEnvelope } from "../../packages/hashing/dist/index.js";
import {
  HubError,
  acquireSource,
  applyAdoptionPlan,
  buildHub,
  createAdoptionPlan,
  parseSourcesLockYaml,
  parseSourcesYaml,
  preflightPublication,
  readHubIntakeState,
  readJournal,
  readPlanReviewRecords,
  readReviewRecords,
  releaseAcquiredSource,
  requireCandidateApproval,
  stageAdoptionPlan,
  verifySourcesLock,
  writeCandidateReview,
  writeJournal,
} from "../../packages/project/dist/index.js";
import { runHubCheck, runHubUpdate } from "../../packages/cli/dist/index.js";
import { createImportPlan, emptyRegistryTarget } from "../../packages/registry/dist/index.js";

const NAMESPACE = "upstream";

function git(dir, ...args) {
  execFileSync("git", ["-C", dir, "-c", "user.name=contract-b", "-c", "user.email=contract-b@example.test", "-c", "core.autocrlf=false", ...args], { stdio: "pipe" });
}

function skill(name, body, eol = "\n") {
  const text = `---\nname: ${name}\ndescription: ${name} contract B binding fixture skill.\n---\n\n${body}\n`;
  return eol === "\n" ? text : text.replace(/\n/g, eol);
}

function writeSkill(root, relative, name, body, eol = "\n") {
  const dir = join(root, ...relative.split("/"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), skill(name, body, eol));
}

function makeRepo() {
  const repo = mkdtempSync(join(tmpdir(), "ega-cbb-repo-"));
  git(repo, "init", "-b", "main");
  writeSkill(repo, "skills/alpha", "alpha", "Alpha body A.");
  writeSkill(repo, "skills/beta", "beta", "Beta body A.");
  writeFileSync(join(repo, "LICENSE"), "Contract B binding license.\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "A");
  const shaA = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  return { repo, shaA };
}

function commit(repo, mutate, message) {
  mutate();
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", message);
  return execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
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

async function adopt(t, { repo, shaA, roots }) {
  const base = mkdtempSync(join(tmpdir(), "ega-cbb-hub-"));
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
  await stageAdoptionPlan(plan, hub);
  writeCandidateReview({ candidate: plan, decision: "APPROVED", expectedRevision: 0, hubDir: hub });
  const applied = await applyAdoptionPlan({ hubDir: hub, plan });
  assert.equal(applied.status, "COMMITTED");
  const versions = Object.fromEntries((await buildHub(hub)).skills.map((entry) => [entry.skillId, entry.versionHash]));
  return { base, hub, versions };
}

async function checkPlan(hub, planPath) {
  const result = await runHubCheck({ hub, output: planPath, sourceId: "upstream" });
  assert.equal(result.status, "UPDATE_AVAILABLE");
  return JSON.parse(readFileSync(planPath, "utf8"));
}

function resign(payload) {
  return createEnvelope({ object_type: "ega.update-plan", payload, schema_version: 1 });
}

function writePlan(path, document) {
  writeFileSync(path, `${JSON.stringify(document, null, 2)}\n`);
  return document;
}

function planReviewPath(hub, digest) {
  return join(hub, "intake", "plan-approvals", `${digest.replace(/^sha256:/, "")}.json`);
}

function lockBytes(hub) {
  return readFileSync(join(hub, "sources.lock.yaml"), "utf8");
}

function adoptedFile(hub, relative) {
  return readFileSync(join(hub, "external", "upstream", "repo", ...relative.split("/")), "utf8");
}

function assertNoMutationArtifacts(hub) {
  assert.equal(existsSync(join(hub, ".hub-journal.json")), false);
  assert.equal(existsSync(join(hub, ".staging")), false);
  assert.equal(existsSync(join(hub, ".backup")), false);
}

async function expectCode(fn, code) {
  await assert.rejects(fn, (error) => {
    assert.ok(error instanceof HubError, `expected HubError, got ${String(error)}`);
    assert.equal(error.code, code, error instanceof Error ? error.message : String(error));
    return true;
  });
}

test("B1: under-declared removal fails closed with no hub mutation", async (t) => {
  const { repo, shaA } = makeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const shaB = commit(repo, () => rmSync(join(repo, "skills", "beta"), { recursive: true, force: true }), "delete beta");
  const { base, hub } = await adopt(t, { repo, roots: ["skills/alpha", "skills/beta"], shaA });
  writeFileSync(join(hub, "sources.yaml"), sourcesYaml(repo, ["skills"]));

  const planPath = join(base, "plan.json");
  const plan = await checkPlan(hub, planPath);
  assert.deepEqual(plan.payload.removed_skills.map((entry) => entry.skill_ref), ["upstream/beta"]);

  const undeclared = resign({ ...structuredClone(plan.payload), removed_skills: [] });
  writePlan(planPath, undeclared);
  writeCandidateReview({ candidate: undeclared, decision: "APPROVED", expectedRevision: 0, hubDir: hub });
  assert.equal(readPlanReviewRecords(hub).get(undeclared.digest)?.payload.decision, "APPROVED");

  const beforeLock = lockBytes(hub);
  await expectCode(() => runHubUpdate({ hub, plan: planPath }), "E_PLAN_DIGEST");
  assert.equal(lockBytes(hub), beforeLock);
  assert.equal(adoptedFile(hub, "skills/beta/SKILL.md"), skill("beta", "Beta body A."));
  assert.equal(readPlanReviewRecords(hub).size, 1);
  assertNoMutationArtifacts(hub);
});

test("B1: under-declared addition fails closed with no hub mutation", async (t) => {
  const { repo, shaA } = makeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  commit(repo, () => {
    writeSkill(repo, "skills/beta", "beta", "Beta body B.");
    writeSkill(repo, "skills/gamma", "gamma", "Gamma body B.");
  }, "change beta, add gamma");
  const { base, hub } = await adopt(t, { repo, roots: ["skills/alpha", "skills/beta"], shaA });
  writeFileSync(join(hub, "sources.yaml"), sourcesYaml(repo, ["skills/alpha", "skills/beta", "skills/gamma"]));

  const planPath = join(base, "plan.json");
  const plan = await checkPlan(hub, planPath);
  assert.deepEqual(plan.payload.added_skills.map((entry) => entry.skill_ref), ["upstream/gamma"]);

  const undeclared = resign({ ...structuredClone(plan.payload), added_skills: [] });
  writePlan(planPath, undeclared);
  writeCandidateReview({ candidate: undeclared, decision: "APPROVED", expectedRevisions: { "upstream/beta": 1 }, hubDir: hub });

  const beforeLock = lockBytes(hub);
  const beforeAlpha = adoptedFile(hub, "skills/alpha/SKILL.md");
  await expectCode(() => runHubUpdate({ hub, plan: planPath }), "E_PLAN_DIGEST");
  assert.equal(lockBytes(hub), beforeLock);
  assert.equal(adoptedFile(hub, "skills/alpha/SKILL.md"), beforeAlpha);
  assert.equal(existsSync(join(hub, "external", "upstream", "repo", "skills", "gamma")), false);
  assertNoMutationArtifacts(hub);
});

test("B1: fabricated removal hash and fabricated old_version fail closed", async (t) => {
  const removal = makeRepo();
  t.after(() => rmSync(removal.repo, { recursive: true, force: true }));
  commit(removal.repo, () => rmSync(join(removal.repo, "skills", "beta"), { recursive: true, force: true }), "delete beta");
  const { base, hub } = await adopt(t, { repo: removal.repo, roots: ["skills/alpha", "skills/beta"], shaA: removal.shaA });
  writeFileSync(join(hub, "sources.yaml"), sourcesYaml(removal.repo, ["skills"]));

  const removalPath = join(base, "removal.json");
  const removalPlan = await checkPlan(hub, removalPath);
  const fabricatedRemoval = resign({
    ...structuredClone(removalPlan.payload),
    removed_skills: [{ skill_ref: "upstream/beta", version_hash: `sha256:${"1".repeat(64)}` }],
  });
  writePlan(removalPath, fabricatedRemoval);
  writeCandidateReview({ authorizeRemovals: true, candidate: fabricatedRemoval, decision: "APPROVED", expectedRevisions: { "upstream/beta": 1 }, hubDir: hub });
  const beforeLock = lockBytes(hub);
  await expectCode(() => runHubUpdate({ hub, plan: removalPath }), "E_PLAN_DIGEST");
  assert.equal(lockBytes(hub), beforeLock);
  assert.equal(adoptedFile(hub, "skills/beta/SKILL.md"), skill("beta", "Beta body A."));
  assertNoMutationArtifacts(hub);

  const changed = makeRepo();
  t.after(() => rmSync(changed.repo, { recursive: true, force: true }));
  commit(changed.repo, () => writeSkill(changed.repo, "skills/beta", "beta", "Beta body B."), "change beta");
  const second = await adopt(t, { repo: changed.repo, roots: ["skills/alpha", "skills/beta"], shaA: changed.shaA });
  const changedPath = join(second.base, "changed.json");
  const changedPlan = await checkPlan(second.hub, changedPath);
  const fabricatedOld = resign({
    ...structuredClone(changedPlan.payload),
    changed_skills: changedPlan.payload.changed_skills.map((entry) => ({ ...entry, old_version: `sha256:${"2".repeat(64)}` })),
  });
  writePlan(changedPath, fabricatedOld);
  writeCandidateReview({ candidate: fabricatedOld, decision: "APPROVED", expectedRevisions: { "upstream/beta": 1 }, hubDir: second.hub });
  const secondLock = lockBytes(second.hub);
  await expectCode(() => runHubUpdate({ hub: second.hub, plan: changedPath }), "E_PLAN_DIGEST");
  assert.equal(lockBytes(second.hub), secondLock);
  assert.equal(adoptedFile(second.hub, "skills/beta/SKILL.md"), skill("beta", "Beta body A."));
  assertNoMutationArtifacts(second.hub);
});

test("B1: hidden restore of a previously removed skill cannot reuse its old approval", async (t) => {
  const { repo, shaA } = makeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const betaA = skill("beta", "Beta body A.");
  const shaB = commit(repo, () => rmSync(join(repo, "skills", "beta"), { recursive: true, force: true }), "delete beta");
  const { base, hub, versions } = await adopt(t, { repo, roots: ["skills/alpha", "skills/beta"], shaA });
  writeFileSync(join(hub, "sources.yaml"), sourcesYaml(repo, ["skills"]));

  const removalPath = join(base, "removal.json");
  const removal = await checkPlan(hub, removalPath);
  writeCandidateReview({ authorizeRemovals: true, candidate: removal, decision: "APPROVED", expectedRevisions: { "upstream/beta": 1 }, hubDir: hub });
  await runHubUpdate({ hub, plan: removalPath });
  assert.equal(existsSync(join(hub, "external", "upstream", "repo", "skills", "beta")), false);

  const shaC = commit(repo, () => {
    mkdirSync(join(repo, "skills", "beta"), { recursive: true });
    writeFileSync(join(repo, "skills", "beta", "SKILL.md"), betaA);
  }, "restore beta bytes");
  assert.notEqual(shaC, shaB);

  const restorePath = join(base, "restore.json");
  const restore = await checkPlan(hub, restorePath);
  assert.deepEqual(restore.payload.added_skills.map((entry) => entry.skill_ref), ["upstream/beta"]);
  // The restored bytes are the OLD version whose approval still exists; only
  // the measured transition can stop this from being published unseen.
  assert.equal(restore.payload.added_skills[0].version_hash, versions["upstream/beta"]);

  const hidden = resign({ ...structuredClone(restore.payload), added_skills: [] });
  writePlan(restorePath, hidden);
  writeCandidateReview({ candidate: hidden, decision: "APPROVED", expectedRevision: 0, hubDir: hub });
  assert.equal(readPlanReviewRecords(hub).get(hidden.digest)?.payload.decision, "APPROVED");

  const beforeLock = lockBytes(hub);
  await expectCode(() => runHubUpdate({ hub, plan: restorePath }), "E_PLAN_DIGEST");
  assert.equal(lockBytes(hub), beforeLock);
  assert.equal(existsSync(join(hub, "external", "upstream", "repo", "skills", "beta")), false);
  assertNoMutationArtifacts(hub);
});

test("B2: provenance-only plan is reviewable and publishes READY bytes", async (t) => {
  const { repo, shaA } = makeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  commit(repo, () => writeFileSync(join(repo, "LICENSE"), "Contract B binding license, updated.\n"), "license only");
  const { base, hub, versions } = await adopt(t, { repo, roots: ["skills/alpha", "skills/beta"], shaA });

  const planPath = join(base, "provenance.json");
  const plan = await checkPlan(hub, planPath);
  assert.deepEqual(plan.payload.added_skills, []);
  assert.deepEqual(plan.payload.removed_skills, []);
  assert.deepEqual(plan.payload.changed_skills, []);
  assert.deepEqual(plan.payload.provenance_changes, ["LICENSE"]);
  assert.notEqual(plan.payload.new_vendored_snapshot_digest, parseSourcesLockYaml(readFileSync(join(hub, "sources.lock.yaml"), "utf8")).sources.upstream.vendored_snapshot_digest);

  const review = writeCandidateReview({ candidate: plan, decision: "APPROVED", expectedRevision: 0, hubDir: hub });
  assert.deepEqual(review.records, []);
  assert.equal(readPlanReviewRecords(hub).get(plan.digest)?.payload.removals_authorized, false);
  assert.equal(readReviewRecords(hub).length, 2, "no per-skill bytes were approved or rejected");

  await runHubUpdate({ hub, plan: planPath });
  assert.equal(readFileSync(join(hub, "external", "upstream", "repo", "LICENSE"), "utf8"), "Contract B binding license, updated.\n");
  const build = await buildHub(hub);
  assert.deepEqual(Object.fromEntries(build.skills.map((entry) => [entry.skillId, entry.versionHash])), versions);
  assert.equal((await preflightPublication(hub, build)).payload.status, "READY");
  verifySourcesLock(parseSourcesYaml(readFileSync(join(hub, "sources.yaml"), "utf8")), parseSourcesLockYaml(readFileSync(join(hub, "sources.lock.yaml"), "utf8")));
  assertNoMutationArtifacts(hub);
});

test("B2: discovery-only plan fails E_PLAN_NOOP at review and apply", async (t) => {
  const { repo, shaA } = makeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  commit(repo, () => {
    mkdirSync(join(repo, "docs"), { recursive: true });
    writeFileSync(join(repo, "docs", "notes.md"), "Unselected documentation.\n");
  }, "discovery only");
  const { base, hub } = await adopt(t, { repo, roots: ["skills/alpha", "skills/beta"], shaA });

  const planPath = join(base, "discovery.json");
  const plan = await checkPlan(hub, planPath);
  assert.deepEqual(plan.payload.added_skills, []);
  assert.deepEqual(plan.payload.changed_skills, []);
  assert.deepEqual(plan.payload.removed_skills, []);
  assert.deepEqual(plan.payload.provenance_changes, []);
  assert.equal(plan.payload.new_selected_tree_digest, plan.payload.expected_old.selected_skill_tree_digest);

  assert.throws(() => writeCandidateReview({ candidate: plan, decision: "APPROVED", expectedRevision: 0, hubDir: hub }), (error) => error instanceof HubError && error.code === "E_PLAN_NOOP");
  assert.equal(existsSync(join(hub, "intake", "plan-approvals")), false);
  const beforeLock = lockBytes(hub);
  await expectCode(() => runHubUpdate({ hub, plan: planPath }), "E_PLAN_NOOP");
  assert.equal(lockBytes(hub), beforeLock);
  assertNoMutationArtifacts(hub);
});

test("B2: rejecting a raw-only plan leaves the approved bytes READY", async (t) => {
  const { repo, shaA } = makeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  commit(repo, () => writeSkill(repo, "skills/alpha", "alpha", "Alpha body A.", "\r\n"), "crlf only");
  const { base, hub, versions } = await adopt(t, { repo, roots: ["skills/alpha", "skills/beta"], shaA });

  const planPath = join(base, "raw-only.json");
  const plan = await checkPlan(hub, planPath);
  assert.deepEqual(plan.payload.changed_skills.map((entry) => entry.skill_ref), ["upstream/alpha"]);
  assert.equal(plan.payload.changed_skills[0].canonical_changed, false);
  assert.equal(plan.payload.changed_skills[0].old_version, plan.payload.changed_skills[0].new_version);
  assert.deepEqual(plan.payload.added_skills, []);
  assert.deepEqual(plan.payload.removed_skills, []);

  const review = writeCandidateReview({ candidate: plan, decision: "REJECTED", expectedRevision: 0, hubDir: hub });
  assert.deepEqual(review.records, []);
  assert.equal(readPlanReviewRecords(hub).get(plan.digest)?.payload.decision, "REJECTED");
  assert.equal(readPlanReviewRecords(hub).get(plan.digest)?.payload.removals_authorized, false);
  assert.equal(readReviewRecords(hub).filter((record) => record.payload.skill_id === "upstream/alpha").length, 1);

  const preflight = await preflightPublication(hub);
  assert.equal(preflight.payload.status, "READY");
  assert.equal(preflight.payload.skill_versions["upstream/alpha"], versions["upstream/alpha"]);
  const beforeLock = lockBytes(hub);
  await expectCode(() => runHubUpdate({ hub, plan: planPath }), "E_REVIEW");
  assert.equal(lockBytes(hub), beforeLock);
  assertNoMutationArtifacts(hub);
});

test("B3: approval gate runs after crash recovery", async (t) => {
  const { repo, shaA } = makeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const shaB = commit(repo, () => writeSkill(repo, "skills/beta", "beta", "Beta body B."), "change beta");
  const { base, hub } = await adopt(t, { repo, roots: ["skills/alpha", "skills/beta"], shaA });

  // Approved plan: a leftover PREPARED journal must be recovered, then apply.
  const approvedPath = join(base, "approved.json");
  const approved = await checkPlan(hub, approvedPath);
  writeCandidateReview({ candidate: approved, decision: "APPROVED", expectedRevisions: { "upstream/beta": 1 }, hubDir: hub });
  mkdirSync(join(hub, ".staging", "upstream"), { recursive: true });
  writeFileSync(join(hub, ".staging", "upstream", "orphan.txt"), "orphan\n");
  writeJournal(hub, {
    backup: ".backup",
    expected_old_commit: shaA,
    journal_version: 1,
    source_id: "upstream",
    staging: ".staging",
    state: "PREPARED",
    target_commit: "b".repeat(40),
  });
  const applied = await runHubUpdate({ hub, plan: approvedPath });
  assert.equal(applied.record.resolved_commit, shaB);
  assert.equal(readJournal(hub), null);
  assert.equal(adoptedFile(hub, "skills/beta/SKILL.md"), skill("beta", "Beta body B."));
  assertNoMutationArtifacts(hub);

  // Unapproved plan: recovery still runs, but apply must not mutate the Hub.
  const second = await adopt(t, { repo, roots: ["skills/alpha", "skills/beta"], shaA: shaA });
  const unapprovedPath = join(second.base, "unapproved.json");
  await checkPlan(second.hub, unapprovedPath);
  mkdirSync(join(second.hub, ".staging", "upstream"), { recursive: true });
  writeFileSync(join(second.hub, ".staging", "upstream", "orphan.txt"), "orphan\n");
  writeJournal(second.hub, {
    backup: ".backup",
    expected_old_commit: shaA,
    journal_version: 1,
    source_id: "upstream",
    staging: ".staging",
    state: "PREPARED",
    target_commit: "c".repeat(40),
  });
  const beforeLock = lockBytes(second.hub);
  await expectCode(() => runHubUpdate({ hub: second.hub, plan: unapprovedPath }), "E_REVIEW");
  assert.equal(lockBytes(second.hub), beforeLock);
  assert.equal(readJournal(second.hub), null, "recovery ran before the approval gate");
  assert.equal(existsSync(join(second.hub, ".staging")), false);
  assert.equal(adoptedFile(second.hub, "skills/beta/SKILL.md"), skill("beta", "Beta body A."));
});

test("B2: one immutable plan record per digest; opposite decision fails E_REVIEW", async (t) => {
  const { repo, shaA } = makeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  commit(repo, () => writeSkill(repo, "skills/beta", "beta", "Beta body B."), "change beta");
  const { base, hub } = await adopt(t, { repo, roots: ["skills/alpha", "skills/beta"], shaA });
  const planPath = join(base, "plan.json");
  const plan = await checkPlan(hub, planPath);

  writeCandidateReview({ candidate: plan, decision: "APPROVED", expectedRevisions: { "upstream/beta": 1 }, hubDir: hub });
  const recordPath = planReviewPath(hub, plan.digest);
  const approvedBytes = readFileSync(recordPath);
  assert.throws(
    () => writeCandidateReview({ candidate: plan, decision: "REJECTED", expectedRevisions: { "upstream/beta": 2 }, hubDir: hub }),
    (error) => error instanceof HubError && error.code === "E_REVIEW" && /immutable APPROVED decision/.test(error.message),
  );
  assert.deepEqual(readFileSync(recordPath), approvedBytes);
  assert.equal(readPlanReviewRecords(hub).size, 1);
});

test("B4: review binds the exact current sources.yaml intent apply uses", async (t) => {
  const { repo, shaA } = makeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const shaB = commit(repo, () => writeSkill(repo, "skills/beta", "beta", "Beta body B."), "change beta");
  const { base, hub } = await adopt(t, { repo, roots: ["skills/alpha", "skills/beta"], shaA });

  const originalSources = readFileSync(join(hub, "sources.yaml"), "utf8");
  const planPath = join(base, "plan.json");
  const plan = await checkPlan(hub, planPath);
  writeFileSync(join(hub, "sources.yaml"), originalSources.replace("ref: main", "ref: renamed-after-check"));
  assert.throws(
    () => writeCandidateReview({ candidate: plan, decision: "APPROVED", expectedRevisions: { "upstream/beta": 1 }, hubDir: hub }),
    (error) => error instanceof HubError && error.code === "E_LOCK_MISMATCH",
  );
  const beforeLock = lockBytes(hub);
  await expectCode(() => runHubUpdate({ hub, plan: planPath }), "E_LOCK_MISMATCH");
  assert.equal(lockBytes(hub), beforeLock);

  writeFileSync(join(hub, "sources.yaml"), originalSources);
  writeCandidateReview({ candidate: plan, decision: "APPROVED", expectedRevisions: { "upstream/beta": 1 }, hubDir: hub });
  const applied = await runHubUpdate({ hub, plan: planPath });
  assert.equal(applied.record.resolved_commit, shaB);
  verifySourcesLock(parseSourcesYaml(readFileSync(join(hub, "sources.yaml"), "utf8")), parseSourcesLockYaml(readFileSync(join(hub, "sources.lock.yaml"), "utf8")));
});

test("B5: v1 projections chain with new v2 decisions and keep preflight READY", async (t) => {
  const { repo, shaA } = makeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  commit(repo, () => writeSkill(repo, "skills/beta", "beta", "Beta body B."), "change beta");
  const { base, hub } = await adopt(t, { repo, roots: ["skills/alpha", "skills/beta"], shaA });

  const batchDir = join(hub, "intake", "review-batches");
  for (const name of readdirSync(batchDir).filter((entry) => entry.endsWith(".json"))) {
    const batch = JSON.parse(readFileSync(join(batchDir, name), "utf8"));
    const decisions = batch.payload.decisions.map(({ approval_kind: _dropped, ...rest }) => rest);
    const legacy = createEnvelope({ object_type: "ega.intake-review-batch", payload: { ...batch.payload, decisions }, schema_version: 1 });
    rmSync(join(batchDir, name));
    writeFileSync(join(batchDir, `b-${legacy.payload.request_id.replace(/^sha256:/, "")}.json`), `${JSON.stringify(legacy, null, 2)}\n`);
  }
  const planPath = join(base, "plan.json");
  const plan = await checkPlan(hub, planPath);
  writeCandidateReview({ candidate: plan, decision: "APPROVED", expectedRevisions: { "upstream/beta": 1 }, hubDir: hub });

  const beta = readReviewRecords(hub).filter((record) => record.payload.skill_id === "upstream/beta");
  assert.deepEqual(beta.map((record) => record.payload.revision), [1, 2]);
  assert.equal(beta[1].payload.previous_review_digest, beta[0].digest);
  assert.deepEqual(beta.map((record) => record.payload.approval_kind), ["VERSION", "VERSION"]);
  assert.equal((await preflightPublication(hub)).payload.status, "READY", "mixed v1/v2 approvals cover the current bytes");

  await runHubUpdate({ hub, plan: planPath });
  assert.equal((await preflightPublication(hub)).payload.status, "READY");
});

test("B5: batch and plan filenames are part of the immutable identity", async (t) => {
  const { repo, shaA } = makeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const { hub } = await adopt(t, { repo, roots: ["skills/alpha", "skills/beta"], shaA });

  const batchDir = join(hub, "intake", "review-batches");
  const [batchName] = readdirSync(batchDir).filter((entry) => entry.endsWith(".json"));
  assert.ok(batchName);
  renameSync(join(batchDir, batchName), join(batchDir, `b-${"0".repeat(64)}.json`));
  assert.throws(() => readReviewRecords(hub), (error) => error instanceof HubError && error.code === "E_REVIEW" && /filename does not match/.test(error.message));
  renameSync(join(batchDir, `b-${"0".repeat(64)}.json`), join(batchDir, batchName));

  writeFileSync(join(batchDir, "notes.json"), "{}\n");
  assert.throws(() => readReviewRecords(hub), (error) => error instanceof HubError && error.code === "E_REVIEW");
  rmSync(join(batchDir, "notes.json"));

  const planDir = join(hub, "intake", "plan-approvals");
  mkdirSync(planDir, { recursive: true });
  writeFileSync(join(planDir, "not-a-digest.json"), "{}\n");
  assert.throws(() => readPlanReviewRecords(hub), (error) => error instanceof HubError && error.code === "E_REVIEW");
  rmSync(join(planDir, "not-a-digest.json"));

  const validPlan = createEnvelope({
    object_type: "ega.intake-plan-review",
    payload: {
      actor: "local",
      candidate_digest: `sha256:${"a".repeat(64)}`,
      decision: "APPROVED",
      reason: "fixture",
      removals_authorized: false,
    },
    schema_version: 1,
  });
  writeFileSync(join(planDir, `${"b".repeat(64)}.json`), `${JSON.stringify(validPlan, null, 2)}\n`);
  assert.throws(() => readPlanReviewRecords(hub), (error) => error instanceof HubError && error.code === "E_REVIEW" && /filename does not match/.test(error.message));
});
