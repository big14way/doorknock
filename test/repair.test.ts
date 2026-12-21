import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { DoorknockConfig } from "../src/config.ts";
import type { Diagnosis } from "../src/diagnose.ts";
import { noGate, type Gate, type GateInput, type GateResult } from "../src/gate.ts";
import type { RunLog } from "../src/log.ts";
import { repairRepo, type CheckAgain, type RepairRequest, type TirionRunner, type Verification } from "../src/repair.ts";
import type { RepoCheck } from "../src/scout.ts";
import type { Target } from "../src/targets.ts";
import type { CommandRequest, CommandRunner } from "../src/github.ts";
import type { TirionResult } from "../src/tirion.ts";

const PR_URL = "https://github.com/owner/name/pull/7";
const PATCH = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n";
const DIAGNOSIS: Diagnosis = {
  cause: "the test expects a value the code no longer returns",
  kind: "code",
  repairable: true,
  brief: "update the expected value in src/calc.test.ts"
};

const config = (): DoorknockConfig => ({
  owner: "big14way",
  model: "accounts/fireworks/models/glm-5p3",
  skip: [],
  pullRequestsOnlyIfPushedBefore: "2026-09-01",
  alsoAllowPullRequests: [],
  neverPullRequest: [],
  maxRepairAttempts: 2
});

const brokenCheck = (projectDir: string): RepoCheck => ({
  repo: "owner/name",
  projectDir,
  manager: "npm",
  status: "broken",
  steps: [
    { name: "install", command: "npm", ok: true, exitCode: 0, seconds: 8.1, timedOut: false, tail: "added 20 packages" },
    { name: "test", command: "npm", ok: false, exitCode: 1, seconds: 2.4, timedOut: false, tail: "AssertionError: expected 3 to equal 4" }
  ]
});

const okTirion = (usage: Partial<TirionResult> = {}): TirionResult => ({
  ok: true,
  exitCode: 0,
  reason: null,
  output: "tirion: completed",
  seconds: 4,
  inputTokens: 100,
  outputTokens: 20,
  costUsd: 0.02,
  ...usage
});

const okVerification = (): Verification => ({
  ok: true,
  failedTail: "",
  steps: [
    { name: "install", command: "npm", ok: true, exitCode: 0, seconds: 12.3, timedOut: false, tail: "added 20 packages" },
    { name: "test", command: "npm", ok: true, exitCode: 0, seconds: 3.1, timedOut: false, tail: "3 passing" }
  ]
});

const fakeTirion = (results: TirionResult[]): {
  run: TirionRunner;
  prompts: string[];
  cwds: string[];
  profiles: (string | undefined)[];
} => {
  const prompts: string[] = [];
  const cwds: string[] = [];
  const profiles: (string | undefined)[] = [];
  let next = 0;
  const run: TirionRunner = async (request) => {
    prompts.push(request.prompt);
    cwds.push(request.cwd);
    profiles.push(request.providerProfile);
    const result = results[next];
    next += 1;
    if (result === undefined) throw new Error(`no scripted tirion result for call ${next}`);
    return result;
  };
  return { run, prompts, cwds, profiles };
};

const fakeCheckAgain = (results: Verification[]): { check: CheckAgain; seen: { dir: string; branch: string }[] } => {
  const seen: { dir: string; branch: string }[] = [];
  let next = 0;
  const check: CheckAgain = async (request) => {
    seen.push({ dir: request.dir, branch: request.branch });
    const result = results[next];
    next += 1;
    if (result === undefined) throw new Error(`no scripted verification for call ${next}`);
    return result;
  };
  return { check, seen };
};

const fakeGate = (result: GateResult): { gate: Gate; seen: GateInput[] } => {
  const seen: GateInput[] = [];
  const gate: Gate = async (input) => {
    seen.push(input);
    return result;
  };
  return { gate, seen };
};

const fakeLog = (): { log: RunLog; kinds: string[]; events: { kind: string; data: unknown }[] } => {
  const kinds: string[] = [];
  const events: { kind: string; data: unknown }[] = [];
  const log: RunLog = {
    event: (kind, _message, data = null) => {
      kinds.push(kind);
      events.push({ kind, data });
    }
  };
  return { log, kinds, events };
};

/** A git runner that answers by pattern, so the order of commands does not matter. */
const fakeGit = (responses: [RegExp, string][]): { run: CommandRunner; seen: CommandRequest[] } => {
  const seen: CommandRequest[] = [];
  const run: CommandRunner = async (request) => {
    seen.push(request);
    const line = `${request.command} ${request.args.join(" ")}`;
    const hit = responses.find(([pattern]) => pattern.test(line));
    if (hit === undefined) throw new Error(`unexpected command ${line}`);
    return hit[1];
  };
  return { run, seen };
};

