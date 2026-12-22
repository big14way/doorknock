import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cacheEnv } from "./childenv.ts";
import { findProjects, planSteps, type PlannedStep } from "./detect.ts";
import { changedFiles, openPullRequest, runCommand, startBranch, type CommandRunner } from "./github.ts";
import type { DoorknockConfig } from "./config.ts";
import type { Diagnosis } from "./diagnose.ts";
import { gateLine, noGate, sonarGate, type Gate, type GateCondition, type GateResult } from "./gate.ts";
import { redactPaths, replaceFolder, type RunLog } from "./log.ts";
import { repoName, runStep, safeEnv, headOf, tailOf, type RepoCheck, type StepReport } from "./scout.ts";
import { runTirion as runTirionLive, type TirionResult } from "./tirion.ts";
import type { Target } from "./targets.ts";

const TIRION_MS = 30 * 60_000;
const FAILING_TAIL_LINES = 15;
const SOURCE_ONLY_LINE =
  "Commit only source changes. Never commit build output or installed packages (build/, dist/, out/, .next/, coverage/, node_modules/).";
const GENERATED_SEGMENTS = ["build", "dist", "out", ".next", "coverage", "node_modules"];
const MANAGER_SETTINGS_FILES = [".npmrc", ".yarnrc", ".yarnrc.yml", ".pnpmfile.cjs"];
/** Path segments, and file-name marks, that say a file holds tests. */
const TEST_SEGMENTS = ["test", "tests", "__tests__"];
const TEST_NAME_MARKS = [".test.", ".spec."];
/** What a line that loosens package.json's test script, or skips a test, carries. */
const LOOSE_TEST_FLAGS = ["--passWithNoTests", "|| true"];
const SKIPPED_TEST_MARKS = [".skip(", "xit(", "xdescribe(", ".todo("];
/** The failing step's tail holds at most this many lines; its excerpt keeps the same cap. */
const BROKE_LINES = 60;

/** Runs Tirion headlessly; injectable so tests never start the real CLI. */
export type TirionRunner = (request: {
  cwd: string;
  prompt: string;
  model: string;
  timeoutMs: number;
  providerProfile?: string;
  workDir?: string;
  /** The night's cap on Tirion's model requests, when the config sets one. */
  maxModelRequests?: number;
}) => Promise<TirionResult>;

/** Verifies a branch from scratch; injectable so tests clone nothing. */
export type CheckAgain = (request: { dir: string; branch: string }) => Promise<Verification>;

/** The step a verification stopped at, when one did. */
export type FailedStep = { name: string; exitCode: number; head: string; tail: string };

/** What a from-scratch verification found: every step's report and the first failure's tail. */
export type Verification = {
  ok: boolean;
  failedTail: string;
  steps: StepReport[];
  /** The step the verification stopped at, when one did. */
  failed?: FailedStep;
};

/** Everything repairRepo needs for one broken, repairable repository. */
export type RepairRequest = {
  check: RepoCheck;
  diagnosis: Diagnosis;
  target: Target;
  config: DoorknockConfig;
  runId: string;
  log?: RunLog;
  runTirion?: TirionRunner;
  checkAgain?: CheckAgain;
  git?: CommandRunner;
  gate?: Gate;
  /** Every repair ends as a saved patch, whatever the target allows. */
  noPullRequests?: boolean;
};

/** Tirion usage summed over every attempt. */
export type TirionUsage = {
  runs: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
};

/** How a repair ended. */
export type RepairOutcome = "pull-request" | "patch-only" | "refused" | "not-repaired";

export type RepairResult = {
  repo: string;
  outcome: RepairOutcome;
  attempts: number;
  tirion: TirionUsage;
  pullRequestUrl?: string;
  pullRequestNumber?: number;
  patchPath?: string;
  gate?: GateResult;
  reason?: string;
};

