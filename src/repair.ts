import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cacheEnv } from "./childenv.ts";
import { findProjects, planSteps, type PlannedStep } from "./detect.ts";
import { changedFiles, openPullRequest, runCommand, startBranch, type CommandRunner } from "./github.ts";
import type { DoorknockConfig } from "./config.ts";
import type { Diagnosis } from "./diagnose.ts";
import { noGate, type Gate, type GateResult } from "./gate.ts";
import type { RunLog } from "./log.ts";
import { repoName, runStep, safeEnv, tailOf, type RepoCheck, type StepReport } from "./scout.ts";
import { runTirion as runTirionLive, type TirionResult } from "./tirion.ts";
import type { Target } from "./targets.ts";

const TIRION_MS = 30 * 60_000;
const COMMIT_MESSAGE = "Doorknock: overnight repair";
const FAILING_TAIL_LINES = 15;

/** Runs Tirion headlessly; injectable so tests never start the real CLI. */
export type TirionRunner = (request: {
  cwd: string;
  prompt: string;
  model: string;
  timeoutMs: number;
  providerProfile?: string;
  workDir?: string;
}) => Promise<TirionResult>;

/** Verifies a branch from scratch; injectable so tests clone nothing. */
export type CheckAgain = (request: { dir: string; branch: string }) => Promise<Verification>;

/** What a from-scratch verification found: every step's report and the first failure's tail. */
export type Verification = { ok: boolean; failedTail: string; steps: StepReport[] };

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
export type RepairOutcome = "pull-request" | "patch-only" | "not-repaired";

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
  branch: string;
  name: string;
  verifyDir: string;
  broke: StepReport;
  files: string[];
  usage: TirionUsage;
};

/**
 * Repair one broken repository whose clone was kept: run Tirion on a branch,
 * then verify the change from scratch, and finish with a draft pull request
 * when allowed, or a patch file when not. node_modules and the verification
 * folder are always deleted at the end.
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
  const name = repoName(request.check.repo);
  const workDir = dirname(cloneRoot);
  const ctx: RepairContext = {
    request,
    git,
    projectDir,
    cloneRoot,
    workDir,
    baseSha,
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
  while (attempts < ctx.request.config.maxRepairAttempts) {
    attempts += 1;
    const attempt = await runTirionAttempt(ctx, failing, hint);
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
    const verification = await commitAndVerify(ctx, attempts);
    if (verification.ok) return finishRepair(ctx, verification, attempts);
    failing = { ...failing, tail: verification.failedTail };
    hint = "The previous change did not pass verification from a fresh clone.";
  }
  return repairResult(ctx, "not-repaired", attempts, { reason: "no attempt produced a verified repair" });
};

type Attempt = { result: TirionResult; files: string[] };

const runTirionAttempt = async (
  ctx: RepairContext,
  failing: StepReport,
  hint: string
): Promise<Attempt> => {
  const runTirion = ctx.request.runTirion ?? runTirionLive;
  const result = await runTirion({
    cwd: ctx.projectDir,
    prompt: repairPrompt(ctx, failing, hint),
    model: ctx.request.config.model,
    timeoutMs: TIRION_MS,
    providerProfile: ctx.request.config.tirionProviderProfile,
    workDir: ctx.workDir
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

const lastLines = (output: string, count: number): string =>
  output.replace(/\r?\n$/, "").split(/\r?\n/).slice(-count).join("\n");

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
    "Do not delete or skip tests, do not weaken lint or type settings, do not add secrets, do not commit."
  ].join("\n\n");

const commitAndVerify = async (ctx: RepairContext, attempt: number): Promise<Verification> => {
  await ctx.git({ command: "git", args: ["add", "--all"], cwd: ctx.cloneRoot });
  await ctx.git({ command: "git", args: ["commit", "-m", `${COMMIT_MESSAGE} (attempt ${attempt})`], cwd: ctx.cloneRoot });
  note(ctx, "commit", `${ctx.request.check.repo} committed on ${ctx.branch}`);
  const checkAgain = ctx.request.checkAgain ?? verifyFromScratch(ctx);
  const verification = await checkAgain({ dir: ctx.verifyDir, branch: ctx.branch });
  note(ctx, "verify", `${ctx.request.check.repo} verification ${verification.ok ? "passed" : "failed"}`);
  return verification;
};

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
    if (!report.ok) return { ok: false, failedTail: report.tail, steps };
  }
  return { ok: true, failedTail: "", steps };
};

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
    tail: tailOf(outcome.output)
  };
};

const finishRepair = async (
  ctx: RepairContext,
  verification: Verification,
  attempts: number
): Promise<RepairResult> => {
  if (ctx.request.noPullRequests !== true && ctx.request.target.pullRequestAllowed) {
    return finishWithPullRequest(ctx, verification, attempts);
  }
  return finishWithPatch(ctx, attempts);
};

const finishWithPullRequest = async (
  ctx: RepairContext,
  verification: Verification,
  attempts: number
): Promise<RepairResult> => {
  await ctx.git({ command: "git", args: ["push", "-u", "origin", ctx.branch], cwd: ctx.cloneRoot });
  note(ctx, "push", `${ctx.request.check.repo} pushed ${ctx.branch}`);
  const pullRequest = await openPullRequest(
    {
      dir: ctx.cloneRoot,
      repo: ctx.request.check.repo,
      branch: ctx.branch,
      title: `Doorknock: repair ${ctx.request.check.repo}`,
      body: pullRequestBody(ctx, verification),
      draft: true
    },
    ctx.git
  );
  note(ctx, "pull-request", `${ctx.request.check.repo} ${pullRequest.url}`);
  const gate = await (ctx.request.gate ?? noGate)({
    repo: ctx.request.check.repo,
    dir: ctx.cloneRoot,
    branch: ctx.branch,
    pullRequest: pullRequest.number
  });
  note(ctx, "gate", `${ctx.request.check.repo} gate ${gate.status}`);
  return repairResult(ctx, "pull-request", attempts, { pullRequestUrl: pullRequest.url, pullRequestNumber: pullRequest.number, gate });
};

const pullRequestBody = (ctx: RepairContext, verification: Verification): string =>
  [
    "## What broke",
    `The overnight check failed at step ${ctx.broke.name} (\`${ctx.broke.command}\`), exit code ${ctx.broke.exitCode}:`,
    "```",
    ctx.broke.tail,
    "```",
    "## Cause",
    ctx.request.diagnosis.cause,
    "## What changed",
    ...[...new Set(ctx.files)].map((file) => `- ${file}`),
    "## Proof, from a fresh clone of this branch",
    ...verification.steps.map((step) => `- \`${step.command}\` (${step.name}): passed in ${step.seconds.toFixed(1)}s`),
    "",
    "Made by Doorknock's overnight run."
  ].join("\n");

const finishWithPatch = async (ctx: RepairContext, attempts: number): Promise<RepairResult> => {
  const patch = await ctx.git({ command: "git", args: ["diff", ctx.baseSha, "HEAD"], cwd: ctx.cloneRoot });
  const file = join("runs", ctx.request.runId, "repos", ctx.name, "fix.patch");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, patch);
  note(ctx, "patch", `${ctx.request.check.repo} patch written to ${file}`);
  return repairResult(ctx, "patch-only", attempts, { patchPath: file });
};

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
