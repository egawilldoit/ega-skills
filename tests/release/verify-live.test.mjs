import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  AuthError,
  ciGateState,
  createVercelClient,
  readCiGateState,
  readConfig,
  resolveDeploymentIdentity,
  verifyCatalog,
  waitForCanonical,
} from "../../scripts/release/verify-live.mjs";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SCRIPT = join(REPO_ROOT, "scripts/release/verify-live.mjs");
const TOOL_NAMES = ["resolve", "search", "inspect", "get_content"];
const TARGET = "dpl_target12345678";
const OLD = "dpl_old12345678";
const PROJECT_ID = "prj_test";
const SOURCE_SHA = "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b";
const DEPLOYMENT_HOST = "ega-skills-mt1ha2nue-egas-projects-4fb87621.vercel.app";
const GATE_SUCCEEDED_RUN = Object.freeze({
  id: "ckr_test_succeeded",
  name: "GitHub CI gate",
  source: { kind: "git-provider", provider: "github", externalCheckName: "ci-gate" },
  status: "completed",
  conclusion: "succeeded",
  externalUrl: "https://github.com/egawilldoit/ega-skills/actions/runs/44353977256/job/134979233990",
});

// Sanitized copy of the real production check run returned by
// GET /v2/deployments/dpl_2LYVeyU2FmuHzgJTUCLhxdhSr2BX/check-runs on 18 Nov.
const REAL_CHECK_RUN = Object.freeze({
  id: "ckr_2d133ff5-ebd7-4756-aa77-ed32f3a50ed7",
  name: "GitHub CI gate",
  checkId: "chk_c4931e4c-c852-4bfd-87bb-301ca72abb02",
  deploymentId: "dpl_2LYVeyU2FmuHzgJTUCLhxdhSr2BX",
  projectId: "prj_64LVYA9KOYL9sA2ONRNBzJmt9WAG",
  source: { kind: "git-provider", provider: "github", externalCheckName: "ci-gate" },
  requires: "deployment-url",
  blocks: "deployment-alias",
  targets: ["production"],
  status: "completed",
  conclusion: "succeeded",
  externalId: "134979233990",
  externalUrl: "https://github.com/egawilldoit/ega-skills/actions/runs/44353977256/job/134979233990",
  timeout: 300,
  createdAt: 1795021304530,
  updatedAt: 1795021517582,
  completedAt: 1795021517582,
});

function digest(letter) {
  return `sha256:${letter.repeat(64)}`;
}

function listen(server) {
  return new Promise((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen(server.address().port)));
}

function close(server) {
  return new Promise((resolveClose) => server.close(() => resolveClose()));
}

function writeJson(response, status, body) {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function runCli(env, { timeoutMs = 30_000 } = {}) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, [SCRIPT], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`verify-live timed out; stdout=${stdout} stderr=${stderr}`));
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolveRun({ code, signal, stdout, stderr });
    });
  });
}

function makeCatalog({ count = 126, tstackCount = 9 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ega-verify-live-"));
  const versions = {};
  for (let index = 0; index < count; index += 1) {
    const skillId = index < tstackCount ? `t3dotgg/skill-${index}` : `namespace${index}/skill-${index}`;
    versions[skillId] = digest(((index % 14) + 1).toString(16));
  }
  const manifest = {
    digest: digest("a"),
    object_type: "ega.hub-release",
    payload: { skill_versions: versions },
  };
  const releasePackage = {
    hub_release_digest: digest("a"),
    sqlite_artifact_digest: digest("b"),
    snapshot_rows: count,
  };
  const manifestPath = join(dir, "hub-release.json");
  const packagePath = join(dir, "release-package.json");
  writeFileSync(manifestPath, JSON.stringify(manifest));
  writeFileSync(packagePath, JSON.stringify(releasePackage));
  return { dir, manifestPath, packagePath, versions, skills: Object.entries(versions) };
}

function startOrigin({
  expectedDigest,
  versions,
  failSkill = null,
  sse = false,
  authFailure = false,
  token = "test-token",
  searchResults = [{ skill_id: "t3dotgg/skill-0" }],
  tools = TOOL_NAMES,
  failContent = false,
}) {
  const state = {
    readyDigest: expectedDigest,
    mcpCalls: [],
    authFailure,
    sse,
    failSkill,
    searchResults,
    tools,
    failContent,
  };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method === "GET" && url.pathname === "/healthz") {
      writeJson(response, 200, { status: "ok" });
      return;
    }
    if (request.method === "GET" && url.pathname === "/readyz") {
      if (typeof state.readyDigest === "string" && state.readyDigest !== "") {
        writeJson(response, 200, { status: "ready", release_digest: state.readyDigest });
      } else {
        writeJson(response, 503, { status: "unavailable" });
      }
      return;
    }
    if (request.method === "POST" && url.pathname === "/mcp") {
      const body = await readBody(request);
      state.mcpCalls.push(body);
      if (state.authFailure || request.headers.authorization !== `Bearer ${token}`) {
        writeJson(response, 401, { error: "unauthorized" });
        return;
      }
      let message;
      try {
        message = JSON.parse(body);
      } catch {
        writeJson(response, 400, { error: "bad json" });
        return;
      }
      let result;
      if (message.method === "tools/list") {
        result = { tools: state.tools.map((name) => ({ name, description: name })) };
      } else if (message.method === "tools/call" && message.params?.name === "inspect") {
        const args = message.params.arguments ?? {};
        if (state.failSkill !== null && args.skill_id === state.failSkill) {
          result = {
            content: [{ type: "text", text: JSON.stringify({ error: { code: "E_VERSION_NOT_FOUND", message: "missing skill" } }) }],
            isError: true,
          };
        } else {
          result = {
            content: [{ type: "text", text: `inspect ${args.skill_id}` }],
            structuredContent: {
              skill_id: args.skill_id,
              version_hash: state.failSkill === "wrong-hash" ? digest("f") : versions[args.skill_id],
              effective_release_digest: state.readyDigest,
            },
            isError: false,
          };
        }
      } else if (message.method === "tools/call" && message.params?.name === "get_content") {
        const args = message.params.arguments ?? {};
        if (state.failContent) {
          result = {
            content: [{ type: "text", text: JSON.stringify({ error: { code: "E_CONTENT_NOT_FOUND", message: "missing L2 content" } }) }],
            isError: true,
          };
        } else {
          result = {
            content: [{ type: "text", text: `content ${args.skill_id}` }],
            structuredContent: {
              skill_id: args.skill_id,
              version_hash: versions[args.skill_id],
              level: "L2",
              content: `L2 body for ${args.skill_id}`,
              effective_release_digest: state.readyDigest,
            },
            isError: false,
          };
        }
      } else if (message.method === "tools/call" && message.params?.name === "search") {
        result = {
          content: [{ type: "text", text: "search results" }],
          structuredContent: { results: state.searchResults, effective_release_digest: state.readyDigest },
          isError: false,
        };
      } else {
        result = { content: [{ type: "text", text: "unknown method" }], isError: true };
      }
      const envelope = { jsonrpc: "2.0", id: message.id, result };
      if (state.sse) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(`event: message\ndata: ${JSON.stringify(envelope)}\n\n`);
      } else {
        writeJson(response, 200, envelope);
      }
      return;
    }
    writeJson(response, 404, { error: { code: "E_NOT_FOUND" } });
  });
  return { server, state };
}

