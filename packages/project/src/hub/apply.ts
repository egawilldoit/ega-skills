// 1.1[D] exact update application (EGA-626). Contract B sections 5-6.
//
// Applies ONE approved UpdatePlan to the adopted Hub state, exactly as
// described: plan digest, config binding, stale check, exact commit, stage
// digest verification, destination cleanliness, full-Hub validation — then
// the crash-safe swap from journal.ts. Never re-resolves the tracked ref.
// The server (and this function) NEVER mutates the caller's project files;
// it mutates only the Hub directory it owns.

import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import type { Dirent } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { stringify as stringifyYaml } from "yaml";
import { HubError } from "./errors.js";
import { acquireOwnerTokenLock } from "./mutation-lock.js";
import {
  clearJournal,
  durableRename,
  readJournal,
  recoverIfNeededLocked,
  removePathDurable,
  requireCleanJournal,
  syncDirectory,
  writeFileAtomic,
  writeFileDurable,
  writeJournal,
} from "./journal.js";
import { readAdoptionJournal } from "./journal.js";
import type { HubJournal } from "./journal.js";
import { digestStagedTree } from "./quarantine.js";
import { parseSourcesLockYaml, type SourceLockRecord, type SourcesLock } from "./sources-lock.js";
import { sourceConfigDigest, type SourceConfig } from "./sources-config.js";
import type { UpdatePlanDocument } from "./planning.js";
import { verifiedUpdatePlan, type VerifiedUpdatePlan } from "./update-plan.js";
import { buildHub } from "./builder.js";
import { parseHubYaml } from "./hub-config.js";
import { adoptedSourcePath } from "./paths.js";

export interface HubLock {
  release(): void;
}

function lockPath(hubDir: string): string {
  return join(hubDir, ".hub.lock");
}

/** Exclusive Hub mutation lock (create-exclusive; held locks fail closed).
 *
 *  Crash-kill escape hatch (deliberate, documented): this lock is a
 *  best-effort mutual-exclusion aid, NOT the recovery authority — the journal
 *  is. A kill -9 between acquire and release leaves `.hub.lock` behind while
 *  the journal records exactly how far the swap went. Recovery: confirm no
 *  live Hub process holds the directory, run recovery (which restores exact
 *  state from backup), then remove the stale `.hub.lock`. Never remove the
 *  lock while another process may be mutating: two live mutators corrupt.
 */
export function acquireHubLock(hubDir: string): HubLock {
  mkdirSync(hubDir, { recursive: true });
  const path = lockPath(hubDir);
  // Compatibility for the pre-token file lock. A regular file can only be
  // removed after its numeric owner is proven dead; a replacement directory
  // makes this exact file removal fail closed.
  try {
    let existing;
    try { existing = lstatSync(path); } catch (error) {
      if ((error as { code?: unknown }).code !== "ENOENT") throw error;
    }
    if (existing?.isFile()) {
      const marker = readFileSync(path, "utf8").trim();
      const pid = /^\d+$/.test(marker) ? Number(marker) : undefined;
      if (pid === undefined) throw new HubError("E_HUB_LOCKED", "hub mutation lock owner cannot be read");
      try {
        const nodeProcess = (globalThis as { process?: { kill(ownerPid: number, signal: number): void } }).process;
        if (nodeProcess === undefined) throw new HubError("E_HUB_LOCKED", "hub mutation lock owner cannot be checked");
        nodeProcess.kill(pid, 0);
        throw new HubError("E_HUB_LOCKED", "hub mutation lock is held by another process");
      } catch (error) {
        if (error instanceof HubError || (error as { code?: unknown }).code !== "ESRCH") throw error;
      }
      readJournal(hubDir);
      readAdoptionJournal(hubDir);
      rmSync(path, { force: false });
    }
  } catch (error) {
    if (error instanceof HubError) throw error;
    throw new HubError("E_HUB_LOCKED", "hub mutation lock owner changed during reclamation");
  }
  return acquireOwnerTokenLock(path, {
    beforeReclaim: () => {
      readJournal(hubDir);
      readAdoptionJournal(hubDir);
    },
    error: (message) => new HubError("E_HUB_LOCKED", message),
  });
}