const gitResponses = (work: string, id: string): [RegExp, string][] => [
  [/^git rev-parse --show-toplevel$/, join(work, "name")],
  [/^git rev-parse HEAD$/, "abc123"],
  [new RegExp(`^git checkout -B doorknock/${id}$`), ""],
  [/^git status --porcelain$/, "M  src/a.ts"],
  [/^git add --all$/, ""],
  [/^git commit -m /, "[doorknock-run 1a2b3c4]"],
  [new RegExp(`^git push -u origin doorknock/${id}$`), ""],
  [/^gh pr list/, "[]"],
  [/^gh pr create/, PR_URL],
  [/^git diff abc123 HEAD$/, PATCH]
];

/** Everything one repair test needs, all faked: git, tirion, verification, gate, log. */
const repairKit = (options: {
  runId: string;
  tirionResults: TirionResult[];
  verifications: Verification[];
  pullRequestAllowed?: boolean;
  noPullRequests?: boolean;
  gateResult?: GateResult;
  gitOverrides?: [RegExp, string][];
}) => {
  const work = mkdtempSync(join(tmpdir(), "doorknock-repair-"));
  const projectDir = join(work, "name");
  mkdirSync(join(projectDir, "node_modules"), { recursive: true });
  mkdirSync(join(work, "name-verify"), { recursive: true });
  const git = fakeGit([...(options.gitOverrides ?? []), ...gitResponses(work, options.runId)]);
  const tirion = fakeTirion(options.tirionResults);
  const checkAgain = fakeCheckAgain(options.verifications);
  const gate = fakeGate(options.gateResult ?? { ok: true, status: "PASSED", detail: "every condition met" });
  const logged = fakeLog();
  const target: Target = {
    repo: "owner/name",
    pushedAt: "2024-01-01T00:00:00Z",
    pullRequestAllowed: options.pullRequestAllowed ?? true
  };
  const request: RepairRequest = {
    check: brokenCheck(projectDir),
    diagnosis: DIAGNOSIS,
    target,
    config: config(),
    runId: options.runId,
    log: logged.log,
    runTirion: tirion.run,
    checkAgain: checkAgain.check,
    git: git.run,
    gate: gate.gate,
    noPullRequests: options.noPullRequests === true
  };
  return {
    request,
    work,
    projectDir,
    git,
    tirion,
    gate,
    logged,
    cleanUp: (): void => {
      rmSync(work, { recursive: true, force: true });
      rmSync(join("runs", options.runId), { recursive: true, force: true });
    }
  };
};

const runId = (): string => `repair-test-${Math.random().toString(36).slice(2, 10)}`;

test("noGate reports not-configured", async () => {
  const result = await noGate({ repo: "owner/name", dir: "clone", branch: "doorknock/run" });
  assert.deepEqual(result, { ok: true, status: "not-configured", detail: "no gate is configured for this run" });
});

test("a repair verified on the first attempt opens a draft pull request and records the gate", async () => {
  const id = runId();
  const kit = repairKit({ runId: id, tirionResults: [okTirion()], verifications: [okVerification()] });
  try {
    const result = await repairRepo(kit.request);

    assert.equal(result.outcome, "pull-request");
    assert.equal(result.attempts, 1);
    assert.equal(result.pullRequestUrl, PR_URL);
    assert.deepEqual(result.tirion, { runs: 1, inputTokens: 100, outputTokens: 20, costUsd: 0.02 });
    assert.deepEqual(kit.gate.seen, [
      { repo: "owner/name", dir: join(kit.work, "name"), branch: `doorknock/${id}`, pullRequest: 7 }
    ]);

    assert.ok(kit.git.seen.some((request) => request.args[0] === "push"), "the branch is pushed");
    const created = kit.git.seen.find((request) => request.command === "gh" && request.args[1] === "create");
    assert.ok(created, "a pull request is created");
    assert.ok(created.args.includes("--draft"), "the pull request is a draft");
    const body = created.args[created.args.indexOf("--body") + 1];
    assert.ok(body.includes("AssertionError: expected 3 to equal 4"), "what broke");
    assert.ok(body.includes(DIAGNOSIS.cause), "the cause");
    assert.ok(body.includes("- src/a.ts"), "the changed files");
    assert.ok(body.includes("passed in 12.3s"), "the proof");
    assert.ok(body.includes("Made by Doorknock's overnight run"), "the signature");

    assert.equal(existsSync(join(kit.projectDir, "node_modules")), false, "node_modules is deleted");
    assert.equal(existsSync(join(kit.work, "name-verify")), false, "the verification folder is deleted");
    for (const kind of ["branch", "tirion", "commit", "verify", "push", "pull-request", "gate"]) {
      assert.ok(kit.logged.kinds.includes(kind), `sub-step ${kind} is logged`);
    }
    assert.ok(kit.tirion.prompts[0].includes("smallest change"), "the prompt asks for the smallest change");
    assert.ok(kit.tirion.prompts[0].includes("do not commit"), "the prompt forbids committing");
    assert.ok(kit.tirion.prompts[0].includes(DIAGNOSIS.brief), "the prompt carries the diagnosis brief");
    assert.equal(kit.tirion.cwds[0], kit.projectDir, "Tirion runs in the kept clone");
  } finally {
    kit.cleanUp();
  }
});

