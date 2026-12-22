import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gateLine, sonarGate, type Gate, type GateInput, type GateResult, type Scanner } from "../src/gate.ts";
import type { CommandRequest, CommandRunner } from "../src/github.ts";
import type { SonarFetch } from "../src/sonar.ts";

process.env.SONAR_TOKEN = "test-token";
process.env.SONAR_HOST_URL = "https://sonar.example.test";

const INPUT: GateInput = {
  repo: "big14way/name",
  dir: "/work/name",
  branch: "doorknock/night-1",
  baseSha: "abc123",
  defaultBranch: "main",
  pullRequestKey: "night-1"
};

const DASHBOARD = "https://sonar.example.test/dashboard?id=big14way_name&pullRequest=night-1";
const VERDICT_URL = "https://sonar.example.test/api/qualitygates/project_status?projectKey=big14way_name&pullRequest=night-1";

/** A gate result with every field, so the line tests stay short. */
const gateWith = (over: Partial<GateResult>): GateResult => ({
  ok: true,
  status: "passed",
  detail: "",
  url: DASHBOARD,
  verdictUrl: VERDICT_URL,
  conditions: [],
  issues: [],
  ...over
});
const SCAN_ARGS = [
  "-Dsonar.organization=big14way",
  "-Dsonar.projectKey=big14way_name",
  "-Dsonar.host.url=https://sonar.example.test",
  "-Dsonar.sources=.",
  "-Dsonar.exclusions=**/node_modules/**,**/dist/**,**/build/**,**/.next/**,**/coverage/**"
];

/** A scanner binary placeholder, so the gate's installed check passes. */
const scannerFile = (() => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-gate-"));
  const file = join(dir, "sonar-scanner-npm");
  writeFileSync(file, "#!/bin/sh\n");
  return file;
})();

/** The server that knows the project, has a baseline, and passes the gate. */
const passingServer = (url: URL): unknown => {
  if (url.pathname === "/api/projects/search") return { components: [{ key: "big14way_name" }] };
  if (url.pathname === "/api/project_analyses/search") return { analyses: [{}] };
  if (url.pathname === "/api/ce/task") return { task: { status: "SUCCESS" } };
  if (url.pathname === "/api/qualitygates/project_status") {
    return { projectStatus: { status: "OK", conditions: [] } };
  }
  return {};
};

/** Everything one gate test needs, all faked: the HTTP calls, the scanner, git and the clock. */
const gateKit = (
  handle: (url: URL) => unknown,
  options: { scanOutput?: string; scannerPath?: string } = {}
): {
  gate: Gate;
  requests: { url: string; method?: string; body?: string; headers: Record<string, string> }[];
  scans: { command: string; cwd: string; args: string[]; env: Record<string, string> }[];
  gitCommands: CommandRequest[];
  sleeps: number[];
} => {
  const requests: { url: string; method?: string; body?: string; headers: Record<string, string> }[] = [];
  const fetchImpl: SonarFetch = async (url, init) => {
    requests.push({ url, method: init.method, body: init.body, headers: init.headers });
    return { ok: true, status: 200, json: async () => handle(new URL(url)) };
  };
  const scans: { command: string; cwd: string; args: string[]; env: Record<string, string> }[] = [];
  const scan: Scanner = async (request) => {
    scans.push(request);
    return { exitCode: 0, output: options.scanOutput ?? "INFO: task submitted, api/ce/task?id=task-1", started: true, timedOut: false };
  };
  const gitCommands: CommandRequest[] = [];
  const git: CommandRunner = async (request) => {
    gitCommands.push(request);
    return "";
  };
  const sleeps: number[] = [];
  const gate = sonarGate({
    organization: "big14way",
    fetchImpl,
    scan,
    git,
    scannerPath: options.scannerPath ?? scannerFile,
    env: (): Record<string, string | undefined> => ({
      SONAR_TOKEN: "test-token",
      SONAR_HOST_URL: "https://sonar.example.test"
    }),
    sleep: async (ms) => { sleeps.push(ms); }
  });
  return { gate, requests, scans, gitCommands, sleeps };
};

