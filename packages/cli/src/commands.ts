// EGA-570 thin CLI commands over the registry APIs.
//
// import: ega-skills import <path> --namespace <namespace> (REQUIRED surface).
// list/inspect: local read-only conveniences reusing registry reads; they
// define no new V1 behavior and never mutate state. Hub build/check/update
// expose the frozen Hub adoption surface. init (EGA-583) writes the frozen
// SPEC-005 §5.1.5 rule 3 project config and touches no registry state.

import { existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync, type Stats } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";

import {
  RegistryError,
  createImportPlan,
  emptyRegistryTarget,
  importSkills,
  listSkillAliases,
  listSkillVersions,
  listVersionSources,
  openRegistry,
  registryTargetFromDatabase,
  resolveRegistryHome,
  resolveRegistryPaths,
  type ImportSummary,
  type ImportPlanDocument,
  type RegistryHandle,
} from "@ega-skills/registry";
import { resolveSkills, type ResolutionResult } from "@ega-skills/router";
import {
  discoverConfig,
  parseProjectConfig,
  refreshLock,
  serializeLockfile,
  validateLockfile,
  applyUpdatePlan,
  applyRemoteLockPlan,
  createRemoteLockPlan,
  buildHub,
  discoverSkillDirs,
  digestStagedTree,
  buildHubRelease,
  createReleaseCandidate,
  createReleaseDiff,
  exportLegacyReleaseCandidate,
  exportReleaseCandidate,
  checkForUpdates,
  extractSelectedRootsFromGit,
  fetchExactCommit,
  fetchRefTip,
  parseSourcesLockYaml,
  parseSourcesYaml,
  adoptedSourcePath,
  verifySourcesLock,
  requireReadableJournal,
  parseHubYaml,
  verifyHubCoverage,
  HubError,
  createProjectContext,
  digestProjectLock,
  hashNormalizedConfig,
  verifyHubRelease,
  writeReleaseCandidate,
  acquireSource,
  applyAdoptionPlan,
  createAdoptionPlan,
  createOwnedDerivativeCandidate,
  deriveCandidate,
  readHubIntakeState,
  resolveCandidateDocument,
  releaseAcquiredSource,
  stageAdoptionPlan,
  preflightPublication,
  projectInvocationRelease,
  parseInvocationPolicy,
  buildInvocationHubRelease,
  createInvocationReleaseDiff,
  createInvocationCandidate,
  writeInvocationCandidate,
  exportInvocationCandidate,
  verifyInvocationCandidate,
  loadLocalInvocationCandidate,
  validateCollections,
  createQualityReport,
  writeCandidateReview,
  verifyDerivationPatch,
  verifyAdoptionPlan,
  verifyUpdatePlan,
  requireCandidateApproval,
  writeOwnedDerivativeCandidate,
  type AdoptionPlanDocument,
  type IntakeCandidateDocument,
  type ProjectContextDocument,
  type HubRelease,
  type ReleaseCandidateDocument,
  type ReleaseDiffDocument,
  type InvocationCandidate,
  type InvocationReleaseDiff,
  type ProjectLockV1,
  type RefreshLockDiff,
  type RemoteLockPlan,
  type ReviewDecision,
} from "@ega-skills/project";
import { parse as parseYaml } from "yaml";
import { validatePortableSkillName } from "@ega-skills/schema";

export type { ImportSummary };

export interface HubCommandOptions {
  readonly hub?: string;
}

export interface HubCheckCommandOptions extends HubCommandOptions {
  readonly sourceId: string;
  readonly output?: string;
}

export interface HubUpdateCommandOptions extends HubCommandOptions {
  readonly plan: string;
}

function hubFile(hubDir: string, name: string): string {
  return join(hubDir, name);
}

function readHubContracts(hub: string) {
  const hubDir = resolve(hub);
  const config = parseSourcesYaml(readFileSync(hubFile(hubDir, "sources.yaml"), "utf8"));
  const lock = parseSourcesLockYaml(readFileSync(hubFile(hubDir, "sources.lock.yaml"), "utf8"));
  return { config, hubDir, lock };
}

async function readAdoptedVersions(hubDir: string, sourceId: string, namespace: string, roots: readonly string[]): Promise<{
  versions: Record<string, string>;
  skillTreeDigests: Record<string, string>;
}> {
  const registryHome = mkdtempSync(join(tmpdir(), "ega-cli-adopted-check-"));
  const registry = openRegistry({ env: { EGA_SKILLS_HOME: registryHome }, userHome: tmpdir() });
  try {
    const versions: Record<string, string> = {};
    const skillTreeDigests: Record<string, string> = {};
    const adoptedPath = adoptedSourcePath(hubDir, sourceId);
    const selected = discoverSkillDirs(adoptedPath, roots);
    for (const rel of selected) {
      const summary = await importSkills(registry, { namespace, path: join(adoptedPath, rel) });
      if (summary.failed > 0) throw new Error(`adopted source validation failed: ${summary.failures[0]?.error ?? "unknown"}`);
    }
    const rows = registry.db.prepare("SELECT skill_id, current_version_hash FROM skills WHERE namespace = ? ORDER BY skill_id").all(namespace) as { skill_id: string; current_version_hash: string }[];
    for (const row of rows) versions[row.skill_id] = row.current_version_hash;
    for (const rel of selected) {
      const skillId = `${namespace}/${rel.split("/").pop() as string}`;
      skillTreeDigests[skillId] = digestStagedTree(adoptedPath, [rel]).treeDigest;
    }
    return { skillTreeDigests, versions };
  } finally {
    registry.close();
    rmSync(registryHome, { force: true, recursive: true });
  }
}

function readAdoptedSkillTreeDigests(hubDir: string, sourceId: string, namespace: string, roots: readonly string[]): Record<string, string> {
  const adoptedPath = adoptedSourcePath(hubDir, sourceId);
  const skillTreeDigests: Record<string, string> = {};
  for (const rel of discoverSkillDirs(adoptedPath, roots)) {
    const skillId = `${namespace}/${rel.split("/").pop() as string}`;
    skillTreeDigests[skillId] = digestStagedTree(adoptedPath, [rel]).treeDigest;
  }
  return skillTreeDigests;
}