test("a failed verification gets a second attempt with the new failing tail", async () => {
  const id = runId();
  const kit = repairKit({
    runId: id,
    tirionResults: [okTirion(), okTirion({ inputTokens: 200, outputTokens: 40, costUsd: 0.04 })],
    verifications: [
      { ok: false, failedTail: "TypeError: cannot read properties of undefined", steps: [] },
      okVerification()
    ]
  });
  try {
    const result = await repairRepo(kit.request);
    assert.equal(result.outcome, "pull-request");
    assert.equal(result.attempts, 2);
    assert.deepEqual(result.tirion, { runs: 2, inputTokens: 300, outputTokens: 60, costUsd: 0.06 });
    assert.ok(kit.tirion.prompts[1].includes("TypeError: cannot read properties of undefined"), "the new tail is passed on");
    assert.equal(kit.git.seen.filter((request) => request.args[0] === "commit").length, 2, "each attempt commits");
  } finally {
    kit.cleanUp();
  }
});

test("an attempt that changes no file fails, and nothing is committed or pushed", async () => {
  const id = runId();
  const kit = repairKit({
    runId: id,
    tirionResults: [okTirion(), okTirion()],
    verifications: [],
    gitOverrides: [[/^git status --porcelain$/, ""]]
  });
  try {
    const result = await repairRepo(kit.request);
    assert.equal(result.outcome, "not-repaired");
    assert.equal(result.attempts, 2);
    assert.ok(result.reason, "a reason is given");
    assert.equal(kit.git.seen.some((request) => request.args[0] === "commit"), false, "nothing is committed");
    assert.equal(kit.git.seen.some((request) => request.args[0] === "push"), false, "nothing is pushed");
    assert.deepEqual(kit.gate.seen, [], "the gate never runs");
    assert.equal(existsSync(join(kit.projectDir, "node_modules")), false, "node_modules is still deleted");
  } finally {
    kit.cleanUp();
  }
});

test("when pull requests are not allowed, the change is written as a patch and nothing is pushed", async () => {
  const id = runId();
  const kit = repairKit({
    runId: id,
    tirionResults: [okTirion()],
    verifications: [okVerification()],
    pullRequestAllowed: false
  });
  try {
    const result = await repairRepo(kit.request);
    assert.equal(result.outcome, "patch-only");
    assert.equal(result.attempts, 1);
    assert.equal(result.pullRequestUrl, undefined);
    assert.equal(result.gate, undefined);
    assert.equal(readFileSync(join("runs", id, "repos", "name", "fix.patch"), "utf8"), PATCH);
    assert.equal(kit.git.seen.some((request) => request.args[0] === "push"), false, "nothing is pushed");
    assert.equal(kit.git.seen.some((request) => request.command === "gh"), false, "no pull request command runs");
  } finally {
    kit.cleanUp();
  }
});

test("a Tirion run stopped by a provider limit is passed through as not-repaired", async () => {
  const id = runId();
  const kit = repairKit({
    runId: id,
    tirionResults: [
      okTirion({ ok: false, exitCode: 1, reason: "limit", output: "usage limit reached", inputTokens: 10, outputTokens: 5, costUsd: 0.01 })
    ],
    verifications: []
  });
  try {
    const result = await repairRepo(kit.request);
    assert.equal(result.outcome, "not-repaired");
    assert.equal(result.reason, "limit");
    assert.equal(result.attempts, 1);
    assert.deepEqual(result.tirion, { runs: 1, inputTokens: 10, outputTokens: 5, costUsd: 0.01 });
    assert.equal(kit.git.seen.some((request) => request.args[0] === "commit"), false, "nothing is committed");
    assert.equal(existsSync(join(kit.projectDir, "node_modules")), false, "node_modules is still deleted");
  } finally {
    kit.cleanUp();
  }
});