export interface ApplyInput {
  hubDir: string;
  plan: UpdatePlanDocument;
  /** Existing staged tree for internal callers, or a locked preparation hook. */
  stageDir?: string;
  prepareStage?: (stageDir: string) => void | Promise<void>;
  /** Current sources.yaml intent, supplied by the public orchestration path. */
  sourceConfig?: SourceConfig;
  /** Reviewed-path approval gate. Invoked under the mutation lock after crash
   *  recovery and before any staging or Hub mutation, so a pending recovery is
   *  repaired first and an unapproved plan can never be applied. */
  approvalCheck?: () => void;
}

function busyGuard<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    const code = (e as { code?: unknown })?.code;
    // Windows: an open file blocking rename surfaces here. Never continue
    // half-swapped; the journal records exactly how far the swap went.
    if (e instanceof HubError) throw e;
    if (code === "EBUSY" || code === "EPERM" || code === "EACCES") {
      throw new HubError("E_HUB_LOCKED", `hub busy (file locked by another process): ${String(code)}`);
    }
    throw e;
  }
}

function copyDirTree(src: string, dest: string): void {
  mkdirSync(dest, { recursive: true });
  syncDirectory(dirname(dest));
  syncDirectory(dest);
  const entries: Dirent[] = readdirSync(src, { withFileTypes: true });
  for (const entry of entries) {
    const from = join(src, entry.name);
    const to = join(dest, entry.name);
    if (entry.isSymbolicLink()) {
      throw new HubError("E_EXTRACTION_POLICY", `symlink forbidden in staged tree: ${entry.name}`);
    }
    if (entry.isDirectory()) {
      copyDirTree(from, to);
    } else if (entry.isFile()) {
      writeFileDurable(to, readFileSync(from));
    } else {
      throw new HubError("E_EXTRACTION_POLICY", `non-regular file forbidden in staged tree: ${entry.name}`);
    }
  }
}

/** Build the candidate lock and all adopted trees in isolation. This keeps
 * global catalog/alias/import invariants outside the irreversible swap.
 *
 *  `sourcesText` lets the caller build either the *adopted* view (reconstructed
 *  from the current lock, so a deliberate sources.yaml intent change does not
 *  make the current state unbuildable) or the *prospective* view. */
async function buildHubView(
  hubDir: string,
  sourcesText: string,
  lockText: string,
  stage?: { readonly sourceId: string; readonly stageDir: string },
): Promise<{ readonly skills: readonly { skillId: string; versionHash: string }[] }> {
  const prospective = mkdtempSync(join(tmpdir(), "ega-hub-prospective-"));
  let registryHome: string | undefined;
  try {
    writeFileDurable(join(prospective, "hub.yaml"), readFileSync(join(hubDir, "hub.yaml")));
    writeFileDurable(join(prospective, "sources.yaml"), new TextEncoder().encode(sourcesText));
    writeFileDurable(join(prospective, "sources.lock.yaml"), lockText);
    const hub = parseHubYaml(readFileSync(join(hubDir, "hub.yaml"), "utf8"));
    for (const owned of hub.owned) {
      const source = join(hubDir, ...owned.path.split("/"));
      const target = join(prospective, ...owned.path.split("/"));
      if (!existsSync(source)) {
        throw new HubError("E_LOCK_MISMATCH", `expected Hub path missing: ${owned.path}`);
      }
      if (lstatSync(source).isSymbolicLink()) {
        throw new HubError("E_EXTRACTION_POLICY", `symlink forbidden in Hub owned root: ${owned.path}`);
      }
      copyDirTree(source, target);
    }
    const adoptedExternal = join(hubDir, "external");
    mkdirSync(join(prospective, "external"), { recursive: true });
    for (const name of readdirSync(adoptedExternal)) {
      const sourceTree = adoptedSourcePath(hubDir, name);
      const targetTree = adoptedSourcePath(prospective, name);
      if (stage !== undefined && name === stage.sourceId) copyDirTree(stage.stageDir, targetTree);
      else copyDirTree(sourceTree, targetTree);
    }
    const built = await buildHub(prospective);
    registryHome = built.registryHome;
    return { skills: built.skills };
  } finally {
    if (registryHome !== undefined) rmSync(registryHome, { force: true, recursive: true });
    rmSync(prospective, { force: true, recursive: true });
  }
}

/** Reconstruct the sources.yaml intent recorded by the adopted lock, so the
 *  current catalog is buildable even while a config-change plan is pending. */