function startVercel({
  aliasTarget,
  checks = null,
  target = TARGET,
  authFailure = false,
  deploymentStatus = 200,
  deploymentBody,
  projectId = PROJECT_ID,
  sha = SOURCE_SHA,
  checkStatus = 200,
  checkBody,
}) {
  const state = {
    aliasTarget,
    checks: checks ?? { [target]: [GATE_SUCCEEDED_RUN] },
    target,
    aliasReads: 0,
    checkRequests: 0,
    deploymentRequests: 0,
    deploymentLookups: [],
  };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (authFailure) {
      writeJson(response, 403, { error: { code: "forbidden" } });
      return;
    }
    if (request.method === "GET" && url.pathname.startsWith("/v4/aliases/")) {
      state.aliasReads += 1;
      writeJson(response, 200, {
        alias: decodeURIComponent(url.pathname.slice("/v4/aliases/".length)),
        projectId: "prj_test",
        deploymentId: state.aliasTarget,
      });
      return;
    }
    if (request.method === "GET" && /^\/v2\/deployments\/[^/]+\/check-runs$/.test(url.pathname)) {
      state.checkRequests += 1;
      if (checkStatus !== 200) {
        writeJson(response, checkStatus, { error: { code: "internal", message: "check-runs unavailable" } });
        return;
      }
      if (checkBody !== undefined) {
        writeJson(response, 200, checkBody);
        return;
      }
      const id = decodeURIComponent(url.pathname.split("/")[3]);
      writeJson(response, 200, { runs: state.checks[id] ?? [] });
      return;
    }
    if (request.method === "GET" && /^\/v13\/deployments\//.test(url.pathname)) {
      state.deploymentRequests += 1;
      const lookup = decodeURIComponent(url.pathname.slice("/v13/deployments/".length));
      state.deploymentLookups.push(lookup);
      if (deploymentStatus !== 200) {
        writeJson(response, deploymentStatus, { error: { code: "not_found", message: "deployment unavailable" } });
        return;
      }
      if (deploymentBody !== undefined) {
        writeJson(response, 200, deploymentBody);
        return;
      }
      writeJson(response, 200, {
        id: state.target,
        projectId,
        url: `https://${lookup}`,
        meta: { githubCommitSha: sha },
      });
      return;
    }
    writeJson(response, 404, { error: { code: "not_found" } });
  });
  return { server, state };
}

async function baseEnv({ originPort, vercelPort, tokenPath, catalog, overrides = {} }) {
  return {
    EGA_VERIFY_ORIGIN: `http://127.0.0.1:${originPort}`,
    EGA_VERIFY_DEPLOYMENT_URL: `http://127.0.0.1:${originPort}`,
    EGA_VERIFY_TARGET_DEPLOYMENT_ID: TARGET,
    EGA_VERIFY_EXPECTED_MANIFEST: catalog.manifestPath,
    EGA_VERIFY_EXPECTED_PACKAGE: catalog.packagePath,
    EGA_VERIFY_TOKEN_FILE: tokenPath,
    EGA_VERIFY_SOURCE_SHA: SOURCE_SHA,
    EGA_VERIFY_TIMEOUT_MS: "4000",
    EGA_VERIFY_POLL_MS: "25",
    VERCEL_TOKEN: "vercel-test-token",
    VERCEL_TEAM_ID: "team_test",
    VERCEL_PROJECT_ID: PROJECT_ID,
    VERCEL_CANONICAL_ALIAS: "ega-skills-mcp.vercel.app",
    VERCEL_API_BASE: `http://127.0.0.1:${vercelPort}`,
    ...overrides,
  };
}

/** Start both mock servers and register teardown. */
async function startVerifierServers(t, { originOptions = {}, vercelOptions = {} } = {}) {
  const catalog = makeCatalog();
  const tokenPath = join(catalog.dir, "token.json");
  writeFileSync(tokenPath, JSON.stringify({ access_token: "test-token" }), { mode: 0o600 });
  const origin = startOrigin({ expectedDigest: digest("a"), versions: catalog.versions, ...originOptions });
  const vercel = startVercel(vercelOptions);
  t.after(async () => {
    await close(origin.server);
    await close(vercel.server);
    rmSync(catalog.dir, { recursive: true, force: true });
  });
  const originPort = await listen(origin.server);
  const vercelPort = await listen(vercel.server);
  return { origin, vercel, originPort, vercelPort, tokenPath, catalog };
}