test("the configured provider profile is passed to every tirion run", async () => {
  const id = runId();
  const kit = repairKit({ runId: id, tirionResults: [okTirion()], verifications: [okVerification()] });
  kit.request.config = { ...kit.request.config, tirionProviderProfile: "fireworks" };
  try {
    await repairRepo(kit.request);
    assert.deepEqual(kit.tirion.profiles, ["fireworks"]);
  } finally {
    kit.cleanUp();
  }
});

test("a Tirion that is not set up stops the repair at once, with its tail in the event", async () => {
  const id = runId();
  const longOutput = `error: no provider is configured\n${[...Array(20).keys()].map((n) => `line ${n + 1}`).join("\n")}`;
  const kit = repairKit({
    runId: id,
    tirionResults: [okTirion({ ok: false, exitCode: 1, reason: "setup", output: longOutput })],
    verifications: []
  });
  try {
    const result = await repairRepo(kit.request);
    assert.equal(result.outcome, "not-repaired");
    assert.equal(result.reason, "setup");
    assert.equal(result.attempts, 1);
    assert.equal(kit.tirion.prompts.length, 1, "a setup failure is not a failed attempt: no second try");
    assert.equal(kit.git.seen.some((request) => request.args[0] === "commit"), false, "nothing is committed");

    const tirionEvent = kit.logged.events.find((event) => event.kind === "tirion");
    assert.ok(tirionEvent, "the tirion attempt is logged with data");
    const data = tirionEvent?.data as Record<string, unknown>;
    assert.equal(data.ok, false);
    assert.equal(data.exitCode, 1);
    assert.equal(data.reason, "setup");
    assert.equal(typeof data.seconds, "number");
    assert.equal(data.inputTokens, 100);
    assert.equal(data.outputTokens, 20);
    assert.equal(data.costUsd, 0.02);
    const tail = data.outputTail as string;
    assert.equal(tail.split("\n").length, 15, "the last 15 lines of output");
    assert.ok(tail.endsWith("line 20"));
    assert.equal(tail.includes("line 5"), false, "the earlier lines are dropped");
    assert.ok(tail.includes("line 6"), "exactly the last 15 lines are kept");
  } finally {
    kit.cleanUp();
  }
});

test("a successful tirion run is logged with its data and no output tail", async () => {
  const id = runId();
  const kit = repairKit({ runId: id, tirionResults: [okTirion()], verifications: [okVerification()] });
  try {
    await repairRepo(kit.request);
    const data = kit.logged.events.find((event) => event.kind === "tirion")?.data as Record<string, unknown>;
    assert.equal(data.ok, true);
    assert.equal(data.reason, null);
    assert.equal(data.costUsd, 0.02);
    assert.equal("outputTail" in data, false, "no tail when it succeeded");
  } finally {
    kit.cleanUp();
  }
});

test("with noPullRequests every repair ends as a patch, whatever the target allows", async () => {
  const id = runId();
  const kit = repairKit({
    runId: id,
    tirionResults: [okTirion()],
    verifications: [okVerification()],
    pullRequestAllowed: true,
    noPullRequests: true
  });
  try {
    const result = await repairRepo(kit.request);
    assert.equal(result.outcome, "patch-only");
    assert.equal(result.pullRequestUrl, undefined);
    assert.equal(readFileSync(join("runs", id, "repos", "name", "fix.patch"), "utf8"), PATCH);
    assert.equal(kit.git.seen.some((request) => request.args[0] === "push"), false, "nothing is pushed");
    assert.equal(kit.git.seen.some((request) => request.command === "gh"), false, "no pull request command runs");
  } finally {
    kit.cleanUp();
  }
});

test("the gate's own result is recorded beside the pull request", async () => {
  const id = runId();
  const failed: GateResult = { ok: false, status: "FAILED", detail: "coverage is below the gate" };
  const kit = repairKit({ runId: id, tirionResults: [okTirion()], verifications: [okVerification()], gateResult: failed });
  try {
    const result = await repairRepo(kit.request);
    assert.equal(result.outcome, "pull-request");
    assert.deepEqual(result.gate, failed);
  } finally {
    kit.cleanUp();
  }
});