test("a passing gate scans the repair as a pull request and reports passed", async () => {
  const kit = gateKit(passingServer);
  const result = await kit.gate(INPUT);

  assert.equal(result.ok, true);
  assert.equal(result.status, "passed");
  assert.equal(result.detail, "every quality gate condition passed");
  assert.equal(result.url, DASHBOARD);
  assert.equal(result.verdictUrl, VERDICT_URL);
  assert.deepEqual(result.conditions, []);
  assert.deepEqual(result.issues, []);
  assert.deepEqual(kit.sleeps, [], "a finished task needs no polling wait");

  const scan = kit.scans[0];
  assert.equal(scan.cwd, "/work/name", "the repair is scanned in its clone");
  assert.equal(scan.env.SONAR_TOKEN, "test-token", "the token travels in the environment");
  assert.equal(scan.args.some((arg) => arg.includes("test-token")), false, "the token never appears in an argument");
  assert.deepEqual(scan.args, [
    ...SCAN_ARGS,
    "-Dsonar.pullrequest.key=night-1",
    "-Dsonar.pullrequest.branch=doorknock/night-1",
    "-Dsonar.pullrequest.base=main"
  ]);
  assert.equal(kit.gitCommands.length, 0, "no worktree is needed when the project has an analysis");
  assert.ok(
    kit.requests.every((request) => request.headers.Authorization === "Bearer test-token"),
    "every request carries the bearer token"
  );
});

test("an unknown project is created public before the scan", async () => {
  const kit = gateKit((url) => (url.pathname === "/api/projects/search" ? { components: [] } : passingServer(url)));
  const result = await kit.gate(INPUT);

  assert.equal(result.status, "passed");
  const created = kit.requests.find((request) => request.method === "POST");
  assert.ok(created, "the project is created");
  assert.match(created.url, /\/api\/projects\/create$/);
  assert.equal(created.body, "organization=big14way&project=big14way_name&name=name&visibility=public");
});

test("a project with no analysis gets its base commit scanned from a worktree first", async () => {
  const kit = gateKit((url) =>
    url.pathname === "/api/project_analyses/search" ? { analyses: [] } : passingServer(url)
  );
  const result = await kit.gate(INPUT);

  assert.equal(result.status, "passed");
  assert.equal(kit.scans.length, 2, "the base is scanned, then the repair");
  assert.equal(
    kit.scans[0].args.some((arg) => arg.startsWith("-Dsonar.pullrequest")),
    false,
    "the base scan carries no pull request options"
  );
  assert.equal(kit.scans[1].args.includes("-Dsonar.pullrequest.key=night-1"), true);

  const added = kit.gitCommands.find((request) => request.args[0] === "worktree" && request.args[1] === "add");
  assert.ok(added, "the base commit is checked out in a worktree");
  assert.equal(added.args.includes("--detach"), true);
  assert.equal(added.args.includes("abc123"), true);
  assert.equal(added.cwd, "/work/name", "the worktree is created inside the clone");
  assert.equal(kit.scans[0].cwd, added.args[3], "the base scan runs in the worktree folder");
  assert.ok(
    kit.gitCommands.some((request) => request.args[0] === "worktree" && request.args[1] === "remove"),
    "the worktree is removed again"
  );
});

test("an ERROR verdict fails with the failing conditions and the pull request's issues", async () => {
  const kit = gateKit((url) => {
    if (url.pathname === "/api/qualitygates/project_status") {
      return {
        projectStatus: {
          status: "ERROR",
          conditions: [
            { status: "ERROR", metricKey: "coverage", actualValue: "12.5", errorThreshold: "80" },
            { status: "OK", metricKey: "new_security_rating" }
          ]
        }
      };
    }
    if (url.pathname === "/api/issues/search") {
      return {
        issues: [{
          key: "i1",
          rule: "typescript:S123",
          severity: "MAJOR",
          status: "OPEN",
          component: "big14way_name:src/a.ts",
          line: 5,
          message: "do not use console.log"
        }]
      };
    }
    return passingServer(url);
  });
  const result = await kit.gate(INPUT);

  assert.equal(result.ok, false);
  assert.equal(result.status, "failed");
  assert.equal(result.detail, "the quality gate refused this change");
  assert.equal(result.url, DASHBOARD);
  assert.equal(result.verdictUrl, VERDICT_URL);
  assert.deepEqual(result.conditions, [{ metricKey: "coverage", actualValue: "12.5", errorThreshold: "80" }]);
  assert.deepEqual(result.issues, [
    { rule: "typescript:S123", file: "src/a.ts", line: 5, message: "do not use console.log" }
  ]);
  const issuesCall = kit.requests.find((request) => request.url.includes("/api/issues/search"));
  assert.match(issuesCall?.url ?? "", /componentKeys=big14way_name/);
  assert.match(issuesCall?.url ?? "", /pullRequest=night-1/);
  assert.match(issuesCall?.url ?? "", /resolved=false/);
  assert.match(issuesCall?.url ?? "", /ps=10/);
});

