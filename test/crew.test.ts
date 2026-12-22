import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { DoorknockConfig } from "../src/config.ts";
import { resultLine, runCrew, type Check, type CrewResult, type Fix } from "../src/crew.ts";
import type { Ask, Diagnosis } from "../src/diagnose.ts";
import type { RunLog } from "../src/log.ts";
import type { RepairResult } from "../src/repair.ts";
import type { Clone, RepoCheck, StepReport } from "../src/scout.ts";
import type { Target } from "../src/targets.ts";

const PR_URL = "https://github.com/owner/name/pull/12";
const TARGET: Target = { repo: "owner/name", pushedAt: "2024-01-01T00:00:00Z", pullRequestAllowed: true };

const CONFIG: DoorknockConfig = {
  owner: "big14way",
  model: "accounts/fireworks/models/glm-5p3",
  skip: [],
  pullRequestsOnlyIfPushedBefore: "2026-09-01",
  alsoAllowPullRequests: [],
  neverPullRequest: [],
  maxRepairAttempts: 2
};

const DIAGNOSIS: Diagnosis = {
  cause: "the test expects a value the code no longer returns",
  kind: "code",
  repairable: true,
  brief: "update the expected value in src/calc.test.ts"
};

const report = (name: string, ok: boolean): StepReport => ({
  name,
  command: "npm",
  ok,
  exitCode: ok ? 0 : 1,
  seconds: 1.2,
  timedOut: false,
  head: ok ? "3 passing" : "AssertionError: expected 3 to equal 4",
  tail: ok ? "3 passing" : "AssertionError: expected 3 to equal 4"
});

const worksCheck = (): RepoCheck => ({
  repo: TARGET.repo,
  projectDir: null,
  manager: null,
  status: "works",
  steps: [report("install", true), report("test", true)]
});

const brokenCheck = (): RepoCheck => ({
  repo: TARGET.repo,
  projectDir: null,
  manager: "npm",
  status: "broken",
  steps: [report("install", true), report("test", false)]
});

/** A broken check whose failing step carries a mark the fixed rules know. */
const ruleCheck = (): RepoCheck => ({
  repo: TARGET.repo,
  projectDir: null,
  manager: "npm",
  status: "broken",
  steps: [report("install", true), { ...report("install", false), tail: "YN0028 the lockfile would be modified by this install" }]
});

const repaired = (): RepairResult => ({
  repo: TARGET.repo,
  outcome: "pull-request",
  attempts: 1,
  tirion: { runs: 1, inputTokens: 100, outputTokens: 20, costUsd: 0.02 },
  pullRequestUrl: PR_URL,
  pullRequestNumber: 12,
  gate: {
    ok: true,
    status: "passed",
    detail: "every quality gate condition passed",
    url: "https://sonar.example.test/dashboard?id=big14way_name&pullRequest=crew-broken",
    verdictUrl: "https://sonar.example.test/api/qualitygates/project_status?projectKey=big14way_name&pullRequest=crew-broken",
    conditions: [],
    issues: []
  }
});

/** A scout that answers from a script, repeating the last answer; counts its calls. */
const scriptedCheck = (checks: RepoCheck[]): { check: Check; calls: () => number } => {
  let calls = 0;
  let next = 0;
  const check: Check = async () => {
    calls += 1;
    const answer = checks[Math.min(next, checks.length - 1)];
    next += 1;
    return answer;
  };
  return { check, calls: (): number => calls };
};

/** A sleep that records the waits instead of waiting. */
const recordingSleep = (): { sleep: (ms: number) => Promise<void>; waits: number[] } => {
  const waits: number[] = [];
  return { sleep: async (ms: number): Promise<void> => { waits.push(ms); }, waits };
};

/** A run log that records its events in memory. */
const recordingLog = (): { log: RunLog; events: { kind: string; message: string; data: unknown }[] } => {
  const events: { kind: string; message: string; data: unknown }[] = [];
  const log: RunLog = {
    event: (kind: string, message: string, data: unknown = null): void => {
      events.push({ kind, message, data });
    }
  };
  return { log, events };
};