/** Run the complete Contract C build through the public CLI API. */
export async function runHubBuild(options: HubCommandOptions = {}) {
  return buildHubRelease(resolve(options.hub ?? "."));
}

/** Validate the currently adopted Hub without fetching or mutating it. */
export async function runHubValidate(options: HubCommandOptions = {}) {
  const hubDir = resolve(options.hub ?? ".");
  const build = await buildHub(hubDir);
  return {
    hub: hubDir,
    valid: true,
    skills: build.skills.length,
    sources: build.adoptedSources.length,
  };
}

/** Read-only Contract B check. The existing Hub build supplies the adopted
 * SkillVersion map without allowing ambient developer registry history in. */
export async function runHubCheck(options: HubCheckCommandOptions) {
  const { config, hubDir, lock } = readHubContracts(options.hub ?? ".");
  const source = config.sources[options.sourceId];
  const adopted = lock.sources[options.sourceId];
  if (!source || !adopted) throw new Error(`Unknown adopted Hub source: ${options.sourceId}`);
  // Proposed selection/ref changes do not redefine the adopted snapshot.
  // Reconstruct only this source's old intent and verify its lock identity;
  // unrelated config mismatches and source/namespace substitutions fail closed.
  if (source.repository !== adopted.repository || source.namespace !== adopted.namespace) {
    throw new HubError("E_LOCK_MISMATCH", "hub check cannot substitute an adopted source repository or namespace");
  }
  const adoptedConfig = {
    ...config,
    sources: {
      ...config.sources,
      [options.sourceId]: {
        type: "git",
        repository: adopted.repository,
        ref: adopted.requested_ref,
        namespace: adopted.namespace,
        selection: adopted.selection,
        provenanceFiles: adopted.provenance_files,
      },
    },
  };
  verifySourcesLock(adoptedConfig, lock);
  requireReadableJournal(hubDir);
  verifyHubCoverage(parseHubYaml(readFileSync(hubFile(hubDir, "hub.yaml"), "utf8")), adoptedConfig);
  for (const [sourceId, record] of Object.entries(lock.sources)) {
    const fresh = digestStagedTree(adoptedSourcePath(hubDir, sourceId), record.selection.roots);
    if (fresh.treeDigest !== record.selected_skill_tree_digest || fresh.snapshotDigest !== record.vendored_snapshot_digest) {
      throw new HubError("E_TREE_DIGEST", `adopted tree for ${sourceId} no longer matches its lock digests`);
    }
  }
  const prefix = `${adopted.namespace}/`;
  const versions: Record<string, string> = {};
  const skillTreeDigests = readAdoptedSkillTreeDigests(hubDir, options.sourceId, adopted.namespace, adopted.selection.roots);
  try {
    verifySourcesLock(config, lock);
    const build = await buildHub(hubDir);
    for (const skill of build.skills) {
      if (skill.skillId.startsWith(prefix)) versions[skill.skillId] = skill.versionHash;
    }
  } catch (error) {
    // A deliberate sources.yaml selection change is a proposal input. The
    // adopted lock remains the old authority until its plan is applied.
    if (!(error instanceof Error) || !error.message.includes("source_config_digest mismatch")) throw error;
    const adoptedView = await readAdoptedVersions(hubDir, options.sourceId, adopted.namespace, adopted.selection.roots);
    Object.assign(versions, adoptedView.versions);
    Object.assign(skillTreeDigests, adoptedView.skillTreeDigests);
  }
  const workDir = mkdtempSync(join(tmpdir(), "ega-cli-hub-check-"));
  try {
    const result = await checkForUpdates({
      adopted: {
      commit: adopted.resolved_commit,
      sourceConfigDigest: adopted.source_config_digest,
      snapshotDigest: adopted.vendored_snapshot_digest,
        treeDigest: adopted.selected_skill_tree_digest,
        versions,
        skillTreeDigests,
      },
      config: source,
      sourceId: options.sourceId,
      workDir,
    });
    if (options.output && result.status === "UPDATE_AVAILABLE") {
      writeFileSync(resolve(options.output), `${JSON.stringify(result.plan, null, 2)}\n`);
    } else if (options.output && result.status === "NO_CHANGE") {
      // A successful no-change check must not leave an older actionable plan
      // claiming to describe the current source state.
      rmSync(resolve(options.output), { force: true });
    }
    return result;
  } finally {
    rmSync(workDir, { force: true, recursive: true });
  }
}

/** Exact-commit Contract B apply. The target is fetched from the approved
 * plan and never re-resolved from the moving source ref. */
export async function runHubUpdate(options: HubUpdateCommandOptions) {
  const { config, hubDir, lock } = readHubContracts(options.hub ?? ".");
  const plan = verifyUpdatePlan(JSON.parse(readFileSync(resolve(options.plan), "utf8")));
  const source = config.sources[plan.payload?.source_id];
  const adopted = lock.sources[plan.payload?.source_id];
  if (!source || !adopted) throw new Error(`Unknown adopted Hub source in plan: ${plan.payload?.source_id ?? ""}`);
  // Contract B apply is a reviewed operation: the exact plan digest, every
  // added/changed version and every authorized removal must already be in the
  // append-only review store. There is deliberately no bypass flag.
  requireCandidateApproval(hubDir, plan);
  return await applyUpdatePlan({
    hubDir,
    plan,
    sourceConfig: source,
    prepareStage: (stage) => {
      const fetched = mkdtempSync(join(tmpdir(), "ega-cli-hub-fetch-"));
      try {
        // Apply transports only the immutable approved object. A moving ref
        // is check-time input, never an apply-time fallback authority.
        fetchExactCommit(source.repository, plan.payload.target_commit, fetched);
        extractSelectedRootsFromGit(fetched, plan.payload.target_commit, source.selection.roots, source.provenanceFiles, stage);
      } finally {
        rmSync(fetched, { force: true, recursive: true });
      }
    },
  });
}

export interface RemoteLockApplyCommandOptions {
  readonly plan: string;
  readonly project?: string;
}

export interface RemoteLockPlanCommandOptions {
  readonly project?: string;
  /** Exact HubRelease digest, or a local HubRelease artifact path. */
  readonly release: string;
  /** Local artifact to use when release is supplied as a digest. */
  readonly releaseFile?: string;
  readonly output?: string;
}