/** Start both mock servers, run the CLI, and return its parsed summary. */
async function runVerifier(t, { originOptions = {}, vercelOptions = {}, env = {} } = {}) {
  const servers = await startVerifierServers(t, { originOptions, vercelOptions });
  const result = await runCli(await baseEnv({
    originPort: servers.originPort,
    vercelPort: servers.vercelPort,
    tokenPath: servers.tokenPath,
    catalog: servers.catalog,
    overrides: env,
  }));
  return { ...servers, result, summary: parseSummary(result.stdout) };
}

function parseSummary(stdout) {
  const start = stdout.indexOf("{");
  assert.ok(start >= 0, `stdout did not contain JSON: ${stdout}`);
  return JSON.parse(stdout.slice(start));
}

test("healthy 126-skill release with nine TStack L2 reads verifies over SSE", async (t) => {
  const catalog = makeCatalog();
  const tokenPath = join(catalog.dir, "token.json");
  writeFileSync(tokenPath, JSON.stringify({ access_token: "test-token" }), { mode: 0o600 });
  const origin = startOrigin({ expectedDigest: digest("a"), versions: catalog.versions, sse: true });
  const vercel = startVercel({ aliasTarget: TARGET });
  t.after(async () => {
    await close(origin.server);
    await close(vercel.server);
    rmSync(catalog.dir, { recursive: true, force: true });
  });
  const originPort = await listen(origin.server);
  const vercelPort = await listen(vercel.server);
  const result = await runCli(await baseEnv({ originPort, vercelPort, tokenPath, catalog }));
  assert.equal(result.code, 0, `${result.stderr}\n${result.stdout}`);
  const summary = parseSummary(result.stdout);
  assert.equal(summary.ok, true);
  assert.equal(summary.skill_count, 126);
  assert.equal(summary.release_digest, digest("a"));
  assert.equal(summary.canonical_alias_target, TARGET);
  assert.equal(summary.inspected, 126);
  assert.equal(summary.tstack.length, 9);
  assert.ok(summary.tstack.every((entry) => entry.content_chars > 0));
  assert.ok(summary.checks.some((check) => check.name === "tools/list" && check.ok));
});

test("a live digest different from the checked-out release exits 4 after promotion", async (t) => {
  const catalog = makeCatalog();
  const tokenPath = join(catalog.dir, "token.json");
  writeFileSync(tokenPath, JSON.stringify({ access_token: "test-token" }), { mode: 0o600 });
  const origin = startOrigin({ expectedDigest: digest("c"), versions: catalog.versions });
  const vercel = startVercel({ aliasTarget: TARGET });
  t.after(async () => {
    await close(origin.server);
    await close(vercel.server);
    rmSync(catalog.dir, { recursive: true, force: true });
  });
  const originPort = await listen(origin.server);
  const vercelPort = await listen(vercel.server);
  const result = await runCli(await baseEnv({
    originPort,
    vercelPort,
    tokenPath,
    catalog,
    overrides: { EGA_VERIFY_DEPLOYMENT_URL: "", EGA_VERIFY_TIMEOUT_MS: "300" },
  }));
  assert.equal(result.code, 4, result.stderr);
  const summary = parseSummary(result.stdout);
  assert.equal(summary.exit_code, 4);
});

test("a missing expected skill exits 4 without recovery", async (t) => {
  const catalog = makeCatalog();
  const tokenPath = join(catalog.dir, "token.json");
  writeFileSync(tokenPath, JSON.stringify({ access_token: "test-token" }), { mode: 0o600 });
  const origin = startOrigin({ expectedDigest: digest("a"), versions: catalog.versions, failSkill: catalog.skills[50][0] });
  const vercel = startVercel({ aliasTarget: TARGET });
  t.after(async () => {
    await close(origin.server);
    await close(vercel.server);
    rmSync(catalog.dir, { recursive: true, force: true });
  });
  const originPort = await listen(origin.server);
  const vercelPort = await listen(vercel.server);
  const result = await runCli(await baseEnv({
    originPort,
    vercelPort,
    tokenPath,
    catalog,
    overrides: { EGA_VERIFY_DEPLOYMENT_URL: "" },
  }));
  assert.equal(result.code, 4, `${result.stderr}\n${result.stdout}`);
  const summary = parseSummary(result.stdout);
  assert.match(String(summary.reason), /missing skill|inspect/);
});

test("a missing token file exits 2 and never skips authentication", async (t) => {
  const catalog = makeCatalog();
  const origin = startOrigin({ expectedDigest: digest("a"), versions: catalog.versions });
  const vercel = startVercel({ aliasTarget: TARGET });
  t.after(async () => {
    await close(origin.server);
    await close(vercel.server);
    rmSync(catalog.dir, { recursive: true, force: true });
  });
  const originPort = await listen(origin.server);
  const vercelPort = await listen(vercel.server);
  const result = await runCli(await baseEnv({
    originPort,
    vercelPort,
    tokenPath: join(catalog.dir, "missing-token.json"),
    catalog,
  }));
  assert.equal(result.code, 2, result.stderr);
  assert.equal(origin.state.mcpCalls.length, 0);
});

test("canonical alias left on an older deployment exits 3", async (t) => {
  const catalog = makeCatalog();
  const tokenPath = join(catalog.dir, "token.json");
  writeFileSync(tokenPath, JSON.stringify({ access_token: "test-token" }), { mode: 0o600 });
  const origin = startOrigin({ expectedDigest: digest("a"), versions: catalog.versions });
  const vercel = startVercel({ aliasTarget: OLD });
  t.after(async () => {
    await close(origin.server);
    await close(vercel.server);
    rmSync(catalog.dir, { recursive: true, force: true });
  });
  const originPort = await listen(origin.server);
  const vercelPort = await listen(vercel.server);
  const result = await runCli(await baseEnv({
    originPort,
    vercelPort,
    tokenPath,
    catalog,
    overrides: { EGA_VERIFY_TIMEOUT_MS: "300" },
  }));
  assert.equal(result.code, 3, result.stderr);
  const summary = parseSummary(result.stdout);
  assert.equal(summary.exit_code, 3);
  assert.equal(origin.state.mcpCalls.length, 0);
});