/** Run the crew with OMEGA_HOME kept inside `dir`. */
const crewIn = async <T>(dir: string, body: () => Promise<T>): Promise<T> => {
  const prior = process.env.OMEGA_HOME;
  process.env.OMEGA_HOME = dir;
  try {
    return await body();
  } finally {
    if (prior === undefined) delete process.env.OMEGA_HOME;
    else process.env.OMEGA_HOME = prior;
  }
};

test("a repository that works is checked once, and no other step does anything", async () => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-crew-"));
  try {
    const check = scriptedCheck([worksCheck()]);
    const ask: Ask = async (): Promise<string> => { throw new Error("the diagnoser must not be asked"); };
    const fix: Fix = async (): Promise<RepairResult> => { throw new Error("the fixer must not run"); };
    const { log, events } = recordingLog();
    const { sleep, waits } = recordingSleep();

    const result = await crewIn(join(dir, "omega-home"), async () => runCrew({
      runId: "crew-works",
      target: TARGET,
      config: CONFIG,
      stateDir: join(dir, "state"),
      log,
      check: check.check,
      ask,
      fix,
      sleep: sleep
    }));

    assert.equal(result.status, "works");
    assert.equal(result.outcome, "no-repair");
    assert.equal(result.cause, null);
    assert.equal(result.pullRequestUrl, null);
    assert.deepEqual(result.tirion, { runs: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 });
    assert.equal(check.calls(), 1, "the repository is checked once");
    assert.deepEqual(waits, [], "no retry wait happens");
    assert.ok(result.seconds >= 0, "the seconds are a number");
    const results = events.filter((item) => item.kind === "result");
    assert.equal(results.length, 1, "exactly one result event");
    assert.equal((results[0].data as CrewResult).repo, TARGET.repo);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a repository broken twice is diagnosed and repaired, and the result carries the whole night", async () => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-crew-"));
  try {
    const check = scriptedCheck([brokenCheck(), brokenCheck()]);
    const ask: Ask = async (): Promise<string> => JSON.stringify(DIAGNOSIS);
    const fix: Fix = async (): Promise<RepairResult> => repaired();
    const { log, events } = recordingLog();
    const { sleep, waits } = recordingSleep();

    const result = await crewIn(join(dir, "omega-home"), async () => runCrew({
      runId: "crew-broken",
      target: TARGET,
      config: CONFIG,
      stateDir: join(dir, "state"),
      log,
      check: check.check,
      ask,
      fix,
      sleep
    }));

    assert.equal(result.status, "broken");
    assert.equal(result.cause, DIAGNOSIS.cause);
    assert.equal(result.kind, "code");
    assert.equal(result.outcome, "pull-request");
    assert.equal(result.pullRequestUrl, PR_URL);
    assert.equal(result.pullRequestNumber, 12);
    assert.equal(result.gate?.status, "passed");
    assert.equal(result.failedOnce, false);
    assert.deepEqual(result.tirion, { runs: 1, inputTokens: 100, outputTokens: 20, costUsd: 0.02 });
    assert.equal(check.calls(), 2, "a failure is checked twice");
    assert.deepEqual(waits, [120_000], "the scout waits two minutes between the checks");
    assert.ok(
      events.some((item) => item.kind === "result" && item.message === "owner/name broken, repaired"),
      "the result line says the repository was repaired"
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failure that happens once and passes on the second try is not broken", async () => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-crew-"));
  try {
    const check = scriptedCheck([brokenCheck(), worksCheck()]);
    const ask: Ask = async (): Promise<string> => { throw new Error("the diagnoser must not be asked"); };
    const fix: Fix = async (): Promise<RepairResult> => { throw new Error("the fixer must not run"); };
    const { log, events } = recordingLog();
    const { sleep } = recordingSleep();

    const result = await crewIn(join(dir, "omega-home"), async () => runCrew({
      runId: "crew-flaky",
      target: TARGET,
      config: CONFIG,
      stateDir: join(dir, "state"),
      log,
      check: check.check,
      ask,
      fix,
      sleep
    }));

    assert.equal(result.status, "works");
    assert.equal(result.failedOnce, true);
    assert.equal(result.outcome, "no-repair");
    assert.ok(
      events.some((item) => item.kind === "scout" && item.message === "owner/name failed once, passed on the second try"),
      "the near miss is logged"
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a break the diagnosis says is not repairable is left alone", async () => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-crew-"));
  try {
    const check = scriptedCheck([brokenCheck(), brokenCheck()]);
    const ask: Ask = async (): Promise<string> =>
      JSON.stringify({ ...DIAGNOSIS, cause: "the build needs an API key", kind: "secret-needed", repairable: false });
    const fix: Fix = async (): Promise<RepairResult> => { throw new Error("the fixer must not run"); };
    const { log } = recordingLog();
    const { sleep } = recordingSleep();

    const result = await crewIn(join(dir, "omega-home"), async () => runCrew({
      runId: "crew-secret",
      target: TARGET,
      config: CONFIG,
      stateDir: join(dir, "state"),
      log,
      check: check.check,
      ask,
      fix,
      sleep
    }));

    assert.equal(result.status, "broken");
    assert.equal(result.cause, "the build needs an API key");
    assert.equal(result.kind, "secret-needed");
    assert.equal(result.outcome, "no-repair");
    assert.equal(result.pullRequestUrl, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a checkOnly crew re-checks a broken repository but never repairs it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-crew-"));
  try {
    const check = scriptedCheck([brokenCheck(), brokenCheck()]);
    const ask: Ask = async (): Promise<string> => JSON.stringify(DIAGNOSIS);
    const fix: Fix = async (): Promise<RepairResult> => { throw new Error("the fixer must not run in a check-only pass"); };
    const { log } = recordingLog();
    const { sleep } = recordingSleep();

    const result = await crewIn(join(dir, "omega-home"), async () => runCrew({
      runId: "crew-checkonly",
      target: TARGET,
      config: CONFIG,
      stateDir: join(dir, "state"),
      log,
      check: check.check,
      ask,
      fix,
      sleep,
      checkOnly: true
    }));

    assert.equal(result.status, "broken");
    assert.equal(result.cause, DIAGNOSIS.cause, "the diagnoser still runs");
    assert.equal(result.outcome, "no-repair");
    assert.deepEqual(result.tirion, { runs: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 });
    assert.equal(check.calls(), 2, "the repository is still checked twice");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a noPullRequests crew passes the mode on to the fixer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-crew-"));
  try {
    const seen: boolean[] = [];
    const fix: Fix = async (request) => {
      seen.push(request.noPullRequests === true);
      return repaired();
    };
    const { log } = recordingLog();
    const { sleep } = recordingSleep();

    const result = await crewIn(join(dir, "omega-home"), async () => runCrew({
      runId: "crew-nopr",
      target: TARGET,
      config: CONFIG,
      stateDir: join(dir, "state"),
      log,
      check: scriptedCheck([brokenCheck(), brokenCheck()]).check,
      ask: async (): Promise<string> => JSON.stringify(DIAGNOSIS),
      fix,
      sleep,
      noPullRequests: true
    }));

    assert.equal(result.outcome, "pull-request");
    assert.deepEqual(seen, [true], "the fixer is told that no pull request may open");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a checks-only crew clones the way it is told and diagnoses with the fixed rules only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-crew-"));
  try {
    const clones: (Clone | undefined)[] = [];
    const check: Check = async (request) => {
      clones.push(request.clone);
      return ruleCheck();
    };
    const ask: Ask = async (): Promise<string> => { throw new Error("no Omega agent may be asked in a checks-only night"); };
    const fix: Fix = async (): Promise<RepairResult> => { throw new Error("the fixer must not run in a checks-only night"); };
    const clone: Clone = async (): Promise<void> => {};
    const { log, events } = recordingLog();
    const { sleep } = recordingSleep();

    const result = await crewIn(join(dir, "omega-home"), async () => runCrew({
      runId: "crew-rules",
      target: TARGET,
      config: CONFIG,
      stateDir: join(dir, "state"),
      log,
      check,
      ask,
      fix,
      sleep,
      clone,
      checkOnly: true,
      rulesOnly: true
    }));

    assert.equal(result.status, "broken");
    assert.equal(
      result.cause,
      "yarn.lock is out of sync with package.json, so Yarn refuses to install because the lockfile would have been modified by this install, which is explicitly forbidden.",
      "the fixed rule names the break"
    );
    assert.equal(result.outcome, "no-repair");
    assert.deepEqual(result.tirion, { runs: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 });
    assert.ok(clones.length > 0 && clones.every((passed) => passed === clone), "the scout clones the way the night asked");
    assert.ok(
      events.some((item) => item.kind === "result" && item.message === "owner/name broken, not repaired"),
      "the result line says what happened"
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a checks-only crew says not diagnosed when no fixed rule applies", async () => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-crew-"));
  try {
    const ask: Ask = async (): Promise<string> => { throw new Error("no Omega agent may be asked in a checks-only night"); };
    const fix: Fix = async (): Promise<RepairResult> => { throw new Error("the fixer must not run in a checks-only night"); };
    const { log } = recordingLog();
    const { sleep } = recordingSleep();

    const result = await crewIn(join(dir, "omega-home"), async () => runCrew({
      runId: "crew-notdiagnosed",
      target: TARGET,
      config: CONFIG,
      stateDir: join(dir, "state"),
      log,
      check: scriptedCheck([brokenCheck(), brokenCheck()]).check,
      ask,
      fix,
      sleep,
      checkOnly: true,
      rulesOnly: true
    }));

    assert.equal(result.status, "broken");
    assert.equal(result.cause, "not diagnosed (checks only)");
    assert.equal(result.kind, "checker");
    assert.equal(result.outcome, "no-repair");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the result line says what became of a broken repository, and leaves the other statuses alone", () => {
  const over = (fields: Partial<CrewResult>): CrewResult => ({
    repo: TARGET.repo,
    status: "broken",
    cause: null,
    kind: null,
    outcome: "no-repair",
    reason: null,
    pullRequestUrl: null,
    pullRequestNumber: null,
    patchPath: null,
    gate: null,
    failedOnce: false,
    seconds: 1,
    tirion: { runs: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
    ...fields
  });
  assert.equal(resultLine(over({ outcome: "pull-request" })), "owner/name broken, repaired");
  assert.equal(resultLine(over({ outcome: "patch-only" })), "owner/name broken, repaired");
  assert.equal(resultLine(over({ outcome: "refused" })), "owner/name broken, repair refused by SonarQube");
  assert.equal(resultLine(over({ outcome: "not-repaired" })), "owner/name broken, not repaired");
  assert.equal(resultLine(over({ status: "works" })), "owner/name works");
  assert.equal(resultLine(over({ status: "nothing-to-run" })), "owner/name nothing-to-run");
  assert.equal(resultLine(over({ status: "tool-missing" })), "owner/name tool-missing");
});

test("a broken repository that gets no repair leaves no clone behind", async () => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-crew-"));
  try {
    const work = join(dir, "work");
    mkdirSync(join(work, "name"), { recursive: true });
    const ask: Ask = async (): Promise<string> =>
      JSON.stringify({ ...DIAGNOSIS, cause: "the build needs an API key", kind: "secret-needed", repairable: false });
    const fix: Fix = async (): Promise<RepairResult> => { throw new Error("the fixer must not run"); };
    const { log } = recordingLog();
    const { sleep } = recordingSleep();

    const result = await crewIn(join(dir, "omega-home"), async () => runCrew({
      runId: "crew-kept",
      target: TARGET,
      config: CONFIG,
      workDir: work,
      stateDir: join(dir, "state"),
      log,
      check: scriptedCheck([brokenCheck(), brokenCheck()]).check,
      ask,
      fix,
      sleep
    }));

    assert.equal(result.status, "broken");
    assert.equal(result.outcome, "no-repair");
    assert.equal(existsSync(join(work, "name")), false, "the crew deletes the repository's folder when it is finished");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a step that failed on a full disk is neither diagnosed nor repaired, and says why", async () => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-crew-"));
  try {
    const full = (): RepoCheck => ({
      repo: TARGET.repo,
      projectDir: null,
      manager: "npm",
      status: "tool-missing",
      steps: [report("install", false)],
      diskFull: true
    });
    const ask: Ask = async (): Promise<string> => { throw new Error("the diagnoser must not be asked"); };
    const fix: Fix = async (): Promise<RepairResult> => { throw new Error("the fixer must not run"); };
    const { log } = recordingLog();
    const { sleep } = recordingSleep();

    const result = await crewIn(join(dir, "omega-home"), async () => runCrew({
      runId: "crew-disk",
      target: TARGET,
      config: CONFIG,
      stateDir: join(dir, "state"),
      log,
      check: scriptedCheck([full()]).check,
      ask,
      fix,
      sleep
    }));

    assert.equal(result.status, "tool-missing");
    assert.equal(result.cause, null);
    assert.equal(result.reason, "this machine's disk was full");
    assert.equal(result.outcome, "no-repair");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a crew workflow that does not complete names the failing step and its error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-crew-"));
  try {
    const check: Check = async (): Promise<RepoCheck> => { throw new Error("the clone command failed"); };
    const { log } = recordingLog();
    const { sleep } = recordingSleep();

    await assert.rejects(crewIn(join(dir, "omega-home"), async () => runCrew({
      runId: "crew-failed",
      target: TARGET,
      config: CONFIG,
      stateDir: join(dir, "state"),
      log,
      check,
      ask: async (): Promise<string> => JSON.stringify(DIAGNOSIS),
      fix: async (): Promise<RepairResult> => repaired(),
      sleep
    })), /the crew workflow for owner\/name ended failed at step scout/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("killing the crew during the fixer and restarting does not repeat the finished steps", { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-crew-resume-"));
  const child = fileURLToPath(new URL("./crew-child.ts", import.meta.url));
  try {
    const first = startCrewChild(child, dir, "crew-crash");
    const firstExit = exitOf(first.child);
    assert.equal(
      await waitForEvent(dir, "crew-crash", (event) => event.kind === "child", 30_000),
      true,
      "the fixer never started, so there was nothing to kill"
    );
    first.child.kill("SIGKILL");
    assert.deepEqual(await firstExit, { code: null, signal: "SIGKILL" });

    const second = startCrewChild(child, dir, "crew-crash");
    assert.deepEqual(await exitOf(second.child), { code: 0, signal: null }, "the restarted crew finished");

    assert.equal(lines(dir, "checks.txt"), 2, "the scout's tool is not called a second time");
    assert.equal(lines(dir, "diagnoses.txt"), 1, "the diagnoser's tool is not called a second time");
    assert.equal(lines(dir, "fixes.txt"), 2, "the fixer was in flight when killed, so it ran again");
    const result = readEvents(dir, "crew-crash").find((event) => event.kind === "result");
    assert.ok(result, "the reporter wrote the result event");
    assert.equal((result?.data as CrewResult).outcome, "not-repaired");

    assert.equal(
      first.stderr().includes("OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT"),
      false,
      "the durable tool journal is in use, so the warning is gone"
    );
    assert.equal(second.stderr().includes("OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT"), false, "nor after the restart");
    assert.ok(existsSync(join(dir, "state", "tool-journal.json")), "the journal is file-backed under the state folder");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** The crew child, with its stderr collected so a test can read warnings back. */
const startCrewChild = (script: string, dir: string, runId: string): { child: ChildProcess; stderr: () => string } => {
  const child = spawn(process.execPath, [
    script, runId, "owner/name",
    join(dir, "runs"), join(dir, "state"), join(dir, "calls"), join(dir, "omega-home")
  ], { cwd: dir, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer): void => {
    stderr += chunk.toString();
  });
  return { child, stderr: (): string => stderr };
};

const exitOf = (child: ChildProcess): Promise<{ code: number | null; signal: string | null }> =>
  new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });

type ChildEvent = { kind: string; message: string; data: unknown };

const readEvents = (dir: string, runId: string): ChildEvent[] => {
  try {
    return readFileSync(join(dir, "runs", runId, "events.jsonl"), "utf8")
      .split(/\r?\n/)
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as ChildEvent);
  } catch {
    return [];
  }
};

const waitForEvent = async (
  dir: string,
  runId: string,
  matches: (event: ChildEvent) => boolean,
  timeoutMs: number
): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (readEvents(dir, runId).some(matches)) return true;
    await new Promise((resolve) => { setTimeout(resolve, 25); });
  }
  return false;
};

const lines = (dir: string, file: string): number =>
  existsSync(join(dir, "calls", file)) ? readFileSync(join(dir, "calls", file), "utf8").split("\n").filter(Boolean).length : 0;
