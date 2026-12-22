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
    { name: "install", command: "npm", ok: true, exitCode: 0, seconds: 8.1, timedOut: false, head: "added 20 packages", tail: "added 20 packages" },
    { name: "test", command: "npm", ok: false, exitCode: 1, seconds: 2.4, timedOut: false, head: "AssertionError: expected 3 to equal 4", tail: "AssertionError: expected 3 to equal 4" }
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
    { name: "install", command: "npm", ok: true, exitCode: 0, seconds: 12.3, timedOut: false, head: "added 20 packages", tail: "added 20 packages" },
    { name: "test", command: "npm", ok: true, exitCode: 0, seconds: 3.1, timedOut: false, head: "3 passing", tail: "3 passing" }
  ]
});

/** A verification that stopped at the test step. */
const failedVerification = (): Verification => ({
  ok: false,
  failedTail: "SyntaxError: Cannot use 'await' outside a function",
  steps: [],
  failed: {
    name: "test",
    exitCode: 1,
    head: "node:internal/modules/cjs/loader:1145",
    tail: "SyntaxError: Cannot use 'await' outside a function"
  }
});

const fakeTirion = (results: TirionResult[]): {
  run: TirionRunner;
  prompts: string[];
  cwds: string[];
  profiles: (string | undefined)[];
  maxRequests: (number | undefined)[];
} => {
  const prompts: string[] = [];
  const cwds: string[] = [];
  const profiles: (string | undefined)[] = [];
  const maxRequests: (number | undefined)[] = [];
  let next = 0;
  const run: TirionRunner = async (request) => {
    prompts.push(request.prompt);
    cwds.push(request.cwd);
    profiles.push(request.providerProfile);
    maxRequests.push(request.maxModelRequests);
    const result = results[next];
    next += 1;
    if (result === undefined) throw new Error(`no scripted tirion result for call ${next}`);
    return result;
  };
  return { run, prompts, cwds, profiles, maxRequests };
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

/** A gate that answers from a script, repeating the last answer. */
const fakeGate = (results: GateResult[]): { gate: Gate; seen: GateInput[] } => {
  const seen: GateInput[] = [];
  let next = 0;
  const gate: Gate = async (input) => {
    seen.push(input);
    const result = results[Math.min(next, results.length - 1)];
    next += 1;
    return result;
  };
  return { gate, seen };
};

/** A gate verdict every passing repair can use. */
const passedGate = (): GateResult => ({
  ok: true,
  status: "passed",
  detail: "every quality gate condition passed",
  url: "https://sonar.example.test/dashboard?id=big14way_name&pullRequest=run",
  verdictUrl: "https://sonar.example.test/api/qualitygates/project_status?projectKey=big14way_name&pullRequest=run",
  conditions: [],
  issues: []
});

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
const fakeGit = (responses: [RegExp, string | (() => string)][]): { run: CommandRunner; seen: CommandRequest[] } => {
  const seen: CommandRequest[] = [];
  const run: CommandRunner = async (request) => {
    seen.push(request);
    const line = `${request.command} ${request.args.join(" ")}`;
    const hit = responses.find(([pattern]) => pattern.test(line));
    if (hit === undefined) throw new Error(`unexpected command ${line}`);
    return typeof hit[1] === "function" ? hit[1]() : hit[1];
  };
  return { run, seen };
};

const gitResponses = (work: string, id: string): [RegExp, string][] => [
  [/^git rev-parse --show-toplevel$/, join(work, "name")],
  [/^git rev-parse HEAD$/, "abc123"],
  [/^git branch --show-current$/, "main"],
  [new RegExp(`^git checkout -B doorknock/${id}$`), ""],
  [/^git status --porcelain -z$/, "M  src/a.ts\0"],
  [/^git add --all$/, ""],
  [/^git diff --name-only --diff-filter=A abc123 HEAD$/, ""],
  [/^git diff --name-only abc123 HEAD$/, ""],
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
  gateResults?: GateResult[];
  gitOverrides?: [RegExp, string | (() => string)][];
}) => {
  const work = mkdtempSync(join(tmpdir(), "doorknock-repair-"));
  const projectDir = join(work, "name");
  mkdirSync(join(projectDir, "node_modules"), { recursive: true });
  mkdirSync(join(work, "name-verify"), { recursive: true });
  const git = fakeGit([...(options.gitOverrides ?? []), ...gitResponses(work, options.runId)]);
  const tirion = fakeTirion(options.tirionResults);
  const checkAgain = fakeCheckAgain(options.verifications);
  const gate = fakeGate(options.gateResults ?? [passedGate()]);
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
  const result = await noGate({
    repo: "owner/name",
    dir: "clone",
    branch: "doorknock/run",
    baseSha: "abc123",
    defaultBranch: "main",
    pullRequestKey: "run-1"
  });
  assert.deepEqual(result, {
    ok: true,
    status: "not-configured",
    detail: "no gate is configured for this run",
    url: "",
    verdictUrl: "",
    conditions: [],
    issues: []
  });
});