test("resolves the deployment id from the event URL when the event omits it", async (t) => {
  const catalog = makeCatalog();
  const tokenPath = join(catalog.dir, "token.json");
  writeFileSync(tokenPath, JSON.stringify({ access_token: "test-token" }), { mode: 0o600 });
  const origin = startOrigin({ expectedDigest: digest("a"), versions: catalog.versions });
  const vercel = startVercel({ aliasTarget: TARGET });
  t.after(async () => {
    await close(origin.server);
    await close(vercel.server);
    rmSync(catalog.dir, { recursive: true, force: true });
  });
  const originPort = await listen(origin.server);
  const vercelPort = await listen(vercel.server);
  const result = await runCli(await baseEnv({
    originPort,
    vercelPort,
    tokenPath,
    catalog,
    overrides: { EGA_VERIFY_TARGET_DEPLOYMENT_ID: "" },
  }));
  assert.equal(result.code, 0, `${result.stderr}\n${result.stdout}`);
  const summary = parseSummary(result.stdout);
  assert.equal(summary.deployment_id, TARGET);
  assert.equal(summary.canonical_alias_target, TARGET);
  // Only the bare hostname reaches GET /v13/deployments, never the origin.
  assert.deepEqual(vercel.state.deploymentLookups, ["127.0.0.1"]);
});

test("a full https event URL with no target id resolves to an immutable deployment id", async () => {
  const vercel = startVercel({ aliasTarget: TARGET });
  const port = await listen(vercel.server);
  try {
    const config = readConfig({
      EGA_VERIFY_TOKEN_FILE: "/tmp/identity-token.json",
      EGA_VERIFY_DEPLOYMENT_URL: `https://${DEPLOYMENT_HOST}`,
      EGA_VERIFY_SOURCE_SHA: SOURCE_SHA,
      VERCEL_TOKEN: "vercel-test-token",
      VERCEL_TEAM_ID: "team_test",
      VERCEL_PROJECT_ID: PROJECT_ID,
      VERCEL_CANONICAL_ALIAS: "ega-skills-mcp.vercel.app",
      VERCEL_API_BASE: `http://127.0.0.1:${port}`,
    }, REPO_ROOT);
    assert.equal(config.targetDeploymentId, null);
    const client = createVercelClient({
      token: "vercel-test-token",
      teamId: "team_test",
      baseUrl: `http://127.0.0.1:${port}`,
    });
    const identity = await resolveDeploymentIdentity({
      deploymentUrl: config.deploymentUrl,
      targetDeploymentId: config.targetDeploymentId,
      readDeployment: (lookup) => client.readDeployment(lookup),
      expectedProjectId: config.vercel.projectId,
      expectedSha: config.sourceSha,
    });
    assert.equal(identity.ok, true);
    assert.equal(identity.deploymentId, TARGET);
    assert.equal(identity.probeOrigin, `https://${DEPLOYMENT_HOST}`);
    // Only the bare hostname reached the Vercel API.
    assert.deepEqual(vercel.state.deploymentLookups, [DEPLOYMENT_HOST]);
  } finally {
    await close(vercel.server);
  }
});

test("a 404 deployment lookup fails closed as identity_unresolved", async (t) => {
  const { result, summary, origin, vercel } = await runVerifier(t, {
    vercelOptions: { aliasTarget: TARGET, deploymentStatus: 404 },
    env: { EGA_VERIFY_TARGET_DEPLOYMENT_ID: "" },
  });
  assert.equal(result.code, 2, `${result.stderr}\n${result.stdout}`);
  assert.equal(summary.failure_diagnostic, "identity_unresolved");
  assert.equal(summary.deployment_id, null);
  assert.equal(vercel.state.deploymentRequests, 1);
  assert.equal(vercel.state.checkRequests, 0);
  assert.equal(origin.state.mcpCalls.length, 0);
});

test("a disallowed deployment host or protocol fails as identity_unresolved", async (t) => {
  for (const deploymentUrl of ["https://evil.example.com", "http://ega-skills-abc.vercel.app"]) {
    const { result, summary, vercel } = await runVerifier(t, {
      env: { EGA_VERIFY_TARGET_DEPLOYMENT_ID: "", EGA_VERIFY_DEPLOYMENT_URL: deploymentUrl },
    });
    assert.equal(result.code, 2, `${deploymentUrl}: ${result.stderr}\n${result.stdout}`);
    assert.equal(summary.failure_diagnostic, "identity_unresolved", deploymentUrl);
    assert.equal(vercel.state.deploymentRequests, 0, deploymentUrl);
    assert.equal(vercel.state.checkRequests, 0, deploymentUrl);
  }
});

test("a project or source SHA mismatch fails as identity_unresolved", async (t) => {
  const wrongProject = await runVerifier(t, {
    vercelOptions: { aliasTarget: TARGET, projectId: "prj_other" },
    env: { EGA_VERIFY_TARGET_DEPLOYMENT_ID: "" },
  });
  assert.equal(wrongProject.result.code, 2);
  assert.equal(wrongProject.summary.failure_diagnostic, "identity_unresolved");
  assert.match(String(wrongProject.summary.reason), /expected prj_test/u);
  assert.equal(wrongProject.vercel.state.checkRequests, 0);

  const wrongSha = await runVerifier(t, {
    vercelOptions: { aliasTarget: TARGET, sha: "b".repeat(40) },
    env: { EGA_VERIFY_TARGET_DEPLOYMENT_ID: "", EGA_VERIFY_SOURCE_SHA: "a".repeat(40) },
  });
  assert.equal(wrongSha.result.code, 2);
  assert.equal(wrongSha.summary.failure_diagnostic, "identity_unresolved");
  assert.match(String(wrongSha.summary.reason), /expected a{40}/u);
  assert.equal(wrongSha.vercel.state.checkRequests, 0);
});