/** Create a reviewed remote-lock plan against one exact HubRelease. */
export function runRemoteLockPlan(options: RemoteLockPlanCommandOptions): RemoteLockPlan {
  const projectDir = resolve(options.project ?? ".");
  const discovery = discoverConfig(projectDir);
  if (discovery.configPath === null || discovery.lockPath === null) {
    throw new Error("remote-lock plan requires .egaskills.yaml and .egaskills.lock");
  }
  const config = parseProjectConfig(readFileSync(discovery.configPath, "utf8"));
  const configDigest = hashNormalizedConfig(config);
  const current = validateLockfile(parseYaml(readFileSync(discovery.lockPath, "utf8")), configDigest);
  const releasePath = options.release.startsWith("sha256:") ? options.releaseFile : options.release;
  if (!releasePath) throw new Error("remote-lock plan requires --release-file when --release is a digest");
  const release = JSON.parse(readFileSync(resolve(releasePath), "utf8")) as HubRelease;
  verifyHubRelease(release);
  if (options.release.startsWith("sha256:") && release.digest !== options.release) {
    throw new Error(`HubRelease digest does not match requested release ${options.release}`);
  }
  const candidate: ProjectLockV1 = {
    lockfile_version: current.lockfile_version,
    token_estimator: current.token_estimator,
    generated_from: current.generated_from,
    skills: Object.fromEntries(Object.entries(current.skills)
      .filter(([skillId]) => release.payload.skill_versions[skillId] !== undefined)
      .map(([skillId, entry]) => [skillId, { ...entry, version_hash: release.payload.skill_versions[skillId]! }])),
  };
  const plan = createRemoteLockPlan({
    projectConfigDigest: configDigest,
    existingLockDigest: digestProjectLock(current),
    targetReleaseDigest: release.digest,
    current,
    candidate,
  });
  if (options.output) writeFileSync(resolve(options.output), `${JSON.stringify(plan, null, 2)}\n`);
  return plan;
}

/** Apply a reviewed, exact-release-bound remote lock plan to the discovered project. */
export function runRemoteLockApply(options: RemoteLockApplyCommandOptions) {
  const projectDir = resolve(options.project ?? ".");
  const discovery = discoverConfig(projectDir);
  if (discovery.configPath === null || discovery.lockPath === null) {
    throw new Error("remote-lock apply requires .egaskills.yaml and .egaskills.lock");
  }
  const config = parseProjectConfig(readFileSync(discovery.configPath, "utf8"));
  const configDigest = hashNormalizedConfig(config);
  const currentLock = validateLockfile(parseYaml(readFileSync(discovery.lockPath, "utf8")), configDigest);
  const plan = JSON.parse(readFileSync(resolve(options.plan), "utf8")) as RemoteLockPlan;
  applyRemoteLockPlan(plan, discovery.lockPath, {
    currentLock,
    projectConfigDigest: configDigest,
  });
  return { applied: true, path: discovery.lockPath, target_release_digest: plan.payload.target_release_digest };
}

export interface ContextPublishCommandOptions {
  readonly project?: string;
  readonly workspace: string;
  readonly projectId: string;
  readonly release: string;
  readonly output?: string;
  readonly fingerprint?: string;
}

/** Build a local immutable ProjectContext handoff from validated project files.
 * Publication/authentication remains a control-plane operation; this command
 * never writes the project or release and requires an explicit release artifact.
 */
export function runContextPublish(options: ContextPublishCommandOptions): ProjectContextDocument {
  const projectDir = resolve(options.project ?? ".");
  const discovery = discoverConfig(projectDir);
  if (discovery.configPath === null || discovery.lockPath === null) {
    throw new Error("context publish requires .egaskills.yaml and .egaskills.lock");
  }
  const config = parseProjectConfig(readFileSync(discovery.configPath, "utf8"));
  const configDigest = hashNormalizedConfig(config);
  const lock = validateLockfile(parseYaml(readFileSync(discovery.lockPath, "utf8")), configDigest);
  const release = JSON.parse(readFileSync(resolve(options.release), "utf8")) as HubRelease;
  verifyHubRelease(release);
  for (const [skillId, entry] of Object.entries(lock.skills)) {
    if (release.payload.skill_versions[skillId] !== entry.version_hash) {
      throw new Error(`locked skill ${skillId} is not present at the same version in the declared HubRelease`);
    }
  }
  const context = createProjectContext({
    workspace_id: options.workspace,
    project_id: options.projectId,
    config_digest: configDigest,
    lock_digest: digestProjectLock(lock),
    release_digest: release.digest,
    fingerprint_digest: options.fingerprint ?? null,
    context_contract: "E1",
  });
  if (options.output) writeFileSync(resolve(options.output), `${JSON.stringify(context, null, 2)}\n`);
  return context;
}

export interface ResolveCommandOptions {
  readonly project: string;
  readonly task: string;
  readonly explicit?: readonly string[];
  readonly maxSkills?: number;
  readonly maxTokens?: number;
  readonly env: Record<string, string | undefined>;
}

/** Thin resolve command over the router pipeline (EGA-579). */
export async function runResolve(options: ResolveCommandOptions): Promise<ResolutionResult> {
  return resolveSkills({
    task: options.task,
    projectPath: options.project,
    ...(options.explicit !== undefined ? { explicitSkills: options.explicit } : {}),
    ...((options.maxSkills !== undefined || options.maxTokens !== undefined
      ? {
          budget: {
            ...(options.maxSkills !== undefined ? { maxSkills: options.maxSkills } : {}),
            ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
          },
        }
      : {})),
    env: options.env,
    loadInvocation: () => {
      const verified = loadLocalInvocationCandidate(resolveRegistryHome(options.env), options.env["EGA_SKILLS_TRUSTED_RELEASE"]);
      return verified === undefined ? undefined : { release: verified.release, policy: verified.policy };
    },
  });
}

export interface ListEntry {
  readonly skillId: string;
  readonly currentVersionHash: string;
}

export interface InspectFile {
  readonly path: string;
  readonly role: string;
  readonly blobHash: string;
  readonly byteSize: number;
  readonly contentKind: string;
  readonly tokenCounts: readonly { estimatorId: string; tokenCount: number }[];
}