function sourcesTextFromLock(lock: SourcesLock): string {
  const sources: Record<string, unknown> = {};
  for (const [name, record] of Object.entries(lock.sources).sort(([left], [right]) => left.localeCompare(right))) {
    // The lock must be internally consistent with its own intent. While a
    // reviewed config change is pending, sources.yaml cannot be the authority,
    // so an edited or fabricated lock record fails closed here.
    const intentDigest = sourceConfigDigest({
      provenanceFiles: [...record.provenance_files],
      namespace: record.namespace,
      ref: record.requested_ref,
      repository: record.repository,
      selection: { roots: [...record.selection.roots] },
      type: "git",
    });
    if (intentDigest !== record.source_config_digest) {
      throw new HubError("E_LOCK_MISMATCH", `adopted lock record ${name} does not match its own source intent`);
    }
    sources[name] = {
      namespace: record.namespace,
      provenance_files: [...record.provenance_files],
      ref: record.requested_ref,
      repository: record.repository,
      selection: { roots: [...record.selection.roots] },
      type: "git",
    };
  }
  return stringifyYaml({ schema_version: 1, sources });
}

interface SkillVersionEntry {
  readonly skillId: string;
  readonly versionHash: string;
}

function namespaceVersions(skills: readonly SkillVersionEntry[], namespace: string): Map<string, string> {
  const versions = new Map<string, string>();
  const prefix = `${namespace}/`;
  for (const skill of skills) {
    if (skill.skillId.startsWith(prefix)) versions.set(skill.skillId, skill.versionHash);
  }
  return versions;
}

function assertSortedPairSet<T extends { readonly skill_ref: string }>(declared: readonly T[], derived: readonly { readonly skillId: string }[], what: string): void {
  if (declared.length !== derived.length) {
    throw new HubError("E_PLAN_DIGEST", `plan ${what} set does not match the measured transition`);
  }
  for (let index = 0; index < declared.length; index += 1) {
    if (declared[index]?.skill_ref !== derived[index]?.skillId) {
      throw new HubError("E_PLAN_DIGEST", `plan ${what} set does not match the measured transition`);
    }
  }
}

/** Bind the plan's declarations to the measured current -> prospective bytes.
 *
 *  Every declared list must equal the derived transition exactly: no extras,
 *  omissions, duplicates or fabricated hashes. In particular an under-declared
 *  removal (a deleted skill without REMOVAL authorization) and an undeclared
 *  restore (a previously removed skill silently re-added) are refused. A
 *  raw-only changed entry is allowed only when both builds contain the same
 *  exact version. Runs before the journal opens, so the live Hub is untouched. */