test("a malformed deployment payload fails as identity_unresolved", async (t) => {
  const { result, summary, vercel } = await runVerifier(t, {
    vercelOptions: { aliasTarget: TARGET, deploymentBody: { id: "not-a-deployment" } },
    env: { EGA_VERIFY_TARGET_DEPLOYMENT_ID: "" },
  });
  assert.equal(result.code, 2, `${result.stderr}\n${result.stdout}`);
  assert.equal(summary.failure_diagnostic, "identity_unresolved");
  assert.equal(vercel.state.checkRequests, 0);
});

test("transient 5xx deployment lookups retry a bounded number of times", async (t) => {
  const { result, summary, vercel } = await runVerifier(t, {
    vercelOptions: { aliasTarget: TARGET, deploymentStatus: 500 },
    env: { EGA_VERIFY_TARGET_DEPLOYMENT_ID: "" },
  });
  assert.equal(result.code, 2, `${result.stderr}\n${result.stdout}`);
  assert.equal(summary.failure_diagnostic, "identity_unresolved");
  assert.equal(vercel.state.deploymentRequests, 3);
  assert.equal(vercel.state.checkRequests, 0);
});

test("a failed ci-gate deployment check exits 3 immediately", async (t) => {
  const catalog = makeCatalog();
  const tokenPath = join(catalog.dir, "token.json");
  writeFileSync(tokenPath, JSON.stringify({ access_token: "test-token" }), { mode: 0o600 });
  const origin = startOrigin({ expectedDigest: digest("a"), versions: catalog.versions });
  const vercel = startVercel({
    aliasTarget: TARGET,
    checks: {
      [TARGET]: [{
        name: "GitHub CI gate",
        source: { externalCheckName: "ci-gate" },
        status: "completed",
        conclusion: "failed",
      }],
    },
  });
  t.after(async () => {
    await close(origin.server);
    await close(vercel.server);
    rmSync(catalog.dir, { recursive: true, force: true });
  });
  const originPort = await listen(origin.server);
  const vercelPort = await listen(vercel.server);
  const started = Date.now();
  const result = await runCli(await baseEnv({
    originPort,
    vercelPort,
    tokenPath,
    catalog,
    overrides: { EGA_VERIFY_TIMEOUT_MS: "20000" },
  }));
  assert.equal(result.code, 3, `${result.stderr}\n${result.stdout}`);
  assert.ok(Date.now() - started < 5_000);
});


test("ci-gate is classified only from the stable external check name", () => {
  const run = (status, conclusion) => [{
    name: "GitHub CI gate",
    source: { externalCheckName: "ci-gate" },
    status,
    conclusion,
  }];
  assert.equal(ciGateState([]).state, "failed");
  assert.equal(ciGateState([]).code, "missing_required_check");
  assert.equal(ciGateState(undefined).state, "failed");
  assert.equal(ciGateState(undefined).code, "malformed_payload");
  assert.equal(ciGateState(run("in_progress", null)).state, "pending");
  assert.equal(ciGateState(run("queued", null)).state, "pending");
  assert.equal(ciGateState(run("completed", "neutral")).state, "pending");
  assert.equal(ciGateState(run("completed", null)).state, "pending");
  assert.equal(ciGateState(run("completed", "succeeded")).state, "success");
  assert.equal(ciGateState(run("completed", "success")).state, "success");
  assert.equal(ciGateState(run("completed", "failure")).state, "failed");
  assert.equal(ciGateState(run("completed", "skipped")).state, "failed");
});

test("the display name alone never satisfies the ci-gate gate", () => {
  const unrelatedGreen = [{ name: "GitHub CI gate", status: "completed", conclusion: "succeeded" }];
  assert.equal(ciGateState(unrelatedGreen).state, "failed");
  assert.equal(ciGateState(unrelatedGreen).code, "missing_required_check");
  assert.equal(
    ciGateState([{ ...unrelatedGreen[0], source: { externalCheckName: "other-check" } }]).state,
    "failed",
  );
});

test("the real check-run payload passes only on source.externalCheckName and externalUrl", () => {
  const success = ciGateState([REAL_CHECK_RUN]);
  assert.equal(success.state, "success");
  assert.equal(success.url, REAL_CHECK_RUN.externalUrl);
  // "success" is the documented legacy/mock spelling of "succeeded".
  assert.equal(ciGateState([{ ...REAL_CHECK_RUN, conclusion: "success" }]).state, "success");
  for (const conclusion of ["failed", "failure", "timeout", "timed_out", "canceled", "cancelled", "skipped"]) {
    const state = ciGateState([{ ...REAL_CHECK_RUN, conclusion }]);
    assert.equal(state.state, "failed", conclusion);
    assert.equal(state.code, "check_failed", conclusion);
  }
  assert.equal(ciGateState([{ ...REAL_CHECK_RUN, status: "in_progress", conclusion: null }]).state, "pending");
  assert.equal(ciGateState([{ ...REAL_CHECK_RUN, status: "queued", conclusion: null }]).state, "pending");
  assert.equal(ciGateState([{ ...REAL_CHECK_RUN, conclusion: null }]).state, "pending");
  assert.equal(ciGateState([{ ...REAL_CHECK_RUN, source: { externalCheckName: "other-check" } }]).state, "failed");
  assert.equal(ciGateState([{ name: "GitHub CI gate", status: "completed", conclusion: "succeeded" }]).state, "failed");
  assert.equal(ciGateState({ runs: [REAL_CHECK_RUN] }).code, "malformed_payload");
});