export interface InspectSource {
  readonly sourceType: string;
  readonly localPath: string | null;
  readonly repository: string | null;
  readonly commitSha: string | null;
  readonly repositoryPath: string | null;
}

export interface InspectVersion {
  readonly versionHash: string;
  readonly l1Status: string;
  readonly l2SizeClass: string;
  readonly trustLevel: string;
  readonly files: readonly InspectFile[];
  readonly sources: readonly InspectSource[];
}

export interface InspectResult {
  readonly skillId: string;
  readonly namespace: string;
  readonly name: string;
  readonly currentVersionHash: string;
  readonly aliases: readonly string[];
  readonly versions: readonly InspectVersion[];
}

// Minimal structural read surface: the CLI needs three SELECTs beyond the
// registry's typed readers and must not gain new dependencies for them.
interface ReadStatement {
  all<T>(...params: unknown[]): T[];
  get<T>(...params: unknown[]): T;
}

interface ReadableDb {
  prepare(sql: string): ReadStatement;
}

function queryAll<T>(registry: RegistryHandle, sql: string, ...params: unknown[]): T[] {
  const db = registry.db as unknown as ReadableDb;
  return db.prepare(sql).all<T>(...params);
}

function queryOne<T>(registry: RegistryHandle, sql: string, ...params: unknown[]): T | undefined {
  const db = registry.db as unknown as ReadableDb;
  return db.prepare(sql).get<T | undefined>(...params);
}

function openCliRegistry(env: Record<string, string | undefined>): RegistryHandle {
  return openRegistry({ env });
}

function openCliReadRegistry(env: Record<string, string | undefined>): RegistryHandle | undefined {
  loadLocalInvocationCandidate(resolveRegistryHome(env), env["EGA_SKILLS_TRUSTED_RELEASE"]);
  return existsSync(resolveRegistryPaths(env).database) ? openRegistry({ env, readonly: true }) : undefined;
}

/** REQUIRED surface: import a skill root or collection, return the summary. */
export async function runImport(
  path: string,
  namespace: string,
  env: Record<string, string | undefined>,
): Promise<ImportSummary> {
  const registry = openCliRegistry(env);
  try {
    return await importSkills(registry, { path, namespace });
  } finally {
    registry.close();
  }
}

export interface ImportPlanCommandOptions {
  readonly sourcePath: string;
  readonly namespace: string;
  readonly output: string;
  readonly env: Record<string, string | undefined>;
}

/** Build a zero-mutation Contract G import plan against an existing target. */
export async function runImportPlan(options: ImportPlanCommandOptions): Promise<ImportPlanDocument> {
  const sourcePath = resolve(options.sourcePath);
  const outputPath = resolve(options.output);
  const outputRelativeToSource = relative(sourcePath, outputPath);
  if (outputRelativeToSource === "" || (!isAbsolute(outputRelativeToSource) && !outputRelativeToSource.startsWith(`..${sep}`) && outputRelativeToSource !== "..")) {
    const error = new Error("Import plan output must be outside the intake source tree.");
    Object.assign(error, { code: "E_INTAKE_OUTPUT" });
    throw error;
  }
  const paths = resolveRegistryPaths(options.env);
  let registry: RegistryHandle | undefined;
  try {
    const target = existsSync(paths.database)
      ? (() => {
          registry = openRegistry({ env: options.env, readonly: true });
          return registryTargetFromDatabase(registry.db);
        })()
      : emptyRegistryTarget();
    const plan = await createImportPlan({
      sourcePath,
      namespace: options.namespace,
      target,
    });
    writeFileSync(outputPath, `${JSON.stringify(plan, null, 2)}\n`);
    return plan;
  } finally {
    registry?.close();
  }
}

export interface IntakeQualityCommandOptions {
  readonly sourcePath: string;
  readonly namespace: string;
  readonly output: string;
}