test("a repair verified on the first attempt opens a pull request, patch written and gate recorded", async () => {
  const id = runId();
  const kit = repairKit({ runId: id, tirionResults: [okTirion()], verifications: [okVerification()] });
  try {
    const result = await repairRepo(kit.request);

    assert.equal(result.outcome, "pull-request");
    assert.equal(result.attempts, 1);
    assert.equal(result.pullRequestUrl, PR_URL);
    assert.deepEqual(result.tirion, { runs: 1, inputTokens: 100, outputTokens: 20, costUsd: 0.02 });
    assert.equal(result.gate?.status, "passed");
    assert.equal(readFileSync(join("runs", id, "repos", "name", "fix.patch"), "utf8"), PATCH, "the patch is written");
    assert.deepEqual(kit.gate.seen, [
      {
        repo: "owner/name",
        dir: join(kit.work, "name"),
        branch: `doorknock/${id}`,
        baseSha: "abc123",
        defaultBranch: "main",
        pullRequestKey: id
      }
    ]);

    assert.ok(kit.git.seen.some((request) => request.args[0] === "push"), "the branch is pushed");
    const created = kit.git.seen.find((request) => request.command === "gh" && request.args[1] === "create");
    assert.ok(created, "a pull request is created");
    assert.equal(created.args.includes("--draft"), false, "the pull request is not a draft");
    const body = created.args[created.args.indexOf("--body") + 1];
    assert.ok(body.includes("AssertionError: expected 3 to equal 4"), "what broke");
    assert.ok(body.includes(DIAGNOSIS.cause), "the cause");
    assert.ok(body.includes("- src/a.ts"), "the changed files");
    assert.ok(body.includes("passed in 12.3s"), "the proof");
    assert.ok(
      body.includes(
        "Opened by Doorknock, an overnight check that clones this repository fresh and runs install, build and test"
      ),
      "the signature"
    );
    const title = created.args[created.args.indexOf("--title") + 1];
    assert.equal(title, "Fix test from a fresh clone", "the pull request title");
    const commit = kit.git.seen.find((request) => request.args[0] === "commit");
    assert.equal(
      commit?.args[commit.args.indexOf("-m") + 1],
      `Fix test from a fresh clone\n\n${DIAGNOSIS.cause}`,
      "the commit message: title, empty line, cause"
    );
    assert.ok(
      body.endsWith(
        `SonarQube quality gate: passed (verdict: ${passedGate().verdictUrl}, analysis: ${passedGate().url})`
      ),
      "the body ends with the gate line and both its links"
    );

    assert.equal(existsSync(join(kit.projectDir, "node_modules")), false, "node_modules is deleted");
    assert.equal(existsSync(join(kit.work, "name-verify")), false, "the verification folder is deleted");
    for (const kind of ["branch", "tirion", "commit", "verify", "patch", "push", "pull-request", "gate"]) {
      assert.ok(kit.logged.kinds.includes(kind), `sub-step ${kind} is logged`);
    }
    assert.ok(kit.tirion.prompts[0].includes("smallest change"), "the prompt asks for the smallest change");
    assert.ok(kit.tirion.prompts[0].includes("do not commit"), "the prompt forbids committing");
    assert.ok(
      kit.tirion.prompts[0].includes("stop as soon as the failing command passes"),
      "the prompt's closing line"
    );
    assert.ok(kit.tirion.prompts[0].includes(DIAGNOSIS.brief), "the prompt carries the diagnosis brief");
    assert.equal(kit.tirion.cwds[0], kit.projectDir, "Tirion runs in the kept clone");
  } finally {
    kit.cleanUp();
  }
});