/** What one repair works with: the kept clone, its branch, and the injected pieces. */
type RepairContext = {
  request: RepairRequest;
  git: CommandRunner;
  projectDir: string;
  cloneRoot: string;
  workDir: string;
  baseSha: string;
  /** The branch the clone started on: SonarQube's pull request base. */
  defaultBranch: string;
  gate: Gate;
  branch: string;
  name: string;
  verifyDir: string;
  broke: StepReport;
  files: string[];
  usage: TirionUsage;
};

/**
 * Repair one broken repository whose clone was kept: run Tirion on a branch,
 * then verify the change from scratch, write the patch, gate the change on
 * SonarQube, and finish with a pull request when allowed, or the patch alone
 * when not. node_modules and the verification folder are always deleted at the end.
 */
export async function repairRepo(request: RepairRequest): Promise<RepairResult> {
  const ctx = await openRepair(request);
  try {
    return await attemptRepairs(ctx);
  } finally {
    cleanUp(ctx);
  }
}

const openRepair = async (request: RepairRequest): Promise<RepairContext> => {
  const projectDir = request.check.projectDir;
  if (projectDir === null) throw new Error(`${request.check.repo} has no kept clone to repair`);
  const git = request.git ?? runCommand;
  const cloneRoot = await git({ command: "git", args: ["rev-parse", "--show-toplevel"], cwd: projectDir });
  const baseSha = await git({ command: "git", args: ["rev-parse", "HEAD"], cwd: cloneRoot });
  const defaultBranch = await defaultBranchOf(git, cloneRoot);
  const name = repoName(request.check.repo);
  const workDir = dirname(cloneRoot);
  const ctx: RepairContext = {
    request,
    git,
    projectDir,
    cloneRoot,
    workDir,
    baseSha,
    defaultBranch,
    gate: request.gate ?? defaultGate(request.config),
    branch: `doorknock/${request.runId}`,
    name,
    verifyDir: join(workDir, `${name}-verify`),
    broke: failingStep(request.check),
    files: [],
    usage: { runs: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 }
  };
  note(ctx, "branch", `${request.check.repo} starting ${ctx.branch}`);
  await startBranch({ dir: cloneRoot, branch: ctx.branch }, git);
  return ctx;
};

/** The clone's current branch: a fresh clone sits on the repository's default branch. */
const defaultBranchOf = async (git: CommandRunner, cloneRoot: string): Promise<string> => {
  const shown = await git({ command: "git", args: ["branch", "--show-current"], cwd: cloneRoot });
  return shown === "" ? "main" : shown;
};

/** The gate every repair runs when none is injected: SonarQube, when it is configured. */
const defaultGate = (config: DoorknockConfig): Gate =>
  config.sonarOrganization === undefined ? noGate : sonarGate({ organization: config.sonarOrganization });

/** The step that broke the check: the last one that did not pass. */
const failingStep = (check: RepoCheck): StepReport => {
  const failed = check.steps.findLast((step) => !step.ok) ?? check.steps.at(-1);
  if (failed === undefined) throw new Error(`${check.repo} has no failing step to repair`);
  return failed;
};

const attemptRepairs = async (ctx: RepairContext): Promise<RepairResult> => {
  let failing = ctx.broke;
  let hint = "";
  let attempts = 0;
  let verifyFailed = 0;
  let failedStep = "";
  while (attempts < ctx.request.config.maxRepairAttempts) {
    attempts += 1;
    const attempt = await runTirionFor(ctx, repairPrompt(ctx, failing, hint));
    if (attempt.result.reason === "setup") {
      return repairResult(ctx, "not-repaired", attempts, { reason: "setup" });
    }
    if (attempt.result.reason === "limit") {
      return repairResult(ctx, "not-repaired", attempts, { reason: "limit" });
    }
    if (attempt.files.length === 0) {
      hint = "The previous attempt changed no file.";
      continue;
    }
    ctx.files.push(...attempt.files);
    await commitChange(ctx);
    const generated = await addedGeneratedFiles(ctx);
    if (generated.length > 0) {
      hint = generatedHint(generated);
      continue;
    }
    const settings = await changedManagerSettings(ctx);
    if (settings.length > 0) {
      hint = settingsHint(settings);
      continue;
    }
    const weakened = await weakenedTests(ctx);
    if (weakened.length > 0) {
      hint = weakenedHint(weakened);
      continue;
    }
    const verification = await verifyChange(ctx, attempts);
    if (verification.ok) return finishRepair(ctx, verification, attempts);
    verifyFailed += 1;
    failedStep = verification.failed?.name ?? failedStep;
    failing = { ...failing, tail: verification.failedTail };
    hint = "The previous change did not pass verification from a fresh clone.";
  }
  return repairResult(ctx, "not-repaired", attempts, { reason: endReason(attempts, verifyFailed, failedStep) });
};

