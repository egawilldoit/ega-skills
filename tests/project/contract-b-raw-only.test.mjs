// Round-3 regression: raw-only Contract B changes are material.
//
// #208 counts selected raw-tree content as publishable material even when the
// prepared canonical version hash is unchanged (line-ending/whitespace
// normalization). Such plans produce zero canonical review entries; they are
// reviewable through the plan-scoped record and must never be refused as
// E_PLAN_NOOP while the declaration itself is truthful at apply time.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  readPlanReviewRecords,
  readReviewRecords,
  releaseAcquiredSource,
  stageAdoptionPlan,
  verifySourcesLock,
  writeCandidateReview,
} from "../../packages/project/dist/index.js";
import { runHubCheck, runHubUpdate } from "../../packages/cli/dist/index.js";
import { createImportPlan, emptyRegistryTarget } from "../../packages/registry/dist/index.js";

const NAMESPACE = "upstream";

function git(dir, ...args) {
  execFileSync("git", ["-C", dir, "-c", "user.name=contract-b", "-c", "user.email=contract-b@example.test", "-c", "core.autocrlf=false", ...args], { stdio: "pipe" });
}

function skill(name, body, eol = "\n") {
  const text = `---\nname: ${name}\ndescription: ${name} raw-only fixture skill.\n---\n\n${body}\n`;
  return eol === "\n" ? text : text.replace(/\n/g, eol);
}

function writeSkill(root, relative, name, body, eol = "\n") {
  const dir = join(root, ...relative.split("/"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), skill(name, body, eol));
}