test("the pull request and the commit message carry no private path", async () => {
  const id = runId();
  const kit = repairKit({ runId: id, tirionResults: [okTirion()], verifications: [okVerification()] });
  const home = mkdtempSync(join(tmpdir(), "doorknock-home-"));
  const prior = process.env.HOME;
  process.env.HOME = home;
  const tail = [
    "Error: cannot resolve module",
    `    at run (${join(kit.work, "name", "node_modules/webpack/lib/index.js")}:10:5)`,
    `    at load (${join(home, "Developer/other/src/main.ts")}:3:1)`
  ].join("\n");
  try {
    kit.request.check.steps[1].tail = tail;
    const result = await repairRepo(kit.request);

    assert.equal(result.outcome, "pull-request");
    const created = kit.git.seen.find((request) => request.command === "gh" && request.args[1] === "create");
    const body = created?.args[(created?.args.indexOf("--body") ?? -1) + 1] ?? "";
    assert.ok(body.includes("./node_modules/webpack/lib/index.js"), "the clone's own folder reads as .");
    assert.ok(body.includes("~/Developer/other/src/main.ts"), "the home folder reads as ~");
    assert.equal(body.includes(kit.work), false, "the work folder never appears");
    assert.equal(body.includes(home), false, "the home folder never appears");

    const commit = kit.git.seen.find((request) => request.args[0] === "commit");
    const message = commit?.args[(commit?.args.indexOf("-m") ?? -1) + 1] ?? "";
    assert.equal(message.includes("attempt"), false, "no attempt count in the commit message");
    assert.equal(message.includes("Doorknock"), false, "no tool name in the commit message");
  } finally {
    if (prior === undefined) delete process.env.HOME;
    else process.env.HOME = prior;
    kit.cleanUp();
    rmSync(home, { recursive: true, force: true });
  }
});

/** The tail of a failed `npm ci` whose lock file is out of sync: the reason first, then npm's usage help. */
const NPM_CI_TAIL = [
  "npm error code EUSAGE",
  "npm error",
  "npm error The `npm ci` command can only install packages when your package.json and",
  "npm error package-lock.json or npm-shrinkwrap.json are in sync.",
  "npm error Invalid: lock file's react@18.2.0 does not satisfy react@^18.3.1",
  "npm error",
  "npm error Usage:",
  "npm error ci",
  "npm error install a package with a lockfile, updating it where needed",
  "npm error (use -f to force an install even when the lock file is out of sync)",
  "npm error A complete log of this run can be found in: /home/example/.npm/_logs/2026-01-01T22-30-00-000Z-debug-0.log"
].join("\n");

test("the pull request keeps a failed npm ci's reason and drops its usage help", async () => {
  const id = runId();
  const kit = repairKit({ runId: id, tirionResults: [okTirion()], verifications: [okVerification()] });
  kit.request.check.steps[1].tail = NPM_CI_TAIL;
  try {
    const result = await repairRepo(kit.request);

    assert.equal(result.outcome, "pull-request");
    const created = kit.git.seen.find((request) => request.command === "gh" && request.args[1] === "create");
    const body = created?.args[(created?.args.indexOf("--body") ?? -1) + 1] ?? "";
    assert.ok(body.includes("npm error code EUSAGE"), "the excerpt starts at npm's error code");
    assert.ok(body.includes("Invalid: lock file's react@18.2.0"), "the reason is kept");
    assert.equal(body.includes("npm error Usage"), false, "the usage help header is dropped");
    assert.equal(body.includes("npm error install a package"), false, "the help lines are dropped");
  } finally {
    kit.cleanUp();
  }
});