/** Why the night gave up: every attempt failed the fresh-clone check, or no attempt verified. */
const endReason = (attempts: number, verifyFailed: number, failedStep: string): string =>
  verifyFailed === attempts && failedStep !== ""
    ? `the repair did not pass the fresh-clone check (${failedStep} failed)`
    : "no attempt produced a verified repair";

type Attempt = { result: TirionResult; files: string[] };

/** One Tirion run on the kept clone, whatever brief it was given. */
const runTirionFor = async (ctx: RepairContext, prompt: string): Promise<Attempt> => {
  const runTirion = ctx.request.runTirion ?? runTirionLive;
  const result = await runTirion({
    cwd: ctx.projectDir,
    prompt,
    model: ctx.request.config.model,
    timeoutMs: TIRION_MS,
    providerProfile: ctx.request.config.tirionProviderProfile,
    workDir: ctx.workDir,
    maxModelRequests: ctx.request.config.tirionMaxModelRequests
  });
  ctx.usage = addUsage(ctx.usage, result);
  note(ctx, "tirion", `${ctx.request.check.repo} tirion ${result.ok ? "finished" : "failed"}`, tirionEventData(result));
  const files = await changedFiles({ dir: ctx.cloneRoot }, ctx.git);
  return { result, files };
};

/** What every "tirion" event carries: the outcome, the usage, and the tail when it failed. */
const tirionEventData = (result: TirionResult): Record<string, unknown> => ({
  ok: result.ok,
  exitCode: result.exitCode,
  reason: result.reason,
  seconds: result.seconds,
  inputTokens: result.inputTokens,
  outputTokens: result.outputTokens,
  costUsd: result.costUsd,
  ...(result.ok ? {} : { outputTail: lastLines(result.output, FAILING_TAIL_LINES) })
});

/**
 * The last lines of a failing output — or, when npm printed its error code, the
 * lines from there on without npm's usage help, which otherwise fills the tail.
 */
const lastLines = (output: string, count: number): string => {
  const lines = output.replace(/\r?\n$/, "").split(/\r?\n/);
  const at = lines.findIndex((line) => line.startsWith("npm error code") || line.startsWith("npm ERR! code"));
  if (at < 0) return lines.slice(-count).join("\n");
  return withoutUsageHelp(lines.slice(at)).slice(0, count).join("\n");
};

/** npm's usage help cut out: from its "Usage" header up to, but not including, the line naming the complete log. */
const withoutUsageHelp = (lines: string[]): string[] => {
  const usageAt = lines.findIndex((line) => line.startsWith("npm error Usage"));
  if (usageAt < 0) return lines;
  const logAt = lines.findIndex((line) => line.startsWith("npm error A complete log"));
  const end = logAt > usageAt ? logAt : lines.length;
  return [...lines.slice(0, usageAt), ...lines.slice(end)];
};

const repairPrompt = (ctx: RepairContext, failing: StepReport, hint: string): string =>
  [
    `The repository ${ctx.request.check.repo} failed its overnight check: step ${failing.name} (\`${failing.command}\`) exited with code ${failing.exitCode}.`,
    "The last lines of its output:",
    "```",
    failing.tail,
    "```",
    `Diagnosis: ${ctx.request.diagnosis.cause}`,
    ...(ctx.request.diagnosis.brief === "" ? [] : [`What to change: ${ctx.request.diagnosis.brief}`]),
    ...(hint === "" ? [] : [hint]),
    "Make the smallest change that makes install, build and test pass from a fresh clone.",
    "Do not delete or skip tests, do not weaken lint or type settings, do not add secrets, do not commit.",
    "Do not add or change package manager settings files.",
    "Do not delete, skip or bypass tests (no --passWithNoTests, no `|| true`).",
    SOURCE_ONLY_LINE,
    "Make the smallest change that fixes this one failure. Do not refactor, do not upgrade anything the failure does not need, and stop as soon as the failing command passes."
  ].join("\n\n");