/** Build a zero-mutation Contract Q1 quality report. */
export async function runIntakeQuality(options: IntakeQualityCommandOptions) {
  const sourcePath = resolve(options.sourcePath);
  const outputPath = resolve(options.output);
  const outputRelativeToSource = relative(sourcePath, outputPath);
  if (outputRelativeToSource === "" || (!isAbsolute(outputRelativeToSource) && !outputRelativeToSource.startsWith(`..${sep}`) && outputRelativeToSource !== "..")) {
    const error = new Error("Quality report output must be outside the intake source tree.");
    Object.assign(error, { code: "E_INTAKE_OUTPUT" });
    throw error;
  }
  const report = await createQualityReport({ sourcePath, namespace: options.namespace });
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`);
  return report;
}

export interface HubIntakePlanCommandOptions {
  readonly source: string;
  readonly sourceId: string;
  readonly namespace: string;
  readonly commit?: string;
  readonly ref?: string;
  readonly roots: readonly string[];
  readonly provenanceFiles?: readonly string[];
  readonly hub?: string;
  readonly output: string;
}

/** Acquire an exact source snapshot and write a reviewable Contract A1 plan. */
export async function runHubIntakePlan(options: HubIntakePlanCommandOptions): Promise<AdoptionPlanDocument> {
  const hubDir = resolve(options.hub ?? ".");
  const outputPath = resolve(options.output);
  if (existsSync(options.source)) {
    const sourcePath = resolve(options.source);
    const outputRelativeToSource = relative(sourcePath, outputPath);
    if (outputRelativeToSource === "" || (!isAbsolute(outputRelativeToSource) && !outputRelativeToSource.startsWith(`..${sep}`) && outputRelativeToSource !== "..")) {
      const error = new Error("Intake plan output must be outside the local source tree.");
      Object.assign(error, { code: "E_INTAKE_OUTPUT" });
      throw error;
    }
  }
  const acquireOptions = {
    roots: options.roots,
    source: options.source,
    ...(options.commit === undefined ? {} : { commit: options.commit }),
    ...(options.provenanceFiles === undefined ? {} : { provenanceFiles: options.provenanceFiles }),
    ...(options.ref === undefined ? {} : { ref: options.ref }),
  };
  const acquired = acquireSource(acquireOptions);
  try {
    const importPlan = await createImportPlan({
      sourcePath: acquired.snapshotDir,
      namespace: options.namespace,
      target: emptyRegistryTarget(),
    });
    const plan = createAdoptionPlan({
      hub: readHubIntakeState(hubDir),
      importPlan,
      namespace: options.namespace,
      source: acquired,
      sourceId: options.sourceId,
    });
    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, `${JSON.stringify(plan, null, 2)}\n`);
    return plan;
  } finally {
    releaseAcquiredSource(acquired);
  }
}

export interface HubIntakeStageCommandOptions {
  readonly plan: string;
  readonly hub?: string;
}

export interface HubIntakeApplyCommandOptions {
  readonly plan?: string;
  readonly candidate?: string;
  readonly hub?: string;
}

export interface HubIntakeDeriveCommandOptions {
  readonly candidate: string;
  readonly patch: string;
  readonly ownedId: string;
  readonly hub?: string;
}

export interface HubIntakeReviewCommandOptions {
  readonly candidate: string;
  readonly decision: ReviewDecision;
  readonly expectedRevision?: number;
  readonly expectedRevisions?: Readonly<Record<string, number>>;
  readonly actor?: string;
  readonly reason?: string;
  /** Explicit plan-bound authorization for Contract B skill removals. */
  readonly authorizeRemovals?: boolean;
  readonly hub?: string;
}

export interface HubReleasePreflightCommandOptions extends HubCommandOptions {}

export interface HubReleaseProjectCommandOptions extends HubCommandOptions {
  readonly against: string;
  readonly plan: string;
  readonly policy: string;
}

export interface HubReleasePreviewCommandOptions extends HubCommandOptions {
  readonly against: string;
  readonly outputDirectory: string;
  readonly policy?: string;
  readonly trustedPublishedRelease?: string;
}

export interface HubReleaseExportCommandOptions {
  readonly candidate: string;
  readonly outputDirectory: string;
  readonly legacy?: boolean;
}

export interface HubCollectionsValidateCommandOptions extends HubCommandOptions {}

/** Reacquire and persist only the immutable operator stage for an A1 plan. */
export async function runHubIntakeStage(options: HubIntakeStageCommandOptions): Promise<{ readonly path: string; readonly digest: string }> {
  const plan = JSON.parse(readFileSync(resolve(options.plan), "utf8")) as AdoptionPlanDocument;
  return stageAdoptionPlan(plan, resolve(options.hub ?? "."));
}

/** Apply a staged, reviewed A1 plan to the Hub through the A2 transaction. */
export async function runHubIntakeApply(options: HubIntakeApplyCommandOptions) {
  const hubDir = resolve(options.hub ?? ".");
  const reference = options.candidate ?? options.plan;
  if (reference === undefined) throw new Error("Missing required --plan or --candidate.");
  const candidate = resolveCandidateDocument(reference, hubDir);
  return applyAdoptionPlan({ hubDir, plan: candidate });
}

/** Apply one exact compatibility patch to an immutable staged candidate. */
export async function runHubIntakeDerive(options: HubIntakeDeriveCommandOptions) {
  const hubDir = resolve(options.hub ?? ".");
  const candidatePath = existsSync(resolve(options.candidate))
    ? resolve(options.candidate)
    : join(hubDir, ".intake-staging", options.candidate.replace(/^sha256:/, ""), "adoption-plan.json");
  const candidate = verifyAdoptionPlan(JSON.parse(readFileSync(candidatePath, "utf8")));
  const patch = verifyDerivationPatch(JSON.parse(readFileSync(resolve(options.patch), "utf8")));
  const result = await deriveCandidate({ candidate, hubDir, ownedId: options.ownedId, patch });
  const ownedCandidate = createOwnedDerivativeCandidate({ hubDir, proposal: result.proposal });
  const ownedCandidatePath = writeOwnedDerivativeCandidate(hubDir, ownedCandidate);
  return { ...result, candidate: ownedCandidate, candidate_path: ownedCandidatePath };
}

function readStagedAdoptionCandidate(candidate: string, hubDir: string): IntakeCandidateDocument {
  return resolveCandidateDocument(candidate, hubDir);
}

/** Append a decision bound to the exact staged candidate versions. */
export function runHubIntakeReview(options: HubIntakeReviewCommandOptions) {
  const hubDir = resolve(options.hub ?? ".");
  const candidate = readStagedAdoptionCandidate(options.candidate, hubDir);
  return writeCandidateReview({
    candidate,
    decision: options.decision,
    ...(options.expectedRevision === undefined ? {} : { expectedRevision: options.expectedRevision }),
    ...(options.expectedRevisions === undefined ? {} : { expectedRevisions: options.expectedRevisions }),
    hubDir,
    ...(options.actor === undefined ? {} : { actor: options.actor }),
    ...(options.reason === undefined ? {} : { reason: options.reason }),
    ...(options.authorizeRemovals === true ? { authorizeRemovals: true } : {}),
  });
}

/** Read-only publication gate over the fresh exact Hub catalog. */
export function runHubReleasePreflight(options: HubReleasePreflightCommandOptions) {
  return preflightPublication(resolve(options.hub ?? "."));
}

function readReleaseReference(reference: string): HubRelease {
  const path = resolve(reference);
  const artifactPath = existsSync(path) && lstatSync(path).isDirectory() ? join(path, "hub-release.json") : path.endsWith("candidate.json") ? join(dirname(path), "hub-release.json") : path;
  const release = JSON.parse(readFileSync(artifactPath, "utf8")) as HubRelease;
  verifyHubRelease(release);
  return release;
}

/** Compute a non-publishable semantic identity from verified staged inputs. */
export async function runHubReleaseProject(options: HubReleaseProjectCommandOptions) {
  return projectInvocationRelease({
    hubDir: resolve(options.hub ?? "."),
    baseline: readReleaseReference(options.against),
    plan: JSON.parse(readFileSync(resolve(options.plan), "utf8")) as AdoptionPlanDocument,
    policy: parseInvocationPolicy(readFileSync(resolve(options.policy), "utf8")),
  });
}

function releasePreviewBarrier(name: string): void {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  if (env?.EGA_TEST_RELEASE_PREVIEW_BARRIER !== name) return;
  const marker = env.EGA_TEST_RELEASE_PREVIEW_BARRIER_FILE;
  const release = env.EGA_TEST_RELEASE_PREVIEW_BARRIER_RELEASE;
  if (marker === undefined || release === undefined) throw new Error("release preview barrier requires marker and release files");
  writeFileSync(marker, `${name}\n`);
  while (!existsSync(release)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
}

/** Build and materialize one approved candidate, without publishing it. */
export async function runHubReleasePreview(options: HubReleasePreviewCommandOptions): Promise<{
  readonly status: "READY" | "BLOCKED";
  readonly preflight: Awaited<ReturnType<typeof preflightPublication>>;
  readonly candidate?: ReleaseCandidateDocument | InvocationCandidate;
  readonly diff?: ReleaseDiffDocument | InvocationReleaseDiff;
}> {
  const hub = resolve(options.hub ?? ".");
  const preflight = await preflightPublication(hub);
  if (preflight.payload.status === "BLOCKED") return { preflight, status: "BLOCKED" };
  if (options.policy !== undefined) {
    const policy = parseInvocationPolicy(readFileSync(resolve(options.policy), "utf8"));
    const path = resolve(options.against);
    const releasePath = existsSync(path) && lstatSync(path).isDirectory() ? join(path, "hub-release.json") : path.endsWith("candidate.json") ? join(dirname(path), "hub-release.json") : path;
    const previous = JSON.parse(readFileSync(releasePath, "utf8")) as { schema_version?: unknown };
    const prior = previous.schema_version === 2 ? verifyInvocationCandidate(dirname(releasePath)) : undefined;
    const base = prior?.release ?? readReleaseReference(options.against);
    // The publisher must supply this identity from its independently verified
    // active deployment, not from the caller-selected --against artifact.
    const trustedPublished = options.trustedPublishedRelease;
    if (trustedPublished === undefined || trustedPublished !== base.digest) throw new Error("policy release preview requires the independently verified current published release identity");
    const build = await buildInvocationHubRelease(hub, policy);
    releasePreviewBarrier("AFTER_BUILD_BEFORE_FINAL_PREFLIGHT");
    const finalizedPreflight = await preflightPublication(hub, build);
    if (finalizedPreflight.digest !== preflight.digest || JSON.stringify(build.release.payload.skill_versions) !== JSON.stringify(finalizedPreflight.payload.skill_versions)) throw new Error("publication preflight became stale before release preview");
    const diff = createInvocationReleaseDiff({ release: base, ...(prior ? { policy: prior.policy } : {}) }, { release: build.release, policy });
    const candidate = createInvocationCandidate(build, policy, base, finalizedPreflight, diff, prior?.policy);
    writeInvocationCandidate(build, resolve(options.outputDirectory), candidate, base, finalizedPreflight, diff);
    return { candidate, diff, preflight: finalizedPreflight, status: "READY" };
  }
  const build = await buildHubRelease(hub);
  if (build.release.payload.adopted_sources.some((source) => source.source_id === "t3dotgg-tstack")) throw new Error("TStack introduction requires its reviewed invocation policy");
  releasePreviewBarrier("AFTER_BUILD_BEFORE_FINAL_PREFLIGHT");
  const finalizedPreflight = await preflightPublication(hub, build);
  if (finalizedPreflight.digest !== preflight.digest || JSON.stringify(build.release.payload.skill_versions) !== JSON.stringify(finalizedPreflight.payload.skill_versions)) {
    throw new Error("publication preflight became stale before release preview");
  }
  const base = readReleaseReference(options.against);
  const diff = createReleaseDiff(base, build.release);
  const candidate = createReleaseCandidate(build, { preflight: finalizedPreflight, previousReleaseDigest: base.digest, releaseDiff: diff });
  writeReleaseCandidate(build, resolve(options.outputDirectory), candidate, { preflight: finalizedPreflight, releaseDiff: diff });
  return { candidate, diff, preflight: finalizedPreflight, status: "READY" };
}

/** Export an already verified candidate; no Hub or upstream source is read. */
export function runHubReleaseExport(options: HubReleaseExportCommandOptions) {
  const input = resolve(options.candidate);
  const candidatePath = lstatSync(input).isDirectory() ? join(input, "candidate.json") : input;
  const candidate = JSON.parse(readFileSync(candidatePath, "utf8")) as { schema_version?: unknown };
  if (candidate.schema_version === 3) {
    if (options.legacy) throw new Error("I1 candidates cannot be exported in legacy mode");
    const verified = exportInvocationCandidate(dirname(candidatePath), resolve(options.outputDirectory));
    return { candidate: verified.candidate, hub_id: verified.release.payload.hub_id, release_digest: verified.release.digest, status: "EXPORTED" as const, output_directory: resolve(options.outputDirectory) };
  }
  const verified = options.legacy === true
    ? exportLegacyReleaseCandidate(resolve(options.candidate), resolve(options.outputDirectory))
    : exportReleaseCandidate(resolve(options.candidate), resolve(options.outputDirectory));
  return {
    candidate: verified.candidate,
    hub_id: verified.release.payload.hub_id,
    release_digest: verified.release.digest,
    status: "EXPORTED" as const,
    output_directory: resolve(options.outputDirectory),
  };
}

/** Read-only validation and browse projection for Hub-local collections. */
export function runHubCollectionsValidate(options: HubCollectionsValidateCommandOptions) {
  return validateCollections(resolve(options.hub ?? "."));
}

/** Convenience: canonical IDs with current versions, lexical order. Read-only. */
export async function runList(
  env: Record<string, string | undefined>,
): Promise<ListEntry[]> {
  const registry = openCliReadRegistry(env);
  if (registry === undefined) return [];
  try {
    return queryAll<{ skill_id: string; current_version_hash: string }>(
      registry,
      "SELECT skill_id, current_version_hash FROM skills ORDER BY skill_id ASC",
    ).map((row) => ({ skillId: row.skill_id, currentVersionHash: row.current_version_hash }));
  } finally {
    registry.close();
  }
}

// `ega-skills init` (SPEC-005 §5.1.5 rule 3, EGA-583).
//
// init writes a deterministic, human-readable `.egaskills.yaml` into the
// project directory: schema_version 1, the SAME routing defaults as the
// built-in unlocked defaults, the four empty policy lists, and
// locking.required: true — a committed project explicitly attests LOCKED
// mode. The document is byte-frozen: no timestamps, no environment reads, no
// registry state, and rewriting an overwritten file is always byte-identical.
// `parseProjectConfig` (packages/project) accepts this exact text verbatim.

const INIT_CONFIG_YAML = `schema_version: 1
routing:
  mode: suggest
  max_skills: 3
  max_tokens: 5000
namespaces:
  allow: []
  deny: []
skills:
  prefer: []
  deny: []
locking:
  required: true
`;

export interface InitOptions {
  /** Project directory; relative paths resolve against the current working directory. */
  readonly project: string;
  /** Replace an existing `.egaskills.yaml` instead of refusing (default: false). */
  readonly force?: boolean;
}

export interface InitResult {
  /** Absolute path of the written `.egaskills.yaml`. */
  readonly path: string;
  readonly written: true;
}

/** Writes the frozen init `.egaskills.yaml` (SPEC-005 §5.1.5 rule 3). */
export async function runInit(options: InitOptions): Promise<InitResult> {
  const dir = resolve(options.project);
  let stats: Stats;
  try {
    stats = statSync(dir);
  } catch {
    throw new Error(`Project directory does not exist: ${dir}`);
  }
  if (!stats.isDirectory()) {
    throw new Error(`Not a directory: ${dir}`);
  }
  const file = join(dir, ".egaskills.yaml");
  if (options.force !== true && existsSync(file)) {
    throw new Error(`Refusing to overwrite: ${file} (pass --force to replace it)`);
  }
  writeFileSync(file, INIT_CONFIG_YAML);
  return { path: file, written: true };
}

export interface ValidateOptions {
  readonly path: string;
}

export interface ValidateFailure {
  readonly path: string;
  readonly error: string;
}

export interface ValidateResult {
  readonly path: string;
  readonly valid: boolean;
  readonly checked: number;
  readonly failures: readonly ValidateFailure[];
}

/**
 * Validate skill packages without writing to the target or the developer
 * registry.  The existing importer owns the complete package validation
 * pipeline; its only writes are directed to this disposable registry.
 */
export async function runValidate(options: ValidateOptions): Promise<ValidateResult> {
  const target = resolve(options.path);
  const validationHome = mkdtempSync(join(tmpdir(), "ega-skill-validate-"));
  const registry = openRegistry({ env: { EGA_SKILLS_HOME: validationHome }, userHome: tmpdir() });
  try {
    const summary = await importSkills(registry, { path: target, namespace: "validation" });
    return {
      checked: summary.imported + summary.unchanged + summary.failed,
      failures: summary.failures,
      path: target,
      valid: summary.failed === 0,
    };
  } finally {
    registry.close();
    rmSync(validationHome, { force: true, recursive: true });
  }
}

export interface InitSkillOptions {
  readonly name: string;
}

export interface InitSkillResult {
  readonly path: string;
  readonly files: readonly ["SKILL.md", "ega.yaml"];
  readonly created: true;
}

/** Create the canonical two-file authoring scaffold. */
export async function runInitSkill(options: InitSkillOptions): Promise<InitSkillResult> {
  const name = validatePortableSkillName(options.name, { field: "name" });
  const skillDir = resolve(name);
  if (existsSync(skillDir)) throw new Error(`Refusing to overwrite existing path: ${skillDir}`);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, "SKILL.md"), `---\nname: ${name}\ndescription: Describe what this skill does and when to use it.\n---\n\n# ${name}\n\nDescribe the skill instructions here.\n`);
  writeFileSync(join(skillDir, "ega.yaml"), "schema_version: 1\n");
  return { created: true, files: ["SKILL.md", "ega.yaml"], path: skillDir };
}