test("a failing output with no npm error code is shown as its last lines, as before", async () => {
  const id = runId();
  const kit = repairKit({ runId: id, tirionResults: [okTirion()], verifications: [okVerification()] });
  kit.request.check.steps[1].tail = "AssertionError: expected 3 to equal 4\n    at Object.<anonymous> (src/calc.test.js:4:12)";
  try {
    const result = await repairRepo(kit.request);

    assert.equal(result.outcome, "pull-request");
    const created = kit.git.seen.find((request) => request.command === "gh" && request.args[1] === "create");
    const body = created?.args[(created?.args.indexOf("--body") ?? -1) + 1] ?? "";
    assert.ok(body.includes("AssertionError: expected 3 to equal 4"), "the whole tail is kept");
    assert.ok(body.includes("src/calc.test.js:4:12"), "the tail's last line is kept too");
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

test("a failed verification leaves its step output in a verify log, and the reason names the step", async () => {
  const id = runId();
  const kit = repairKit({
    runId: id,
    tirionResults: [okTirion(), okTirion()],
    verifications: [failedVerification(), failedVerification()]
  });
  try {
    const result = await repairRepo(kit.request);

    assert.equal(result.outcome, "not-repaired");
    assert.equal(result.attempts, 2);
    assert.equal(result.reason, "the repair did not pass the fresh-clone check (test failed)");

    for (const attempt of [1, 2]) {
      const log = readFileSync(join("runs", id, "repos", "name", `verify-${attempt}.log`), "utf8");
      assert.ok(log.includes("node:internal/modules/cjs/loader:1145"), `attempt ${attempt}: the head`);
      assert.ok(log.includes("SyntaxError: Cannot use 'await' outside a function"), `attempt ${attempt}: the tail`);
    }
    const failed = kit.logged.events.filter((event) => event.kind === "verify");
    assert.deepEqual(failed.map((event) => event.data), [
      { step: "test", exitCode: 1 },
      { step: "test", exitCode: 1 }
    ], "each failed verification's event carries the step and its exit code");
    assert.equal(kit.git.seen.some((request) => request.args[0] === "push"), false, "nothing is pushed");
  } finally {
    kit.cleanUp();
  }
});

test("a change that edits package manager settings fails the attempt, and the next brief asks to undo it", async () => {
  const id = runId();
  const settings = ["infra/.yarnrc.yml", ""];
  const kit = repairKit({
    runId: id,
    tirionResults: [okTirion(), okTirion()],
    verifications: [okVerification()],
    gitOverrides: [[/^git diff --name-only abc123 HEAD$/, (): string => settings.shift() ?? ""]]
  });
  try {
    const result = await repairRepo(kit.request);

    assert.equal(result.outcome, "pull-request");
    assert.equal(result.attempts, 2, "the first attempt is rejected, the second verifies");
    assert.ok(
      kit.tirion.prompts[0].includes("Do not add or change package manager settings files."),
      "the prompt forbids touching package manager settings"
    );
    assert.ok(
      kit.tirion.prompts[1].includes("the change edited package manager settings (infra/.yarnrc.yml)"),
      "the next brief says what was edited, at any depth"
    );
    assert.ok(
      kit.tirion.prompts[1].includes("Undo that change"),
      "the next brief asks Tirion to undo it"
    );
    assert.equal(kit.git.seen.some((request) => request.args[0] === "push"), true, "the clean second attempt is pushed");
  } finally {
    kit.cleanUp();
  }
});

test("a follow-up round that edits package manager settings is refused", async () => {
  const id = runId();
  const settings = ["", ".pnpmfile.cjs"];
  const kit = repairKit({
    runId: id,
    tirionResults: [okTirion(), okTirion()],
    verifications: [okVerification()],
    gateResults: [refusedGate(), refusedGate()],
    gitOverrides: [[/^git diff --name-only abc123 HEAD$/, (): string => settings.shift() ?? ""]]
  });
  try {
    const result = await repairRepo(kit.request);

    assert.equal(result.outcome, "refused");
    assert.equal(result.reason, "the change edited package manager settings (.pnpmfile.cjs)");
    assert.equal(kit.git.seen.some((request) => request.args[0] === "push"), false, "nothing is pushed");
  } finally {
    kit.cleanUp();
  }
});

/** A diff that deletes a test file: a repair must not make the tests pass by deleting them. */
const DELETED_TEST_DIFF = [
  "diff --git a/test/app.test.ts b/test/app.test.ts",
  "deleted file mode 100644",
  "--- a/test/app.test.ts",
  "+++ /dev/null",
  "@@ -1,2 +0,0 @@",
  "-import { app } from \"../src/app.js\";"
].join("\n");

/** A diff that loosens package.json's test script, so failing tests stop failing the run. */
const LOOSE_PACKAGE_DIFF = [
  "diff --git a/package.json b/package.json",
  "--- a/package.json",
  "+++ b/package.json",
  "@@ -12,3 +12,4 @@",
  "+    \"test\": \"vitest run --passWithNoTests\"",
  "+    \"check\": \"vitest run || true\""
].join("\n");

/** A diff that skips a test instead of fixing what it checks. */
const SKIPPED_TEST_DIFF = [
  "diff --git a/src/calc.test.ts b/src/calc.test.ts",
  "--- a/src/calc.test.ts",
  "+++ b/src/calc.test.ts",
  "@@ -5,3 +5,4 @@",
  "+  it.skip(\"checks the sum\", () => {"
].join("\n");

/** A diff that adds a new test file: allowed, the tests were weakened by nothing. */
const NEW_TEST_DIFF = [
  "diff --git a/src/sum.test.ts b/src/sum.test.ts",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/src/sum.test.ts",
  "@@ -0,0 +1,2 @@",
  "+import { sum } from \"./sum.js\";",
  "+test(\"adds\", () => { expect(sum(1, 2)).toBe(3); });"
].join("\n");

/** A repair whose first attempt weakens the tests: rejected, then the clean second attempt goes through. */
const weakeningKit = (id: string, weakDiff: string) => {
  const diffs = [weakDiff];
  return repairKit({
    runId: id,
    tirionResults: [okTirion(), okTirion()],
    verifications: [okVerification()],
    gitOverrides: [[/^git diff abc123 HEAD$/, (): string => diffs.shift() ?? PATCH]]
  });
};

test("a change that deletes a test file fails the attempt, and the next brief asks to undo it", async () => {
  const id = runId();
  const kit = weakeningKit(id, DELETED_TEST_DIFF);
  try {
    const result = await repairRepo(kit.request);

    assert.equal(result.outcome, "pull-request");
    assert.equal(result.attempts, 2, "the first attempt is rejected, the second verifies");
    assert.ok(
      kit.tirion.prompts[0].includes("Do not delete, skip or bypass tests (no --passWithNoTests, no `|| true`)."),
      "the prompt forbids weakening the tests"
    );
    assert.ok(
      kit.tirion.prompts[1].includes("the change weakened the tests (test/app.test.ts: deleted)"),
      "the next brief says which test file was deleted"
    );
    assert.ok(
      kit.tirion.prompts[1].includes("Undo that and make the tests pass for real, or stop if they cannot."),
      "the next brief asks Tirion to undo it"
    );
    assert.equal(kit.git.seen.some((request) => request.args[0] === "push"), true, "the clean second attempt is pushed");
  } finally {
    kit.cleanUp();
  }
});

test("a change that loosens package.json's test script fails the attempt", async () => {
  const id = runId();
  const kit = weakeningKit(id, LOOSE_PACKAGE_DIFF);
  try {
    const result = await repairRepo(kit.request);

    assert.equal(result.outcome, "pull-request");
    assert.equal(result.attempts, 2, "the first attempt is rejected, the second verifies");
    assert.ok(
      kit.tirion.prompts[1].includes(
        "the change weakened the tests (package.json: --passWithNoTests, package.json: || true)"
      ),
      "the next brief names both loosened lines"
    );
  } finally {
    kit.cleanUp();
  }
});

test("a change that skips a test fails the attempt", async () => {
  const id = runId();
  const kit = weakeningKit(id, SKIPPED_TEST_DIFF);
  try {
    const result = await repairRepo(kit.request);

    assert.equal(result.outcome, "pull-request");
    assert.equal(result.attempts, 2, "the first attempt is rejected, the second verifies");
    assert.ok(
      kit.tirion.prompts[1].includes("the change weakened the tests (src/calc.test.ts: .skip()"),
      "the next brief names the skipped test's file and mark"
    );
  } finally {
    kit.cleanUp();
  }
});

test("a change that adds a new test file is allowed", async () => {
  const id = runId();
  const kit = repairKit({
    runId: id,
    tirionResults: [okTirion()],
    verifications: [okVerification()],
    gitOverrides: [[/^git diff abc123 HEAD$/, NEW_TEST_DIFF]]
  });
  try {
    const result = await repairRepo(kit.request);

    assert.equal(result.outcome, "pull-request");
    assert.equal(result.attempts, 1, "a new test file weakens nothing, so the attempt verifies");
    assert.ok(readFileSync(join("runs", id, "repos", "name", "fix.patch"), "utf8").includes("src/sum.test.ts"));
    assert.equal(kit.git.seen.some((request) => request.args[0] === "push"), true, "the branch is pushed");
  } finally {
    kit.cleanUp();
  }
});

test("a follow-up round that weakens the tests is refused", async () => {
  const id = runId();
  const diffs = [PATCH, PATCH, SKIPPED_TEST_DIFF];
  const kit = repairKit({
    runId: id,
    tirionResults: [okTirion(), okTirion()],
    verifications: [okVerification()],
    gateResults: [refusedGate(), refusedGate()],
    gitOverrides: [[/^git diff abc123 HEAD$/, (): string => diffs.shift() ?? PATCH]]
  });
  try {
    const result = await repairRepo(kit.request);

    assert.equal(result.outcome, "refused");
    assert.equal(result.reason, "the change weakened the tests (src/calc.test.ts: .skip()");
    assert.equal(kit.git.seen.some((request) => request.args[0] === "push"), false, "nothing is pushed");
    assert.equal(kit.git.seen.some((request) => request.command === "gh"), false, "no pull request is opened");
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
    gitOverrides: [[/^git status --porcelain -z$/, ""]]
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
    assert.equal(result.gate?.status, "passed");
    assert.equal(kit.gate.seen.length, 1, "the gate runs even when no pull request is allowed");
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
    assert.equal(result.gate?.status, "passed");
    assert.equal(readFileSync(join("runs", id, "repos", "name", "fix.patch"), "utf8"), PATCH);
    assert.equal(kit.git.seen.some((request) => request.args[0] === "push"), false, "nothing is pushed");
    assert.equal(kit.git.seen.some((request) => request.command === "gh"), false, "no pull request command runs");
  } finally {
    kit.cleanUp();
  }
});

test("a change that adds generated files fails the attempt, and the next brief asks for their removal", async () => {
  const id = runId();
  const added = ["build/app.js\ndist/main.js\ncoverage/lcov.info\nnode_modules/left-pad/index.js", ""];
  const kit = repairKit({
    runId: id,
    tirionResults: [okTirion(), okTirion()],
    verifications: [okVerification()],
    gitOverrides: [[/^git diff --name-only --diff-filter=A abc123 HEAD$/, (): string => added.shift() ?? ""]]
  });
  try {
    const result = await repairRepo(kit.request);

    assert.equal(result.outcome, "pull-request");
    assert.equal(result.attempts, 2, "the first attempt fails, the second verifies");
    assert.ok(
      kit.tirion.prompts[0].includes("Commit only source changes. Never commit build output or installed packages"),
      "the prompt forbids generated files"
    );
    assert.ok(
      kit.tirion.prompts[1].includes(
        "the change committed generated files (build/app.js, dist/main.js, coverage/lcov.info)"
      ),
      "the next brief says what was committed, naming the first three paths"
    );
    assert.ok(
      kit.tirion.prompts[1].includes("Remove those files from the branch"),
      "the next brief asks Tirion to remove them"
    );
    assert.equal(kit.git.seen.filter((request) => request.args[0] === "commit").length, 2, "each attempt commits");
    assert.equal(kit.git.seen.some((request) => request.args[0] === "push"), true, "the clean second attempt is pushed");
  } finally {
    kit.cleanUp();
  }
});

test("a repair with no gate configured is kept as a patch only, and nothing is pushed", async () => {
  const id = runId();
  const kit = repairKit({ runId: id, tirionResults: [okTirion()], verifications: [okVerification()] });
  kit.request.gate = undefined;
  try {
    const result = await repairRepo(kit.request);
    assert.equal(result.outcome, "patch-only");
    assert.equal(result.reason, "SonarQube is not configured, so no pull request was opened");
    assert.equal(result.gate?.status, "not-configured");
    assert.equal(readFileSync(join("runs", id, "repos", "name", "fix.patch"), "utf8"), PATCH, "the patch is written");
    assert.equal(kit.git.seen.some((request) => request.args[0] === "push"), false, "nothing is pushed");
    assert.equal(kit.git.seen.some((request) => request.command === "gh"), false, "no pull request is opened");
  } finally {
    kit.cleanUp();
  }
});

test("a repair whose gate passed still opens the pull request", async () => {
  const id = runId();
  const kit = repairKit({
    runId: id,
    tirionResults: [okTirion()],
    verifications: [okVerification()],
    gateResults: [passedGate()]
  });
  try {
    const result = await repairRepo(kit.request);
    assert.equal(result.outcome, "pull-request");
    assert.equal(result.gate?.status, "passed");
    assert.equal(result.pullRequestUrl, PR_URL);
    assert.equal(kit.git.seen.some((request) => request.args[0] === "push"), true, "the branch is pushed");
  } finally {
    kit.cleanUp();
  }
});

test("a configured Tirion model-request cap reaches every Tirion run", async () => {
  const id = runId();
  const kit = repairKit({ runId: id, tirionResults: [okTirion()], verifications: [okVerification()] });
  kit.request.config = { ...kit.request.config, tirionMaxModelRequests: 25 };
  try {
    await repairRepo(kit.request);
    assert.deepEqual(kit.tirion.maxRequests, [25]);
  } finally {
    kit.cleanUp();
  }
});

/** A gate verdict that refuses the change, with one condition and one issue. */
const refusedGate = (): GateResult => ({
  ok: false,
  status: "failed",
  detail: "the quality gate refused this change",
  url: "https://sonar.example.test/dashboard?id=big14way_name&pullRequest=refused",
  verdictUrl: "https://sonar.example.test/api/qualitygates/project_status?projectKey=big14way_name&pullRequest=refused",
  conditions: [{ metricKey: "coverage", actualValue: "12.5", errorThreshold: "80" }],
  issues: [{ rule: "typescript:S123", file: "src/a.ts", line: 5, message: "do not use console.log" }]
});

test("a refused gate gets one more Tirion round, and a pass under the second key opens the pull request", async () => {
  const id = runId();
  const kit = repairKit({
    runId: id,
    tirionResults: [okTirion(), okTirion()],
    verifications: [okVerification(), okVerification()],
    gateResults: [refusedGate(), passedGate()]
  });
  try {
    const result = await repairRepo(kit.request);

    assert.equal(result.outcome, "pull-request");
    assert.equal(result.attempts, 2);
    assert.equal(result.gate?.status, "passed");
    assert.deepEqual(kit.gate.seen.map((input) => input.pullRequestKey), [id, `${id}-2`]);
    assert.equal(kit.tirion.prompts.length, 2, "one follow-up run");
    assert.ok(kit.tirion.prompts[1].includes("SonarQube refused this change"), "the brief says what refused the change");
    assert.ok(kit.tirion.prompts[1].includes("coverage: 12.5 (needs 80)"), "the failing condition is in the brief");
    assert.ok(kit.tirion.prompts[1].includes("typescript:S123 src/a.ts:5"), "the issue is in the brief");
    assert.equal(readFileSync(join("runs", id, "repos", "name", "fix.patch"), "utf8"), PATCH, "the patch is written again");
    assert.equal(kit.git.seen.some((request) => request.args[0] === "push"), true, "the branch is pushed");
  } finally {
    kit.cleanUp();
  }
});

test("a gate that refuses the change twice leaves the repair refused, with nothing pushed", async () => {
  const id = runId();
  const kit = repairKit({
    runId: id,
    tirionResults: [okTirion(), okTirion()],
    verifications: [okVerification(), okVerification()],
    gateResults: [refusedGate(), refusedGate()]
  });
  try {
    const result = await repairRepo(kit.request);

    assert.equal(result.outcome, "refused");
    assert.equal(result.attempts, 2);
    assert.equal(result.reason, "SonarQube refused this change");
    assert.equal(result.gate?.status, "failed");
    assert.deepEqual(result.gate?.conditions, refusedGate().conditions);
    assert.equal(existsSync(join("runs", id, "repos", "name", "fix.patch")), true, "the patch is still saved");
    assert.equal(kit.git.seen.some((request) => request.args[0] === "push"), false, "nothing is pushed");
    assert.equal(kit.git.seen.some((request) => request.command === "gh"), false, "no pull request is opened");
    assert.deepEqual(kit.gate.seen.map((input) => input.pullRequestKey), [id, `${id}-2`]);
  } finally {
    kit.cleanUp();
  }
});

test("a gate that cannot be reached means patch only, with the reason", async () => {
  const id = runId();
  const kit = repairKit({
    runId: id,
    tirionResults: [okTirion()],
    verifications: [okVerification()],
    gateResults: [{
      ok: false,
      status: "unavailable",
      detail: "the SonarQube task did not finish in time",
      url: "",
      verdictUrl: "",
      conditions: [],
      issues: []
    }]
  });
  try {
    const result = await repairRepo(kit.request);
    assert.equal(result.outcome, "patch-only");
    assert.equal(result.reason, "SonarQube could not be reached, so no pull request was opened");
    assert.equal(result.gate?.status, "unavailable");
    assert.equal(readFileSync(join("runs", id, "repos", "name", "fix.patch"), "utf8"), PATCH);
    assert.equal(kit.git.seen.some((request) => request.args[0] === "push"), false, "nothing is pushed");
  } finally {
    kit.cleanUp();
  }
});

test("a saved patch always ends with a newline, so git apply accepts it", async () => {
  const id = runId();
  const kit = repairKit({
    runId: id,
    tirionResults: [okTirion()],
    verifications: [okVerification()],
    pullRequestAllowed: false,
    gitOverrides: [[/^git diff abc123 HEAD$/, PATCH.slice(0, -1)]]
  });
  try {
    const result = await repairRepo(kit.request);
    assert.equal(result.outcome, "patch-only");
    assert.equal(
      readFileSync(join("runs", id, "repos", "name", "fix.patch"), "utf8"),
      PATCH,
      "the final newline is added"
    );
  } finally {
    kit.cleanUp();
  }
});