function verifyPlanTransition(
  verified: VerifiedUpdatePlan,
  namespace: string,
  currentSkills: readonly SkillVersionEntry[],
  prospectiveSkills: readonly SkillVersionEntry[],
): void {
  const prefix = `${namespace}/`;
  for (const entry of [
    ...verified.payload.added_skills,
    ...verified.payload.removed_skills,
    ...verified.payload.changed_skills,
  ]) {
    if (!entry.skill_ref.startsWith(prefix)) {
      throw new HubError("E_PLAN_SCHEMA", `plan skill_ref ${entry.skill_ref} is outside the adopted namespace ${namespace}`);
    }
  }
  const seen = new Set<string>();
  for (const entry of [
    ...verified.payload.added_skills,
    ...verified.payload.removed_skills,
    ...verified.payload.changed_skills,
  ]) {
    if (seen.has(entry.skill_ref)) throw new HubError("E_PLAN_DIGEST", `plan lists ${entry.skill_ref} more than once`);
    seen.add(entry.skill_ref);
  }
  const current = namespaceVersions(currentSkills, namespace);
  const prospective = namespaceVersions(prospectiveSkills, namespace);
  const derivedAdded: { skillId: string; versionHash: string }[] = [];
  const derivedRemoved: { skillId: string; versionHash: string }[] = [];
  const derivedChanged: { skillId: string; oldVersion: string; newVersion: string }[] = [];
  for (const [skillId, versionHash] of prospective) {
    const oldVersion = current.get(skillId);
    if (oldVersion === undefined) derivedAdded.push({ skillId, versionHash });
    else if (oldVersion !== versionHash) derivedChanged.push({ skillId, newVersion: versionHash, oldVersion });
  }
  for (const [skillId, versionHash] of current) {
    if (!prospective.has(skillId)) derivedRemoved.push({ skillId, versionHash });
  }
  const bySkillId = (left: { skillId: string }, right: { skillId: string }): number => (left.skillId < right.skillId ? -1 : left.skillId > right.skillId ? 1 : 0);
  derivedAdded.sort(bySkillId);
  derivedRemoved.sort(bySkillId);
  derivedChanged.sort(bySkillId);

  assertSortedPairSet(verified.payload.added_skills, derivedAdded, "added_skills");
  for (let index = 0; index < derivedAdded.length; index += 1) {
    if (verified.payload.added_skills[index]?.version_hash !== derivedAdded[index]?.versionHash) {
      throw new HubError("E_PLAN_DIGEST", `plan added_skills hash for ${derivedAdded[index]?.skillId ?? ""} does not match the measured bytes`);
    }
  }
  assertSortedPairSet(verified.payload.removed_skills, derivedRemoved, "removed_skills");
  for (let index = 0; index < derivedRemoved.length; index += 1) {
    if (verified.payload.removed_skills[index]?.version_hash !== derivedRemoved[index]?.versionHash) {
      throw new HubError("E_PLAN_DIGEST", `plan removed_skills must carry the exact current hash of ${derivedRemoved[index]?.skillId ?? ""}`);
    }
  }
  const canonicalChanged = verified.payload.changed_skills.filter((entry) => entry.old_version !== entry.new_version);
  assertSortedPairSet(canonicalChanged, derivedChanged, "changed_skills");
  for (let index = 0; index < derivedChanged.length; index += 1) {
    const declared = canonicalChanged[index];
    const measured = derivedChanged[index];
    if (declared?.old_version !== measured?.oldVersion || declared?.new_version !== measured?.newVersion) {
      throw new HubError("E_PLAN_DIGEST", `plan changed_skills old/new versions for ${measured?.skillId ?? ""} do not match the measured bytes`);
    }
  }
  for (const entry of verified.payload.changed_skills) {
    if (entry.old_version !== entry.new_version) continue;
    // A raw-only declaration is a report, not a byte approval. It is truthful
    // only when both builds contain that exact unchanged version.
    if (current.get(entry.skill_ref) !== entry.old_version || prospective.get(entry.skill_ref) !== entry.new_version) {
      throw new HubError("E_PLAN_DIGEST", `plan raw-only change for ${entry.skill_ref} is not an unchanged skill in both states`);
    }
  }
}