export interface LockCommandOptions {
  /** Project directory; relative paths resolve against the current working directory. */
  readonly project?: string;
  /** Regenerate an existing lock (and report the diff) instead of creating. */
  readonly refresh?: boolean;
  readonly env: Record<string, string | undefined>;
}

export interface LockCommandResult {
  /** Absolute path of the written `.egaskills.lock`. */
  readonly path: string;
  /** True for initial creation, false for --refresh. */
  readonly created: boolean;
  /** Deterministic eligible-catalog diff vs the previous lock (all-added on create). */
  readonly diff: RefreshLockDiff;
  /** Number of pinned skills in the written lock. */
  readonly skills: number;
}

/**
 * Rejects symlink/junction lock paths (SPEC-005 §5.1.14 rule 4, same
 * convention as readControlFileText): a lock symlink is NEVER followed for
 * reading and NEVER overwritten through — refresh must not become a write
 * primitive into another file. A missing path is fine (fresh create).
 */
function refuseSymlinkLock(lockFile: string): void {
  let stat: Stats | null = null;
  try {
    stat = lstatSync(lockFile);
  } catch {
    return;
  }
  if (stat !== null && stat.isSymbolicLink()) {
    throw new Error(`Lock file ${lockFile} is a symlink/junction and is REJECTED rather than followed (SPEC-005 §5.1.14 rule 4)`);
  }
}