function makeRepo() {
  const repo = mkdtempSync(join(tmpdir(), "ega-cbro-repo-"));
  git(repo, "init", "-b", "main");
  writeSkill(repo, "skills/alpha", "alpha", "Alpha body.");
  writeSkill(repo, "skills/beta", "beta", "Beta body.");
  writeFileSync(join(repo, "LICENSE"), "Raw-only fixture license.\n");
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

async function adopt(t, { repo, shaA }) {
  const roots = ["skills/alpha", "skills/beta"];
  const base = mkdtempSync(join(tmpdir(), "ega-cbro-hub-"));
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
  assert.equal((await applyAdoptionPlan({ hubDir: hub, plan })).status, "COMMITTED");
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

function lockText(hub) {
  return readFileSync(join(hub, "sources.lock.yaml"), "utf8");
}

function lockCommit(hub) {
  return parseSourcesLockYaml(lockText(hub)).sources.upstream.resolved_commit;
}

function adoptedAlpha(hub) {
  return readFileSync(join(hub, "external", "upstream", "repo", "skills", "alpha", "SKILL.md"), "utf8");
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

/** Adopt at A, then commit a CRLF-only rewrite of alpha's SKILL.md at B. */
async function rawOnlyFixture(t) {
  const { repo, shaA } = makeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const shaB = commit(repo, () => writeSkill(repo, "skills/alpha", "alpha", "Alpha body.", "\r\n"), "crlf only");
  const { base, hub, versions } = await adopt(t, { repo, shaA });
  const planPath = join(base, "raw-only.json");
  const plan = await checkPlan(hub, planPath);
  return { base, hub, plan, planPath, shaA, shaB, versions };
}

function assertRawOnlyPlan(plan) {
  assert.deepEqual(plan.payload.added_skills, []);
  assert.deepEqual(plan.payload.removed_skills, []);
  assert.deepEqual(plan.payload.changed_skills.map((entry) => entry.skill_ref), ["upstream/alpha"]);
  const entry = plan.payload.changed_skills[0];
  assert.equal(entry.old_version, entry.new_version, "raw-only: canonical version is unchanged");
  assert.equal(entry.canonical_changed, false);
  assert.equal(entry.raw_changed, true);
}

test("raw-only approved plan advances lock/tree and keeps preflight READY", async (t) => {
  const { hub, plan, planPath, shaA, shaB, versions } = await rawOnlyFixture(t);
  assertRawOnlyPlan(plan);
  assert.equal(lockCommit(hub), shaA);

  const before = readReviewRecords(hub).length;
  const review = writeCandidateReview({ candidate: plan, decision: "APPROVED", expectedRevision: 0, hubDir: hub });
  assert.deepEqual(review.records, [], "raw-only changes create no VERSION approvals");
  assert.equal(readReviewRecords(hub).length, before);
  const planReview = readPlanReviewRecords(hub).get(plan.digest);
  assert.equal(planReview?.payload.decision, "APPROVED");
  assert.equal(planReview?.payload.removals_authorized, false);

  await runHubUpdate({ hub, plan: planPath });
  assert.equal(lockCommit(hub), shaB);
  assert.match(adoptedAlpha(hub), /\r\n/, "raw tree bytes advanced");

  const build = await buildHub(hub);
  const built = Object.fromEntries(build.skills.map((entry) => [entry.skillId, entry.versionHash]));
  assert.deepEqual(built, versions, "canonical versions are unchanged");
  const preflight = await preflightPublication(hub, build);
  assert.equal(preflight.payload.status, "READY");
  assert.deepEqual(preflight.payload.skill_versions, versions);
  verifySourcesLock(parseSourcesYaml(readFileSync(join(hub, "sources.yaml"), "utf8")), parseSourcesLockYaml(lockText(hub)));
  assert.equal(readReviewRecords(hub).filter((record) => record.payload.skill_id === "upstream/alpha").length, 1, "only the original VERSION approval exists");
  assertNoMutationArtifacts(hub);
});

test("rejected raw-only plan leaves the lock unchanged and preflight READY", async (t) => {
  const { hub, plan, planPath, shaA, versions } = await rawOnlyFixture(t);
  const before = lockText(hub);

  const review = writeCandidateReview({ candidate: plan, decision: "REJECTED", expectedRevision: 0, hubDir: hub });
  assert.deepEqual(review.records, []);
  assert.equal(readPlanReviewRecords(hub).get(plan.digest)?.payload.decision, "REJECTED");
  assert.equal(lockText(hub), before);
  assertNoMutationArtifacts(hub);

  const preflight = await preflightPublication(hub);
  assert.equal(preflight.payload.status, "READY");
  assert.equal(preflight.payload.skill_versions["upstream/alpha"], versions["upstream/alpha"]);

  await expectCode(() => runHubUpdate({ hub, plan: planPath }), "E_REVIEW");
  assert.equal(lockText(hub), before);
  assert.equal(lockCommit(hub), shaA);
  assert.match(adoptedAlpha(hub), /\n/);
  assert.doesNotMatch(adoptedAlpha(hub), /\r\n/);
  assertNoMutationArtifacts(hub);
});

test("fabricated raw-only hash fails E_PLAN_DIGEST at apply", async (t) => {
  const { hub, plan, planPath, shaA } = await rawOnlyFixture(t);
  const fabricatedVersion = `sha256:${"3".repeat(64)}`;
  const fabricated = resign({
    ...structuredClone(plan.payload),
    changed_skills: plan.payload.changed_skills.map((entry) => ({
      ...entry,
      new_version: fabricatedVersion,
      old_version: fabricatedVersion,
    })),
  });
  writePlan(planPath, fabricated);
  writeCandidateReview({ candidate: fabricated, decision: "APPROVED", expectedRevision: 0, hubDir: hub });
  assert.equal(readPlanReviewRecords(hub).get(fabricated.digest)?.payload.decision, "APPROVED");

  const before = lockText(hub);
  await expectCode(() => runHubUpdate({ hub, plan: planPath }), "E_PLAN_DIGEST");
  assert.equal(lockText(hub), before);
  assert.equal(lockCommit(hub), shaA);
  assert.doesNotMatch(adoptedAlpha(hub), /\r\n/);
  assertNoMutationArtifacts(hub);
});

test("raw-only declarations are material even when tree/snapshot digests match", async (t) => {
  const { repo, shaA } = makeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  commit(repo, () => {
    mkdirSync(join(repo, "docs"), { recursive: true });
    writeFileSync(join(repo, "docs", "notes.md"), "Discovery only.\n");
  }, "discovery only");
  const { base, hub, versions } = await adopt(t, { repo, shaA });
  const planPath = join(base, "discovery.json");
  const discovery = await checkPlan(hub, planPath);
  assert.deepEqual(discovery.payload.changed_skills, []);

  // Pure discovery remains a no-op.
  assert.throws(
    () => writeCandidateReview({ candidate: discovery, decision: "APPROVED", expectedRevision: 0, hubDir: hub }),
    (error) => error instanceof HubError && error.code === "E_PLAN_NOOP",
  );

  // The same discovery transition plus a truthful raw-only declaration is
  // material even though the tree/snapshot digests are unchanged. Review
  // accepts it through the plan-scoped record and creates no VERSION approval.
  const version = versions["upstream/alpha"];
  const declared = resign({
    ...structuredClone(discovery.payload),
    changed_skills: [{ canonical_changed: false, new_version: version, old_version: version, raw_changed: true, skill_ref: "upstream/alpha" }],
  });
  const before = readReviewRecords(hub).length;
  const review = writeCandidateReview({ candidate: declared, decision: "APPROVED", expectedRevision: 0, hubDir: hub });
  assert.deepEqual(review.records, []);
  assert.equal(readReviewRecords(hub).length, before);
  assert.equal(readPlanReviewRecords(hub).get(declared.digest)?.payload.decision, "APPROVED");
});
