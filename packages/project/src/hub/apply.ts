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
import { parseSourcesLockYaml, type SourceLockRecord } from "./sources-lock.js";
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
 * global catalog/alias/import invariants outside the irreversible swap. */
async function validateProspectiveHub(hubDir: string, sourceId: string, stageDir: string, lockText: string): Promise<{ readonly skills: readonly { skillId: string; versionHash: string }[] }> {
  const prospective = mkdtempSync(join(tmpdir(), "ega-hub-prospective-"));
  let registryHome: string | undefined;
  try {
    for (const file of ["hub.yaml", "sources.yaml"]) {
      writeFileDurable(join(prospective, file), readFileSync(join(hubDir, file)));
    }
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
      if (name === sourceId) copyDirTree(stageDir, targetTree);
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

/** After the prospective Hub build, every added/changed skill must exist
 *  with exactly the plan's version and every removed skill must be gone. The
 *  plan digest binds the intention; this binds the produced bytes. This runs
 *  before the journal opens, so a mismatch leaves the live Hub untouched. */
function verifyProspectiveSkillVersions(verified: VerifiedUpdatePlan, skills: readonly { skillId: string; versionHash: string }[]): void {
  const versions = new Map(skills.map((skill) => [skill.skillId, skill.versionHash]));
  for (const entry of verified.payload.added_skills) {
    if (versions.get(entry.skill_ref) !== entry.version_hash) {
      throw new HubError("E_PLAN_DIGEST", `prospective Hub does not contain planned added skill ${entry.skill_ref}@${entry.version_hash}`);
    }
  }
  for (const entry of verified.payload.changed_skills) {
    if (versions.get(entry.skill_ref) !== entry.new_version) {
      throw new HubError("E_PLAN_DIGEST", `prospective Hub does not contain the planned version of ${entry.skill_ref}@${entry.new_version}`);
    }
  }
  for (const entry of verified.payload.removed_skills) {
    if (versions.has(entry.skill_ref)) {
      throw new HubError("E_PLAN_STALE", `plan removes ${entry.skill_ref} but the prospective Hub still contains it`);
    }
  }
}

export async function applyUpdatePlan(input: ApplyInput): Promise<{ record: SourceLockRecord }> {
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
    // Contract B section 5: the plan binds the exact adopted configuration.
    // A plan built for different sources.yaml intent (roots, provenance,
    // ref) is not stale — it is a foreign plan and must be refused.
    if (current.source_config_digest !== verified.sourceConfigDigest) {
      if (sourceConfig === undefined || sourceConfigDigest(sourceConfig) !== verified.sourceConfigDigest) {
        throw new HubError("E_LOCK_MISMATCH", "plan source_config_digest does not match adopted configuration or current source intent");
      }
    }
    const effectiveConfig = sourceConfig ?? {
      type: "git",
      repository: current.repository,
      ref: current.requested_ref,
      namespace: current.namespace,
      selection: current.selection,
      provenanceFiles: current.provenance_files,
    };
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
    const liveTree = adoptedSourcePath(hubDir, verified.sourceId);
    if (!existsSync(liveTree)) {
      throw new HubError("E_LOCK_MISMATCH", `adopted tree missing for ${verified.sourceId}`);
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
    const prospective = await validateProspectiveHub(hubDir, verified.sourceId, stageDir, newLockText);
    verifyProspectiveSkillVersions(verified, prospective.skills);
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