/**
 * Complete descriptor write: `write` may transfer fewer bytes than requested
 * (disk-full, rlimit, signal), so loop on the byte offset until the whole
 * buffer lands. Operates on UTF-8 bytes (never string slices) so multibyte
 * characters cannot split.
 */
function writeAllSync(fd: number, text: string): void {
  const bytes = Buffer.from(text, "utf8");
  let written = 0;
  while (written < bytes.length) {
    const count = writeSync(fd, bytes.subarray(written));
    if (count <= 0) {
      throw new Error(`Short write while persisting lock file (${written}/${bytes.length} bytes)`);
    }
    written += count;
  }
}

let lockTempCounter = 0;

/**
 * Crash-safe lock persistence (§5.1.10 rule 4): serialize to a temporary
 * sibling and atomically rename over the lock path, so a failed write can
 * never leave a truncated lock behind. The temp file is created EXCLUSIVELY
 * (O_CREAT|O_EXCL, flag "wx"): creation fails when the name already exists
 * and NEVER follows a pre-existing symlink, so a planted tmp-path link
 * cannot redirect the write — collisions retry with a fresh unique name.
 * rename replaces a symlink itself rather than its target, and lock-path
 * symlinks are refused above in any case.
 */
function writeLockAtomically(lockFile: string, text: string): void {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    lockTempCounter += 1;
    // Deterministic first candidate (attack-testable), unique on retry.
    const tempFile =
      attempt === 0 ? `${lockFile}.tmp` : `${lockFile}.tmp-${Date.now()}-${lockTempCounter}`;
    let fd: number;
    try {
      fd = openSync(tempFile, "wx");
    } catch (error) {
      if ((error as { code?: unknown }).code === "EEXIST") continue;
      throw error;
    }
    // Any failure below removes the temp file best-effort and rethrows the
    // ORIGINAL error: write/close failures must not leak `.tmp` siblings
    // (repeated leaks would collide with future candidates).
    try {
      try {
        writeAllSync(fd, text);
      } catch (error) {
        try {
          closeSync(fd);
        } catch {
          // The write error takes precedence over a close error here.
        }
        throw error;
      }
      closeSync(fd);
      renameSync(tempFile, lockFile);
    } catch (error) {
      try {
        rmSync(tempFile, { force: true });
      } catch {
        // Best-effort temp cleanup only; the original error propagates.
      }
      throw error;
    }
    return;
  }
  throw new Error(`Could not create a temporary lock file next to ${lockFile} (6 name collisions)`);
}