test("readCiGateState reports API and payload errors as failures, never pending", async () => {
  const apiError = {
    readDeploymentChecks: async () => {
      const error = new Error("boom");
      error.status = 500;
      throw error;
    },
  };
  const apiState = await readCiGateState(apiError, TARGET);
  assert.equal(apiState.state, "failed");
  assert.equal(apiState.code, "api_error");

  const malformed = { readDeploymentChecks: async () => ({ runs: "nope" }) };
  const malformedState = await readCiGateState(malformed, TARGET);
  assert.equal(malformedState.state, "failed");
  assert.equal(malformedState.code, "malformed_payload");

  const emptyBody = { readDeploymentChecks: async () => ({}) };
  assert.equal((await readCiGateState(emptyBody, TARGET)).code, "malformed_payload");

  const unresolved = await readCiGateState(
    { readDeploymentChecks: async () => { throw new Error("must not be called"); } },
    null,
  );
  assert.equal(unresolved.state, "identity_unresolved");

  const auth = { readDeploymentChecks: async () => { throw new AuthError("unauthorized"); } };
  await assert.rejects(() => readCiGateState(auth, TARGET), /unauthorized/u);
});

test("a still-pending ci-gate reports pending after the bounded wait, not a CI failure", async (t) => {
  const catalog = makeCatalog();
  const tokenPath = join(catalog.dir, "token.json");
  writeFileSync(tokenPath, JSON.stringify({ access_token: "test-token" }), { mode: 0o600 });
  const origin = startOrigin({ expectedDigest: digest("a"), versions: catalog.versions });
  const vercel = startVercel({
    aliasTarget: OLD,
    checks: { [TARGET]: [{ name: "GitHub CI gate", source: { externalCheckName: "ci-gate" }, status: "in_progress", conclusion: null }] },
  });
  t.after(async () => {
    await close(origin.server);
    await close(vercel.server);
    rmSync(catalog.dir, { recursive: true, force: true });
  });
  const originPort = await listen(origin.server);
  const vercelPort = await listen(vercel.server);
  const result = await runCli(await baseEnv({
    originPort,
    vercelPort,
    tokenPath,
    catalog,
    overrides: { EGA_VERIFY_TIMEOUT_MS: "300" },
  }));
  assert.equal(result.code, 3, `${result.stderr}\n${result.stdout}`);
  const summary = parseSummary(result.stdout);
  assert.match(String(summary.reason), /still pending/i);
  assert.equal(summary.failure_diagnostic, "gate_pending");
  assert.ok(summary.checks.some((check) => check.name === "ci-gate" && check.state === "pending"));
});

test("a healthy canonical release with a missing ci-gate never returns green", async (t) => {
  const { result, summary, origin, vercel } = await runVerifier(t, {
    vercelOptions: { aliasTarget: TARGET, checks: {} },
  });
  assert.equal(result.code, 3, `${result.stderr}\n${result.stdout}`);
  assert.equal(summary.ok, false);
  assert.equal(summary.failure_diagnostic, "gate_failed");
  assert.ok(vercel.state.checkRequests >= 1);
  assert.equal(origin.state.mcpCalls.length, 0);
});

test("an unrelated green check named GitHub CI gate never satisfies ci-gate", async (t) => {
  const { result, summary, origin } = await runVerifier(t, {
    vercelOptions: {
      aliasTarget: TARGET,
      checks: { [TARGET]: [{ name: "GitHub CI gate", status: "completed", conclusion: "succeeded" }] },
    },
  });
  assert.equal(result.code, 3, `${result.stderr}\n${result.stdout}`);
  assert.equal(summary.failure_diagnostic, "gate_failed");
  assert.equal(origin.state.mcpCalls.length, 0);
});

test("a healthy canonical release with a pending ci-gate never returns green", async (t) => {
  const { result, summary, origin } = await runVerifier(t, {
    vercelOptions: {
      aliasTarget: TARGET,
      checks: { [TARGET]: [{ name: "GitHub CI gate", source: { externalCheckName: "ci-gate" }, status: "in_progress", conclusion: null }] },
    },
    env: { EGA_VERIFY_TIMEOUT_MS: "300" },
  });
  assert.equal(result.code, 3, `${result.stderr}\n${result.stdout}`);
  assert.equal(summary.ok, false);
  assert.equal(summary.failure_diagnostic, "gate_pending");
  assert.equal(origin.state.mcpCalls.length, 0);
});

test("a check-runs API error is a gate failure, never pending success", async (t) => {
  const { result, summary, origin } = await runVerifier(t, {
    vercelOptions: { aliasTarget: TARGET, checkStatus: 500 },
  });
  assert.equal(result.code, 3, `${result.stderr}\n${result.stdout}`);
  assert.equal(summary.failure_diagnostic, "gate_failed");
  assert.equal(origin.state.mcpCalls.length, 0);
});

test("pending ci-gate can settle and promote within the bounded wait", async (t) => {
  const catalog = makeCatalog();
  const tokenPath = join(catalog.dir, "token.json");
  writeFileSync(tokenPath, JSON.stringify({ access_token: "test-token" }), { mode: 0o600 });
  const origin = startOrigin({ expectedDigest: digest("a"), versions: catalog.versions });
  const vercel = startVercel({
    aliasTarget: OLD,
    checks: { [TARGET]: [{ name: "GitHub CI gate", source: { externalCheckName: "ci-gate" }, status: "in_progress", conclusion: null }] },
  });
  t.after(async () => {
    await close(origin.server);
    await close(vercel.server);
    rmSync(catalog.dir, { recursive: true, force: true });
  });
  const originPort = await listen(origin.server);
  const vercelPort = await listen(vercel.server);
  const settle = setTimeout(() => {
    vercel.state.checks[TARGET] = [{ name: "GitHub CI gate", source: { externalCheckName: "ci-gate" }, status: "completed", conclusion: "success" }];
    vercel.state.aliasTarget = TARGET;
  }, 250);
  try {
    const result = await runCli(await baseEnv({
      originPort,
      vercelPort,
      tokenPath,
      catalog,
      overrides: { EGA_VERIFY_TIMEOUT_MS: "5000", EGA_VERIFY_POLL_MS: "25" },
    }));
    assert.equal(result.code, 0, `${result.stderr}\n${result.stdout}`);
    const summary = parseSummary(result.stdout);
    assert.equal(summary.ok, true);
    assert.equal(summary.canonical_alias_target, TARGET);
  } finally {
    clearTimeout(settle);
  }
});