/** The pull request title and the commit's first line: "Fix <step> from a fresh clone". */
const fixTitle = (ctx: RepairContext): string => `Fix ${ctx.broke.name} from a fresh clone`;

/** The commit message: the title, an empty line, then the diagnosis cause as the body. */
const commitMessage = (ctx: RepairContext): string => `${fixTitle(ctx)}\n\n${ctx.request.diagnosis.cause}`;

/** Commit Tirion's change on the branch, whatever it changed. */
const commitChange = async (ctx: RepairContext): Promise<void> => {
  await ctx.git({ command: "git", args: ["add", "--all"], cwd: ctx.cloneRoot });
  await ctx.git({ command: "git", args: ["commit", "-m", redactPaths(commitMessage(ctx))], cwd: ctx.cloneRoot });
  note(ctx, "commit", `${ctx.request.check.repo} committed on ${ctx.branch}`);
};

/** Verify the committed branch from scratch, recording why when it fails. */
const verifyChange = async (ctx: RepairContext, attempt: number): Promise<Verification> => {
  const checkAgain = ctx.request.checkAgain ?? verifyFromScratch(ctx);
  const verification = await checkAgain({ dir: ctx.verifyDir, branch: ctx.branch });
  note(
    ctx,
    "verify",
    `${ctx.request.check.repo} verification ${verification.ok ? "passed" : "failed"}`,
    verifyEventData(verification)
  );
  if (!verification.ok) writeVerifyLog(ctx, attempt, verification);
  return verification;
};

/** What a failed verification's event carries: the step it stopped at and its exit code. */
const verifyEventData = (verification: Verification): Record<string, unknown> | undefined =>
  verification.ok || verification.failed === undefined
    ? undefined
    : { step: verification.failed.name, exitCode: verification.failed.exitCode };