/**
 * Reads a previous adjacent lock leniently for diff purposes ONLY: the file
 * must be well-formed (self-consistent shape), but its config hash is NOT
 * required to match the current config — a stale lock is exactly what
 * --refresh exists to replace. Returns undefined when no usable previous
 * lock exists (fresh create, missing/corrupt file → all-added diff).
 */
function readPreviousLockForDiff(lockFile: string): ProjectLockV1 | undefined {
  let text: string;
  try {
    text = readFileSync(lockFile, "utf8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const embedded = (parsed as Record<string, unknown>).generated_from;
  if (typeof embedded !== "object" || embedded === null || Array.isArray(embedded)) {
    return undefined;
  }
  const embeddedHash = (embedded as Record<string, unknown>).config_hash;
  if (typeof embeddedHash !== "string") {
    return undefined;
  }
  try {
    return validateLockfile(parsed, embeddedHash);
  } catch {
    return undefined;
  }
}

/**
 * Generates the eligible-catalog lock (SPEC-005 §5.1.9–§5.1.10, EGA-616):
 * `lock` creates the initial `.egaskills.lock` adjacent to the discovered
 * config and refuses when one already exists (use --refresh); `lock
 * --refresh` regenerates unconditionally and reports the +/-/~ diff.
 * Generation is fail-closed (refreshLock throws on integrity problems) and
 * the existing lock is written ONLY after a successful generation, so a
 * failed run leaves any previous lock UNCHANGED (§5.1.10 rule 4).
 */
export async function runLock(options: LockCommandOptions): Promise<LockCommandResult> {
  const discovery = discoverConfig(options.project ?? ".");
  if (discovery.configPath === null) {
    throw new Error("No .egaskills.yaml found — run `ega-skills init` first.");
  }
  const lockFile = join(dirname(discovery.configPath), ".egaskills.lock");
  refuseSymlinkLock(lockFile);
  const previous = readPreviousLockForDiff(lockFile);
  if (previous !== undefined && options.refresh !== true) {
    throw new Error(`Lock already exists: ${lockFile} (use --refresh to regenerate it)`);
  }
  const config = parseProjectConfig(readFileSync(discovery.configPath, "utf8"));
  const result = refreshLock(
    { registryHome: resolveRegistryHome(options.env), config },
    previous,
  );
  writeLockAtomically(lockFile, serializeLockfile(result.lock));
  return {
    path: lockFile,
    created: options.refresh !== true,
    diff: result.diff,
    skills: Object.keys(result.lock.skills).length,
  };
}

/** Convenience: metadata, versions, L1 status, token sizes, provenance. Read-only. */
export async function runInspect(
  skillId: string,
  env: Record<string, string | undefined>,
): Promise<InspectResult> {
  const registry = openCliReadRegistry(env);
  if (registry === undefined) {
    throw new RegistryError("E_VERSION_NOT_FOUND", `Unknown skill ${JSON.stringify(skillId)}: no current version.`);
  }
  try {
    const skill = queryOne<{ skill_id: string; namespace: string; name: string; current_version_hash: string }>(
      registry,
      "SELECT skill_id, namespace, name, current_version_hash FROM skills WHERE skill_id = ?",
      skillId,
    );
    if (skill === undefined) {
      throw new RegistryError(
        "E_VERSION_NOT_FOUND",
        `Unknown skill ${JSON.stringify(skillId)}: no current version.`,
      );
    }
    const versions = listSkillVersions(registry.db, skillId).map((version) => {
      const files = queryAll<{
        path: string;
        role: string;
        blob_hash: string;
        byte_size: number;
        content_kind: string;
      }>(
        registry,
        "SELECT path, role, blob_hash, byte_size, content_kind FROM skill_files WHERE skill_id = ? AND version_hash = ? ORDER BY path ASC",
        skillId,
        version.versionHash,
      ).map((file) => ({
        path: file.path,
        role: file.role,
        blobHash: file.blob_hash,
        byteSize: file.byte_size,
        contentKind: file.content_kind,
        tokenCounts: queryAll<{ estimator_id: string; token_count: number }>(
          registry,
          "SELECT estimator_id, token_count FROM token_counts WHERE blob_hash = ? ORDER BY estimator_id ASC",
          file.blob_hash,
        ).map((count) => ({ estimatorId: count.estimator_id, tokenCount: count.token_count })),
      }));
      const sources = listVersionSources(registry.db, skillId, version.versionHash).map(
        (source) => ({
          sourceType: source.sourceType,
          localPath: source.localPath,
          repository: source.repository,
          commitSha: source.commitSha,
          repositoryPath: source.repositoryPath,
        }),
      );
      return {
        versionHash: version.versionHash,
        l1Status: version.l1Status,
        l2SizeClass: version.l2SizeClass,
        trustLevel: version.trustLevel,
        files,
        sources,
      };
    });
    return {
      skillId: skill.skill_id,
      namespace: skill.namespace,
      name: skill.name,
      currentVersionHash: skill.current_version_hash,
      aliases: listSkillAliases(registry.db, skillId),
      versions,
    };
  } finally {
    registry.close();
  }
}