test("waitForCanonical keeps a genuine ci-gate failure blocking even when the alias is correct", async () => {
  const result = await waitForCanonical({
    expectedDigest: digest("a"),
    targetDeploymentId: TARGET,
    timeoutMs: 1000,
    pollMs: 1,
    readAlias: async () => TARGET,
    readReady: async () => ({ healthStatus: 200, readyStatus: 200, digest: digest("a") }),
    readCiGate: async () => ({ name: "ci-gate", state: "failed", code: "check_failed", detail: "failure", url: null }),
  });
  assert.equal(result.state, "gate_failed");
});

test("waitForCanonical returns identity_unresolved without polling an unresolved id", async () => {
  let aliasReads = 0;
  const result = await waitForCanonical({
    expectedDigest: digest("a"),
    targetDeploymentId: null,
    timeoutMs: 1000,
    pollMs: 1,
    readAlias: async () => {
      aliasReads += 1;
      return TARGET;
    },
    readReady: async () => ({ healthStatus: 200, readyStatus: 200, digest: digest("a") }),
    readCiGate: async () => ({ name: "ci-gate", state: "success", code: "passed", url: null }),
  });
  assert.equal(result.state, "identity_unresolved");
  assert.equal(aliasReads, 0);
});

test("waitForCanonical returns distinct diagnostics for each blocked state", async () => {
  const ready = async () => ({ healthStatus: 200, readyStatus: 200, digest: digest("a") });
  const greenGate = async () => ({ name: "ci-gate", state: "success", code: "passed", url: null });
  const base = {
    expectedDigest: digest("a"),
    targetDeploymentId: TARGET,
    timeoutMs: 5,
    pollMs: 1,
  };

  const pending = await waitForCanonical({
    ...base,
    readAlias: async () => TARGET,
    readReady: ready,
    readCiGate: async () => ({ name: "ci-gate", state: "pending", code: "pending", url: null }),
  });
  assert.equal(pending.state, "gate_pending");

  const aliasMismatch = await waitForCanonical({
    ...base,
    readAlias: async () => OLD,
    readReady: ready,
    readCiGate: greenGate,
  });
  assert.equal(aliasMismatch.state, "alias_mismatch");

  const digestMismatch = await waitForCanonical({
    ...base,
    readAlias: async () => TARGET,
    readReady: async () => ({ healthStatus: 200, readyStatus: 200, digest: digest("c") }),
    readCiGate: greenGate,
  });
  assert.equal(digestMismatch.state, "digest_mismatch");

  const unhealthy = await waitForCanonical({
    ...base,
    readAlias: async () => TARGET,
    readReady: async () => ({ healthStatus: 500, readyStatus: 200, digest: digest("a") }),
    readCiGate: greenGate,
  });
  assert.equal(unhealthy.state, "digest_mismatch");
});

test("a Vercel API 403 exits 2 as a credential failure, not a release failure", async (t) => {
  const { result, summary } = await runVerifier(t, {
    vercelOptions: { aliasTarget: TARGET, authFailure: true },
  });
  assert.equal(result.code, 2, result.stderr);
  assert.match(String(summary.reason), /authentication failed with status 403/);
  assert.equal(summary.failure_diagnostic, "identity_unresolved");
});

test("MCP authentication failure exits 2, not a skip", async (t) => {
  const catalog = makeCatalog();
  const tokenPath = join(catalog.dir, "token.json");
  writeFileSync(tokenPath, JSON.stringify({ access_token: "wrong-token" }), { mode: 0o600 });
  const origin = startOrigin({ expectedDigest: digest("a"), versions: catalog.versions, authFailure: true });
  const vercel = startVercel({ aliasTarget: TARGET });
  t.after(async () => {
    await close(origin.server);
    await close(vercel.server);
    rmSync(catalog.dir, { recursive: true, force: true });
  });
  const originPort = await listen(origin.server);
  const vercelPort = await listen(vercel.server);
  const result = await runCli(await baseEnv({
    originPort,
    vercelPort,
    tokenPath,
    catalog,
    overrides: { EGA_VERIFY_DEPLOYMENT_URL: "" },
  }));
  assert.equal(result.code, 2, result.stderr);
});

// --- direct verifyCatalog() coverage for the three catalog states ------------

function expectedEmpty(overrides = {}) {
  return { digest: digest("a"), snapshotRows: 0, skillVersions: {}, skills: [], ...overrides };
}

async function withMcp(originOptions, run) {
  const origin = startOrigin({ expectedDigest: digest("a"), versions: {}, ...originOptions });
  const port = await listen(origin.server);
  try {
    return await run(`http://127.0.0.1:${port}`, origin.state);
  } finally {
    await close(origin.server);
  }
}

function callVerify(origin, expected, overrides = {}) {
  return verifyCatalog({ origin, token: "test-token", expected, timeoutMs: 5_000, ...overrides });
}

async function assertRejectsWith(run, pattern) {
  let failure = null;
  try {
    await run();
  } catch (error) {
    failure = error;
  }
  assert.ok(failure, "expected verification to fail");
  assert.match(String(failure.message), pattern);
}

test("V1: empty manifest with an empty search verifies successfully", async () => {
  await withMcp({ searchResults: [] }, async (origin) => {
    const result = await callVerify(origin, expectedEmpty());
    assert.equal(result.inspected, 0);
    assert.equal(result.search_result_count, 0);
    assert.deepEqual(result.tstack, []);
    assert.ok(result.checks.some((check) => check.name === "search_empty" && check.ok));
  });
});

test("V2: empty manifest with an unexpected search result fails", async () => {
  await withMcp({ searchResults: [{ skill_id: "t3dotgg/skill-0" }] }, async (origin) => {
    await assertRejectsWith(() => callVerify(origin, expectedEmpty()), /expected exactly 0/u);
  });
});