test("a task that fails on the server makes the gate unavailable", async () => {
  const kit = gateKit((url) => (url.pathname === "/api/ce/task" ? { task: { status: "FAILED" } } : passingServer(url)));
  const result = await kit.gate(INPUT);

  assert.equal(result.ok, false);
  assert.equal(result.status, "unavailable");
  assert.equal(result.detail, "the SonarQube task ended FAILED");
});

test("a task that never finishes times out after four minutes of polling", async () => {
  const kit = gateKit((url) => (url.pathname === "/api/ce/task" ? { task: { status: "PENDING" } } : passingServer(url)));
  const result = await kit.gate(INPUT);

  assert.equal(result.status, "unavailable");
  assert.equal(result.detail, "the SonarQube task did not finish in time");
  assert.equal(kit.sleeps.length, 48, "one poll every five seconds for four minutes");
  assert.ok(kit.sleeps.every((ms) => ms === 5_000));
});

test("without an organization or a token the gate is not configured", async () => {
  const noOrganization = sonarGate({
    env: (): Record<string, string | undefined> => ({ SONAR_TOKEN: "test-token" })
  });
  const noToken = sonarGate({
    organization: "big14way",
    env: (): Record<string, string | undefined> => ({ SONAR_HOST_URL: "https://sonar.example.test" })
  });
  for (const gate of [noOrganization, noToken]) {
    const result = await gate(INPUT);
    assert.equal(result.ok, true);
    assert.equal(result.status, "not-configured");
    assert.equal(result.detail, "no SonarQube organization or token is configured");
    assert.equal(result.url, "");
    assert.equal(result.verdictUrl, "");
  }
});

test("a missing scanner binary makes the gate unavailable, never an exception", async () => {
  const kit = gateKit(passingServer, { scannerPath: "/nowhere/sonar-scanner-npm" });
  const result = await kit.gate(INPUT);

  assert.equal(result.status, "unavailable");
  assert.match(result.detail, /is not installed/);
  assert.deepEqual(kit.scans, [], "nothing is spawned");
});

test("an HTTP error makes the gate unavailable with the reason", async () => {
  const fetchImpl: SonarFetch = async () => ({ ok: false, status: 500, json: async () => ({}) });
  const gate = sonarGate({
    organization: "big14way",
    fetchImpl,
    scannerPath: scannerFile,
    env: (): Record<string, string | undefined> => ({
      SONAR_TOKEN: "test-token",
      SONAR_HOST_URL: "https://sonar.example.test"
    })
  });
  const result = await gate(INPUT);

  assert.equal(result.status, "unavailable");
  assert.equal(result.detail, "SonarQube request to /api/projects/search failed with HTTP 500");
});

test("gateLine shows both links for a verdict, plain words otherwise", () => {
  assert.equal(
    gateLine(gateWith({ status: "passed" })),
    `SonarQube quality gate: passed (verdict: ${VERDICT_URL}, analysis: ${DASHBOARD})`
  );
  assert.equal(
    gateLine(gateWith({ ok: false, status: "failed" })),
    `SonarQube quality gate: refused (verdict: ${VERDICT_URL}, analysis: ${DASHBOARD})`
  );
  assert.equal(gateLine(gateWith({ status: "unavailable", url: "", verdictUrl: "" })), "SonarQube: unavailable");
  assert.equal(gateLine(gateWith({ status: "not-configured", url: "", verdictUrl: "" })), "SonarQube: not configured");
});

test("a scanner that reports no task id makes the gate unavailable", async () => {
  const kit = gateKit(passingServer, { scanOutput: "INFO: scan finished with no task" });
  const result = await kit.gate(INPUT);

  assert.equal(result.status, "unavailable");
  assert.equal(result.detail, "the scanner reported no task id");
});