export async function applyUpdatePlan(input: ApplyInput): Promise<{ record: SourceLockRecord }> {
  // Low-level, reviewed primitive. Production callers (CLI `hub update`) pass
  // `approvalCheck`; a caller without it is trusted library code, and E2
  // preflight still gates any publication of the resulting Hub.
  const { hubDir, plan, stageDir: suppliedStageDir, prepareStage, sourceConfig } = input;
  if (suppliedStageDir === undefined && prepareStage === undefined) {
    throw new HubError("E_PLAN_SCHEMA", "apply requires a staged tree or locked stage preparation");
  }
  // The caller-supplied plan is untrusted. Parse and verify its complete
  // immutable schema before acquiring the mutation lock or entering recovery.
  const verified = verifiedUpdatePlan(plan);
  const lock = acquireHubLock(hubDir);
  let ownedStageDir: string | undefined;
  try {
    // Recovery mutates Hub state, so it must happen under the same exclusive
    // lock as the update itself. Contract B still requires stage -> PREPARED.
    recoverIfNeededLocked(hubDir);
    requireCleanJournal(hubDir);
    // The reviewed production path supplies its approval gate here: after a
    // pending recovery has been repaired, before any staging or mutation.
    input.approvalCheck?.();
    const lockFile = join(hubDir, "sources.lock.yaml");
    let lockText: string;
    try {
      lockText = readFileSync(lockFile, "utf8");
    } catch {
      throw new HubError("E_LOCK_MISMATCH", "hub lock file missing");
    }
    const adopted = parseSourcesLockYaml(lockText);
    const current = adopted.sources[verified.sourceId];
    if (!current) {
      throw new HubError("E_LOCK_MISMATCH", `plan source ${verified.sourceId} is not adopted`);
    }
    if (
      current.resolved_commit !== verified.expectedCommit ||
      current.selected_skill_tree_digest !== verified.expectedTreeDigest
    ) {
      throw new HubError("E_PLAN_STALE", "plan expected_old no longer matches adopted state");
    }
    // Contract B section 5: the plan binds the exact configuration apply uses.
    // The CLI always supplies the current sources.yaml intent; a plan built for
    // different intent is foreign and must be refused. Without a supplied
    // intent the adopted lock reconstruction must match instead.
    if (sourceConfig !== undefined) {
      if (sourceConfigDigest(sourceConfig) !== verified.sourceConfigDigest) {
        throw new HubError("E_LOCK_MISMATCH", "plan source_config_digest does not match the supplied source configuration");
      }
    } else if (current.source_config_digest !== verified.sourceConfigDigest) {
      throw new HubError("E_LOCK_MISMATCH", "plan source_config_digest does not match adopted configuration");
    }
    const effectiveConfig = sourceConfig ?? {
      type: "git",
      repository: current.repository,
      ref: current.requested_ref,
      namespace: current.namespace,
      selection: current.selection,
      provenanceFiles: current.provenance_files,
    };
    if (effectiveConfig.namespace !== current.namespace) {
      throw new HubError("E_LOCK_MISMATCH", "update plan cannot change an adopted source namespace");
    }
    // A pure discovery/commit-only plan changes nothing material. It is not a
    // reviewable transition and must fail closed rather than churn a release.
    const declaredChanges = verified.payload.added_skills.length
      + verified.payload.changed_skills.length
      + verified.payload.removed_skills.length
      + verified.payload.provenance_changes.length;
    if (
      declaredChanges === 0 &&
      verified.newTreeDigest === current.selected_skill_tree_digest &&
      verified.newSnapshotDigest === current.vendored_snapshot_digest
    ) {
      throw new HubError("E_PLAN_NOOP", "plan targets the adopted state with no material change");
    }
    // The live adopted tree must still match the plan's expected identity
    // before we measure anything, so a modified tree fails E_PLAN_STALE rather
    // than surfacing as an unrelated build error.
    const liveTree = adoptedSourcePath(hubDir, verified.sourceId);
    if (!existsSync(liveTree)) {
      throw new HubError("E_LOCK_MISMATCH", `adopted tree missing for ${verified.sourceId}`);
    }
    const liveIdentityBefore = digestStagedTree(liveTree, current.selection.roots);
    if (
      liveIdentityBefore.treeDigest !== verified.expectedTreeDigest ||
      liveIdentityBefore.snapshotDigest !== current.vendored_snapshot_digest
    ) {
      throw new HubError("E_PLAN_STALE", "adopted tree no longer matches the plan's expected state");
    }
    // Current measured identity, reconstructed from the adopted lock so a
    // pending sources.yaml intent change does not make it unbuildable. The
    // prospective build below is compared against it as an exact transition.
    const currentBuild = await buildHubView(hubDir, sourcesTextFromLock(adopted), lockText);
    let stageDir = suppliedStageDir;
    if (stageDir === undefined && prepareStage !== undefined) {
      ownedStageDir = mkdtempSync(join(tmpdir(), "ega-hub-apply-stage-"));
      await prepareStage(ownedStageDir);
      stageDir = ownedStageDir;
    }
    if (stageDir === undefined) throw new HubError("E_PLAN_SCHEMA", "apply stage was not prepared");
    // The staged tree must be exactly what the plan describes.
    const staged = digestStagedTree(stageDir, effectiveConfig.selection.roots);
    if (staged.treeDigest !== verified.newTreeDigest || staged.snapshotDigest !== verified.newSnapshotDigest) {
      throw new HubError("E_PLAN_DIGEST", "staged tree does not match the approved plan");
    }
    // Destination cleanliness + full-Hub validation before committing.
    const staging = join(hubDir, ".staging");
    const backup = join(hubDir, ".backup");
    // A process can die after constructing the stage but before PREPARED is
    // durable. With no journal, the orphan is safe to discard while holding
    // the lock; this preserves Contract B's stage-before-PREPARED ordering.
    if (!readJournal(hubDir) && existsSync(staging) && !existsSync(backup)) {
      removePathDurable(staging);
    }
    if (existsSync(staging) || existsSync(backup) || readJournal(hubDir)) {
      throw new HubError("E_LOCK_MISMATCH", "hub destination not clean (staging/backup/journal remnants)");
    }
    const record: SourceLockRecord = {
      source_config_digest: verified.sourceConfigDigest,
      repository: effectiveConfig.repository,
      requested_ref: effectiveConfig.ref,
      namespace: effectiveConfig.namespace,
      selection: { roots: [...effectiveConfig.selection.roots] },
      provenance_files: [...effectiveConfig.provenanceFiles],
      extraction_contract: 1,
      resolved_commit: verified.targetCommit,
      selected_skill_tree_digest: staged.treeDigest,
      vendored_snapshot_digest: staged.snapshotDigest,
    };
    const stagedSources: Record<string, SourceLockRecord> = {};
    for (const name of Object.keys(adopted.sources)) {
      stagedSources[name] = name === verified.sourceId ? record : (adopted.sources[name] as SourceLockRecord);
    }
    const newLockText = stringifyYaml({ schema_version: 1, sources: stagedSources });
    // Validate the complete candidate Hub before opening the journal. The
    // real adopted tree and lock remain untouched if any global invariant
    // fails, including duplicate IDs or malformed imported skills.
    const prospective = await buildHubView(hubDir, readFileSync(join(hubDir, "sources.yaml"), "utf8"), newLockText, { sourceId: verified.sourceId, stageDir });
    verifyPlanTransition(verified, current.namespace, currentBuild.skills, prospective.skills);
    // Contract B §5/§7 freshness: the early check bound the plan to the lock
    // record; here, under the mutation lock and immediately before any
    // mutation, recompute the live adopted identities and re-check the
    // destination. A tree or lock edited after planning must never be
    // silently overwritten, and uncommitted lock edits refuse the apply.
    if (readFileSync(lockFile, "utf8") !== lockText) {
      throw new HubError("E_PLAN_STALE", "adopted lock changed after planning");
    }
    if (existsSync(staging) || existsSync(backup) || readJournal(hubDir)) {
      throw new HubError("E_LOCK_MISMATCH", "hub destination became dirty before install");
    }
    const liveIdentity = digestStagedTree(liveTree, current.selection.roots);
    if (
      liveIdentity.treeDigest !== verified.expectedTreeDigest ||
      liveIdentity.snapshotDigest !== current.vendored_snapshot_digest
    ) {
      throw new HubError("E_PLAN_STALE", "adopted tree no longer matches the plan's expected state");
    }
    // Build + validate the staged tree, then open the journal.
    busyGuard(() => copyDirTree(stageDir, join(staging, verified.sourceId)));
    const journal: HubJournal = {
      backup: ".backup",
      expected_old_commit: verified.expectedCommit,
      journal_version: 1,
      source_id: verified.sourceId,
      staging: ".staging",
      state: "PREPARED",
      target_commit: verified.targetCommit,
    };
    writeJournal(hubDir, journal);
    // Preserve the old tree + lock, install the staged tree.
    busyGuard(() => {
      mkdirSync(backup, { recursive: true });
      syncDirectory(dirname(backup));
      syncDirectory(backup);
      durableRename(liveTree, join(backup, verified.sourceId));
      writeFileDurable(join(backup, "sources.lock.yaml"), lockText);
      durableRename(join(staging, verified.sourceId), liveTree);
    });
    writeJournal(hubDir, { ...journal, state: "TREE_SWAPPED" });
    // Atomically install the new lock.
    busyGuard(() => writeFileAtomic(lockFile, newLockText));
    writeJournal(hubDir, { ...journal, state: "LOCK_SWAPPED" });
    // Verify the complete adopted state, then commit.
    const reread = parseSourcesLockYaml(readFileSync(lockFile, "utf8"));
    const landed = reread.sources[verified.sourceId];
    if (!landed || landed.resolved_commit !== verified.targetCommit) {
      throw new HubError("E_LOCK_MISMATCH", "adopted lock verification failed after install");
    }
    const reverified = digestStagedTree(liveTree, landed.selection.roots);
    if (reverified.treeDigest !== verified.newTreeDigest || reverified.snapshotDigest !== verified.newSnapshotDigest) {
      throw new HubError("E_LOCK_MISMATCH", "adopted tree verification failed after install");
    }
    writeJournal(hubDir, {
      expected_old_commit: journal.expected_old_commit,
      journal_version: journal.journal_version,
      source_id: journal.source_id,
      state: "COMMITTED",
      target_commit: journal.target_commit,
    });
    busyGuard(() => {
      removePathDurable(backup);
      removePathDurable(staging);
    });
    clearJournal(hubDir);
    return { record };
  } finally {
    if (ownedStageDir !== undefined) rmSync(ownedStageDir, { force: true, recursive: true });
    lock.release();
  }
}