test("V3: empty manifest with a missing MCP tool fails", async () => {
  await withMcp({ searchResults: [], tools: TOOL_NAMES.filter((name) => name !== "search") }, async (origin) => {
    await assertRejectsWith(() => callVerify(origin, expectedEmpty()), /expected exactly/u);
  });
});

test("V4: empty manifest with a mismatched release digest fails", async () => {
  await withMcp({ expectedDigest: digest("b"), searchResults: [] }, async (origin) => {
    await assertRejectsWith(() => callVerify(origin, expectedEmpty()), /release_digest/u);
  });
});

test("V5: empty manifest with authentication failure fails closed", async () => {
  await withMcp({ searchResults: [], authFailure: true }, async (origin) => {
    await assertRejectsWith(() => callVerify(origin, expectedEmpty()), /authentication failed/u);
  });
});

test("V6: empty release performs zero inspect or content operations", async () => {
  await withMcp({ searchResults: [] }, async (origin, state) => {
    await callVerify(origin, expectedEmpty());
    const calls = state.mcpCalls.map((body) => JSON.parse(body)).filter((body) => body.method === "tools/call");
    assert.deepEqual(calls.map((body) => body.params.name), ["search"]);
    assert.ok(origin);
  });
});

test("V7: one non-TStack skill with pinned content and discovery verifies", async () => {
  const versions = { "egawilldoit/first-skill": digest("1") };
  await withMcp({ versions, searchResults: [{ skill_id: "egawilldoit/first-skill" }] }, async (origin) => {
    const result = await callVerify(origin, expectedEmpty({ digest: digest("a"), snapshotRows: 1, skillVersions: versions, skills: Object.entries(versions) }));
    assert.equal(result.inspected, 1);
    assert.equal(result.tstack.length, 1);
    assert.equal(result.tstack[0].skill_id, "egawilldoit/first-skill");
    assert.ok(result.checks.some((check) => check.name === "released_get_content_l2" && check.ok));
  });
});

test("V8: one non-TStack skill with missing L2 content fails", async () => {
  const versions = { "egawilldoit/first-skill": digest("1") };
  await withMcp({ versions, searchResults: [{ skill_id: "egawilldoit/first-skill" }], failContent: true }, async (origin) => {
    await assertRejectsWith(
      () => callVerify(origin, expectedEmpty({ snapshotRows: 1, skillVersions: versions, skills: Object.entries(versions) })),
      /missing L2 content/u,
    );
  });
});

test("V9: populated 126-skill fixture still verifies directly", async () => {
  const catalog = makeCatalog();
  await withMcp({ versions: catalog.versions }, async (origin) => {
    const result = await callVerify(origin, {
      digest: digest("a"),
      snapshotRows: 126,
      skillVersions: catalog.versions,
      skills: catalog.skills,
    });
    assert.equal(result.inspected, 126);
    assert.equal(result.tstack.length, 9);
  });
});

test("V10: TStack content regression still verifies directly", async () => {
  const catalog = makeCatalog({ count: 1, tstackCount: 1 });
  await withMcp({ versions: catalog.versions, searchResults: [{ skill_id: "t3dotgg/skill-0" }] }, async (origin) => {
    const result = await callVerify(origin, {
      digest: digest("a"),
      snapshotRows: 1,
      skillVersions: catalog.versions,
      skills: catalog.skills,
    });
    assert.equal(result.tstack[0].skill_id, "t3dotgg/skill-0");
    assert.ok(result.checks.some((check) => check.name === "tstack_get_content_l2" && check.ok));
  });
});

test("V11: a failed empty promoted release exits 4 without recovery", async (t) => {
  const catalog = makeCatalog({ count: 0, tstackCount: 0 });
  const tokenPath = join(catalog.dir, "token.json");
  writeFileSync(tokenPath, JSON.stringify({ access_token: "test-token" }), { mode: 0o600 });
  const origin = startOrigin({ expectedDigest: digest("a"), versions: catalog.versions, searchResults: [{ skill_id: "t3dotgg/skill-0" }] });
  const vercel = startVercel({ aliasTarget: TARGET });
  t.after(async () => {
    await close(origin.server);
    await close(vercel.server);
    rmSync(catalog.dir, { recursive: true, force: true });
  });
  const originPort = await listen(origin.server);
  const vercelPort = await listen(vercel.server);
  const result = await runCli(await baseEnv({ originPort, vercelPort, tokenPath, catalog }));
  assert.equal(result.code, 4, `${result.stderr}\n${result.stdout}`);
  assert.equal(parseSummary(result.stdout).exit_code, 4);
});

test("V12: full verifier entrypoint verifies an authenticated zero-skill deployment with exit 0", async (t) => {
  const catalog = makeCatalog({ count: 0, tstackCount: 0 });
  const tokenPath = join(catalog.dir, "token.json");
  writeFileSync(tokenPath, JSON.stringify({ access_token: "test-token" }), { mode: 0o600 });
  const origin = startOrigin({ expectedDigest: digest("a"), versions: catalog.versions, searchResults: [] });
  const vercel = startVercel({ aliasTarget: TARGET });
  t.after(async () => {
    await close(origin.server);
    await close(vercel.server);
    rmSync(catalog.dir, { recursive: true, force: true });
  });
  const originPort = await listen(origin.server);
  const vercelPort = await listen(vercel.server);
  const result = await runCli(await baseEnv({ originPort, vercelPort, tokenPath, catalog }));
  assert.equal(result.code, 0, `${result.stderr}\n${result.stdout}`);
  const summary = parseSummary(result.stdout);
  assert.equal(summary.ok, true);
  assert.equal(summary.skill_count, 0);
  assert.equal(summary.inspected, 0);
  assert.equal(summary.search_result_count, 0);
  assert.deepEqual(summary.tstack, []);
  assert.ok(summary.checks.some((check) => check.name === "search_empty" && check.ok));
});