/** A failed verification's step output lands in runs/<runId>/repos/<name>/verify-<attempt>.log. */
const writeVerifyLog = (ctx: RepairContext, attempt: number, verification: Verification): void => {
  const failed = verification.failed;
  if (failed === undefined) return;
  const file = join("runs", ctx.request.runId, "repos", ctx.name, `verify-${attempt}.log`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${redactPaths(failed.head)}\n...\n${redactPaths(failed.tail)}\n`);
};

/**
 * The files the branch adds against the base commit that are build output or
 * installed packages, not source.
 */
const addedGeneratedFiles = async (ctx: RepairContext): Promise<string[]> => {
  const listed = await ctx.git({
    command: "git",
    args: ["diff", "--name-only", "--diff-filter=A", ctx.baseSha, "HEAD"],
    cwd: ctx.cloneRoot
  });
  return listed.split(/\r?\n/).filter(isGeneratedPath);
};

/** True for a path with a segment that names build output or installed packages. */
const isGeneratedPath = (path: string): boolean =>
  path !== "" && path.split("/").some((segment) => GENERATED_SEGMENTS.includes(segment));

/**
 * The branch's changes that add or edit a package manager settings file —
 * .npmrc, .yarnrc, .yarnrc.yml or .pnpmfile.cjs, at any depth — which a repair
 * must never loosen.
 */
const changedManagerSettings = async (ctx: RepairContext): Promise<string[]> => {
  const listed = await ctx.git({
    command: "git",
    args: ["diff", "--name-only", ctx.baseSha, "HEAD"],
    cwd: ctx.cloneRoot
  });
  return listed.split(/\r?\n/).filter(isManagerSettingsPath);
};

/** True for a path whose file name is a package manager settings file. */
const isManagerSettingsPath = (path: string): boolean =>
  path !== "" && MANAGER_SETTINGS_FILES.includes(path.split("/").pop() ?? "");

/** Why an attempt that touched package manager settings failed. */
const settingsReason = (paths: string[]): string =>
  `the change edited package manager settings (${paths.slice(0, 3).join(", ")})`;

/** The next attempt's brief after package manager settings were touched. */
const settingsHint = (paths: string[]): string =>
  `The previous attempt failed: ${settingsReason(paths)}. Undo that change and leave every package manager settings file as it was.`;

/**
 * The ways the branch's diff against the base commit weakens the tests: a
 * deleted test file, a loosened package.json script, or a skipped test — a
 * repair must never make the tests pass by weakening them.
 */
const weakenedTests = async (ctx: RepairContext): Promise<string[]> => {
  const diff = await ctx.git({ command: "git", args: ["diff", ctx.baseSha, "HEAD"], cwd: ctx.cloneRoot });
  return weakeningFindings(diff);
};

/** Every finding the diff's lines carry, in the file each hunk belongs to. */
const weakeningFindings = (diff: string): string[] => {
  let path = "";
  const findings: string[] = [];
  for (const line of diff.split("\n")) {
    const header = diffPathOf(line);
    if (header === null) {
      findings.push(...lineFindings(line, path));
      continue;
    }
    path = header;
  }
  return findings;
};

/** The path a "diff --git" header names, or null on any other diff line. */
const diffPathOf = (line: string): string | null => {
  if (!line.startsWith("diff --git a/")) return null;
  const at = line.indexOf(" b/");
  return at < 0 ? line.slice("diff --git a/".length) : line.slice(at + " b/".length);
};

/** One diff line's findings, in the file the diff is currently in. */
const lineFindings = (line: string, path: string): string[] => {
  if (line.startsWith("deleted file mode")) return isTestPath(path) ? [`${path}: deleted`] : [];
  if (!line.startsWith("+") || line.startsWith("+++")) return [];
  return addedLineFindings(line, path);
};

/** An added line's findings: a loosened package.json script, or a skipped test. */
const addedLineFindings = (line: string, path: string): string[] => {
  if (isPackageJsonPath(path)) {
    return LOOSE_TEST_FLAGS.filter((mark) => line.includes(mark)).map((mark) => `${path}: ${mark}`);
  }
  if (!isTestPath(path)) return [];
  return SKIPPED_TEST_MARKS.filter((mark) => line.includes(mark)).map((mark) => `${path}: ${mark}`);
};

/** True for a path that holds tests: a test folder segment, or a .test./.spec. file name. */
const isTestPath = (path: string): boolean =>
  path !== ""
  && (path.split("/").some((segment) => TEST_SEGMENTS.includes(segment))
    || TEST_NAME_MARKS.some((mark) => (path.split("/").pop() ?? "").includes(mark)));

/** True for a package.json, at any depth. */
const isPackageJsonPath = (path: string): boolean => path !== "" && path.split("/").pop() === "package.json";

/** Why an attempt that weakened the tests failed. */
const weakenedReason = (findings: string[]): string =>
  `the change weakened the tests (${findings.slice(0, 3).join(", ")})`;

/** The next attempt's brief after the change weakened the tests. */
const weakenedHint = (findings: string[]): string =>
  `The previous attempt failed: ${weakenedReason(findings)}. Undo that and make the tests pass for real, or stop if they cannot.`;

/** Why an attempt that committed generated files failed. */
const generatedReason = (paths: string[]): string =>
  `the change committed generated files (${paths.slice(0, 3).join(", ")})`;

/** The next attempt's brief after generated files were committed. */
const generatedHint = (paths: string[]): string =>
  `The previous attempt failed: ${generatedReason(paths)}. Remove those files from the branch and commit only source changes.`;

/** The default verification: clone the branch locally and run every planned step. */
const verifyFromScratch = (ctx: RepairContext): CheckAgain =>
  async ({ dir, branch }) => {
    rmSync(dir, { recursive: true, force: true });
    await ctx.git({ command: "git", args: ["clone", "--depth", "1", "--branch", branch, ctx.cloneRoot, dir], cwd: "." });
    const projectDir = findProjects(dir)[0] ?? null;
    if (projectDir === null) return { ok: false, failedTail: "no package.json found in the clone", steps: [] };
    return runPlannedSteps(ctx, projectDir);
  };

const runPlannedSteps = async (ctx: RepairContext, projectDir: string): Promise<Verification> => {
  const steps: StepReport[] = [];
  for (const step of planSteps(projectDir)) {
    const report = await runPlannedStep(projectDir, step, ctx.workDir);
    steps.push(report);
    note(ctx, "verify", `${ctx.request.check.repo} step ${step.name} ${report.ok ? "passed" : "failed"}`);
    if (!report.ok) return { ok: false, failedTail: report.tail, steps, failed: failedStepOf(report) };
  }
  return { ok: true, failedTail: "", steps };
};

/** The step a verification stopped at, as its report carries it. */
const failedStepOf = (report: StepReport): FailedStep => ({
  name: report.name,
  exitCode: report.exitCode,
  head: report.head,
  tail: report.tail
});

/** A verification step runs with the safe environment plus this run's package caches inside the work folder. */
const runPlannedStep = async (projectDir: string, step: PlannedStep, workDir: string): Promise<StepReport> => {
  const startedAt = Date.now();
  const outcome = await runStep({
    command: step.command,
    args: step.args,
    cwd: projectDir,
    timeoutMs: step.timeoutMs,
    env: { ...safeEnv(), ...cacheEnv(workDir) }
  });
  return {
    name: step.name,
    command: step.command,
    ok: outcome.exitCode === 0 && !outcome.timedOut,
    exitCode: outcome.exitCode,
    seconds: (Date.now() - startedAt) / 1_000,
    timedOut: outcome.timedOut,
    head: headOf(outcome.output),
    tail: tailOf(outcome.output)
  };
};

/**
 * A verified repair, gated: the patch is always written first, then the gate
 * decides — a refusal gets one follow-up Tirion round, an unreachable or
 * unconfigured gate means patch only, and a pass means the pull request when
 * one is allowed.
 */
const finishRepair = async (
  ctx: RepairContext,
  verification: Verification,
  attempts: number
): Promise<RepairResult> => {
  const patchPath = await writePatch(ctx);
  const gate = await runGate(ctx, ctx.request.runId);
  if (gate.status === "failed") return retryAfterGate(ctx, gate, patchPath, attempts);
  return decideAfterGate(ctx, gate, patchPath, attempts, verification);
};

/** What a gate verdict means for a verified repair whose patch is on disk. */
const decideAfterGate = async (
  ctx: RepairContext,
  gate: GateResult,
  patchPath: string,
  attempts: number,
  verification: Verification
): Promise<RepairResult> => {
  if (gate.status === "unavailable") {
    return repairResult(ctx, "patch-only", attempts, {
      patchPath,
      gate,
      reason: "SonarQube could not be reached, so no pull request was opened"
    });
  }
  if (gate.status === "not-configured") {
    return repairResult(ctx, "patch-only", attempts, {
      patchPath,
      gate,
      reason: "SonarQube is not configured, so no pull request was opened"
    });
  }
  if (ctx.request.noPullRequests !== true && ctx.request.target.pullRequestAllowed) {
    return finishWithPullRequest(ctx, verification, attempts, patchPath, gate);
  }
  return repairResult(ctx, "patch-only", attempts, { patchPath, gate });
};

/**
 * SonarQube refused the change: one more Tirion round with the findings as the
 * brief, then commit, verify, patch and gate again under the key `<runId>-2`.
 * Still refused — or a round with no verified change — means the repair is
 * refused outright: no branch pushed, no pull request.
 */
const retryAfterGate = async (
  ctx: RepairContext,
  gate: GateResult,
  patchPath: string,
  attempts: number
): Promise<RepairResult> => {
  const attempt = await runTirionFor(ctx, gatePrompt(ctx, gate));
  if (attempt.result.reason === "setup" || attempt.result.reason === "limit") {
    return repairResult(ctx, "not-repaired", attempts + 1, { reason: attempt.result.reason, gate, patchPath });
  }
  if (attempt.files.length === 0) {
    return refusedResult(ctx, gate, patchPath, attempts + 1, "the follow-up attempt changed no file");
  }
  ctx.files.push(...attempt.files);
  await commitChange(ctx);
  const generated = await addedGeneratedFiles(ctx);
  if (generated.length > 0) {
    return refusedResult(ctx, gate, patchPath, attempts + 1, generatedReason(generated));
  }
  const settings = await changedManagerSettings(ctx);
  if (settings.length > 0) {
    return refusedResult(ctx, gate, patchPath, attempts + 1, settingsReason(settings));
  }
  const weakened = await weakenedTests(ctx);
  if (weakened.length > 0) {
    return refusedResult(ctx, gate, patchPath, attempts + 1, weakenedReason(weakened));
  }
  const verification = await verifyChange(ctx, attempts + 1);
  if (!verification.ok) {
    return refusedResult(
      ctx,
      gate,
      patchPath,
      attempts + 1,
      "the follow-up change did not pass verification from a fresh clone"
    );
  }
  const secondPatch = await writePatch(ctx);
  const second = await runGate(ctx, `${ctx.request.runId}-2`);
  if (second.status === "failed") {
    return refusedResult(ctx, second, secondPatch, attempts + 1, "SonarQube refused this change");
  }
  return decideAfterGate(ctx, second, secondPatch, attempts + 1, verification);
};

const refusedResult = (
  ctx: RepairContext,
  gate: GateResult,
  patchPath: string,
  attempts: number,
  reason: string
): RepairResult => repairResult(ctx, "refused", attempts, { gate, patchPath, reason });

/** Run the gate for this repair, under this pull request key. */
const runGate = async (ctx: RepairContext, pullRequestKey: string): Promise<GateResult> => {
  const gate = await ctx.gate({
    repo: ctx.request.check.repo,
    dir: ctx.cloneRoot,
    branch: ctx.branch,
    baseSha: ctx.baseSha,
    defaultBranch: ctx.defaultBranch,
    pullRequestKey
  });
  note(ctx, "gate", `${ctx.request.check.repo} gate ${gate.status}`);
  return gate;
};

const finishWithPullRequest = async (
  ctx: RepairContext,
  verification: Verification,
  attempts: number,
  patchPath: string,
  gate: GateResult
): Promise<RepairResult> => {
  await ctx.git({ command: "git", args: ["push", "-u", "origin", ctx.branch], cwd: ctx.cloneRoot });
  note(ctx, "push", `${ctx.request.check.repo} pushed ${ctx.branch}`);
  const pullRequest = await openPullRequest(
    {
      dir: ctx.cloneRoot,
      repo: ctx.request.check.repo,
      branch: ctx.branch,
      title: redactPaths(fixTitle(ctx)),
      body: pullRequestBody(ctx, verification, gate)
    },
    ctx.git
  );
  note(ctx, "pull-request", `${ctx.request.check.repo} ${pullRequest.url}`);
  return repairResult(ctx, "pull-request", attempts, {
    pullRequestUrl: pullRequest.url,
    pullRequestNumber: pullRequest.number,
    patchPath,
    gate
  });
};

/** The pull request body: the clone's own folder reads "." first, then no private path survives. */
const pullRequestBody = (ctx: RepairContext, verification: Verification, gate: GateResult): string =>
  redactPaths(replaceFolder(bodySections(ctx, verification, gate).join("\n"), ctx.cloneRoot, "."));

const bodySections = (ctx: RepairContext, verification: Verification, gate: GateResult): string[] => [
  "## What broke",
  `The overnight check failed at step ${ctx.broke.name} (\`${ctx.broke.command}\`), exit code ${ctx.broke.exitCode}:`,
  "```",
  lastLines(ctx.broke.tail, BROKE_LINES),
  "```",
  "## Cause",
  ctx.request.diagnosis.cause,
  "## What changed",
  ...[...new Set(ctx.files)].map((file) => `- ${file}`),
  "## Proof, from a fresh clone of this branch",
  ...verification.steps.map((step) => `- \`${step.command}\` (${step.name}): passed in ${step.seconds.toFixed(1)}s`),
  "",
  "Opened by Doorknock, an overnight check that clones this repository fresh and runs install, build and test: https://github.com/big14way/doorknock",
  "",
  gateLine(gate)
];


/** The follow-up brief when SonarQube refused the verified change. */
const gatePrompt = (ctx: RepairContext, gate: GateResult): string =>
  [
    `SonarQube refused this change to ${ctx.request.check.repo}.`,
    ...gateBriefLines(gate),
    "Fix the findings above the same way as the original failure.",
    "Do not delete or skip tests, do not weaken lint or type settings, do not add secrets, do not commit.",
    SOURCE_ONLY_LINE,
    "Make the smallest change that fixes this one failure. Do not refactor, do not upgrade anything the failure does not need, and stop as soon as the failing command passes."
  ].join("\n\n");

/** The gate's findings as prompt lines: the failing conditions and the issues. */
const gateBriefLines = (gate: GateResult): string[] => [
  ...(gate.conditions.length === 0
    ? []
    : ["Failing conditions:", ...gate.conditions.map((condition) => `- ${conditionLine(condition)}`)]),
  ...(gate.issues.length === 0
    ? []
    : ["Issues:", ...gate.issues.map((issue) => `- ${issue.rule} ${issue.file}:${issue.line}: ${issue.message}`)])
];

const conditionLine = (condition: GateCondition): string =>
  `${condition.metricKey}: ${condition.actualValue ?? "?"} (needs ${condition.errorThreshold ?? "?"})`;

/** The repair as a patch file, always written, ending with a newline so `git apply` accepts it. */
const writePatch = async (ctx: RepairContext): Promise<string> => {
  const diff = await ctx.git({ command: "git", args: ["diff", ctx.baseSha, "HEAD"], cwd: ctx.cloneRoot });
  const file = join("runs", ctx.request.runId, "repos", ctx.name, "fix.patch");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, withFinalNewline(diff));
  note(ctx, "patch", `${ctx.request.check.repo} patch written to ${file}`);
  return file;
};

/** A final newline, so the saved patch is never cut off at its last line. */
const withFinalNewline = (text: string): string => (text.endsWith("\n") ? text : `${text}\n`);

const repairResult = (
  ctx: RepairContext,
  outcome: RepairOutcome,
  attempts: number,
  extra: { reason?: string; pullRequestUrl?: string; pullRequestNumber?: number; patchPath?: string; gate?: GateResult }
): RepairResult => ({
  repo: ctx.request.check.repo,
  outcome,
  attempts,
  tirion: ctx.usage,
  ...(extra.pullRequestUrl === undefined ? {} : { pullRequestUrl: extra.pullRequestUrl }),
  ...(extra.pullRequestNumber === undefined ? {} : { pullRequestNumber: extra.pullRequestNumber }),
  ...(extra.patchPath === undefined ? {} : { patchPath: extra.patchPath }),
  ...(extra.gate === undefined ? {} : { gate: extra.gate }),
  ...(extra.reason === undefined ? {} : { reason: extra.reason })
});

const addUsage = (usage: TirionUsage, result: TirionResult): TirionUsage => ({
  runs: usage.runs + 1,
  inputTokens: usage.inputTokens + (result.inputTokens ?? 0),
  outputTokens: usage.outputTokens + (result.outputTokens ?? 0),
  costUsd: usage.costUsd + (result.costUsd ?? 0)
});

const note = (ctx: RepairContext, kind: string, message: string, data?: unknown): void => {
  ctx.request.log?.event(kind, message, data);
};

/** Always: node_modules out of the clone, and the verification folder gone. */
const cleanUp = (ctx: RepairContext): void => {
  rmSync(join(ctx.cloneRoot, "node_modules"), { recursive: true, force: true });
  rmSync(join(ctx.projectDir, "node_modules"), { recursive: true, force: true });
  rmSync(ctx.verifyDir, { recursive: true, force: true });
};
