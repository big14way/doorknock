import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cacheEnv } from "./childenv.ts";
import { detectManager, findProjects, planSteps, type PackageManager, type PlannedStep } from "./detect.ts";
import { cloneFresh } from "./github.ts";
import { redactPaths, type RunLog } from "./log.ts";

/** One command to run inside a checked clone, with the stripped environment. */
export type StepRequest = {
  command: string;
  args: string[];
  cwd: string;
  timeoutMs: number;
  env: Record<string, string>;
};

/** What became of one command: its exit code, output, and why it stopped. */
export type StepOutcome = { exitCode: number; timedOut: boolean; missing: boolean; output: string };

/** Runs one command; injectable so tests start no real process. */
export type StepRunner = (request: StepRequest) => Promise<StepOutcome>;

/** Clones a repo into a folder; injectable so tests clone nothing. */
export type Clone = (request: { repo: string; dir: string }) => Promise<void>;

/** One step of the report: what ran and how it went. */
export type StepReport = {
  name: string;
  command: string;
  ok: boolean;
  exitCode: number;
  seconds: number;
  timedOut: boolean;
  /** The first 20 lines of the output, where npm prints the line that says why it refused. */
  head: string;
  tail: string;
};

/** How one repository's check ended. */
export type RepoStatus = "works" | "broken" | "nothing-to-run" | "tool-missing";

/** The check result for one repository. */
export type RepoCheck = {
  repo: string;
  projectDir: string | null;
  manager: PackageManager | null;
  status: RepoStatus;
  steps: StepReport[];
  /** True when a step failed because this machine's disk was full: the repository itself was never checked. */
  diskFull?: true;
};

/** Everything checkRepo needs for one repository. */
export type CheckRepoRequest = {
  repo: string;
  runId: string;
  workDir: string;
  run?: StepRunner;
  clone?: Clone;
  log?: RunLog;
};

const TAIL_LINES = 60;
const HEAD_LINES = 20;
const PASS_THROUGH_KEYS = ["PATH", "HOME", "LANG", "TMPDIR"];
const DISK_FULL_MARKS = ["ENOSPC", "no space left on device"];

/** The recorded reason when a step failed only because this machine's disk was full. */
export const DISK_FULL_REASON = "this machine's disk was full";

/**
 * Check one repository: clone it fresh into `<workDir>/<name>`, run the planned
 * steps on the first project found, stopping at the first failure. The clone's
 * node_modules is removed, and the clone itself unless it is broken.
 */
export async function checkRepo(request: CheckRepoRequest): Promise<RepoCheck> {
  const name = repoName(request.repo);
  const cloneDir = join(request.workDir, name);
  await (request.clone ?? cloneFresh)({ repo: request.repo, dir: cloneDir });
  const projectDir = findProjects(cloneDir)[0] ?? null;
  const check = projectDir === null
    ? emptyCheck(request.repo)
    : await checkProject(checkContext(request, name, projectDir));
  tidyClone(cloneDir, projectDir, check.status);
  request.log?.event("repo", `${request.repo} ${check.status}`, { repo: request.repo, status: check.status });
  return check;
}

/** The last path segment of "owner/name". */
export const repoName = (repo: string): string => repo.split("/").pop() ?? repo;

const emptyCheck = (repo: string): RepoCheck => ({
  repo,
  projectDir: null,
  manager: null,
  status: "nothing-to-run",
  steps: []
});

/** What one step needs while it runs. */
type CheckContext = {
  repo: string;
  runId: string;
  name: string;
  workDir: string;
  projectDir: string;
  run: StepRunner;
  log?: RunLog;
};

const checkContext = (request: CheckRepoRequest, name: string, projectDir: string): CheckContext => ({
  repo: request.repo,
  runId: request.runId,
  name,
  workDir: request.workDir,
  projectDir,
  run: request.run ?? runStep,
  log: request.log
});

const checkProject = async (ctx: CheckContext): Promise<RepoCheck> => {
  const steps: StepReport[] = [];
  let status: RepoStatus = "works";
  let diskFull = false;
  for (const step of planSteps(ctx.projectDir)) {
    const { outcome, report } = await runStepOnce(ctx, step);
    if (outcome.missing) {
      status = "tool-missing";
      break;
    }
    steps.push(report);
    if (report.ok) continue;
    diskFull = isDiskFull(outcome.output);
    status = diskFull ? "tool-missing" : "broken";
    break;
  }
  if (status === "works" && steps.length === 1) status = "nothing-to-run";
  return {
    repo: ctx.repo,
    projectDir: ctx.projectDir,
    manager: detectManager(ctx.projectDir),
    status,
    steps,
    ...(diskFull ? { diskFull: true } : {})
  };
};

/** True when a step's output says the machine's disk was full: that says nothing about the repository. */
export const isDiskFull = (output: string): boolean =>
  DISK_FULL_MARKS.some((mark) => output.includes(mark));

const runStepOnce = async (
  ctx: CheckContext,
  step: PlannedStep
): Promise<{ outcome: StepOutcome; report: StepReport }> => {
  const startedAt = Date.now();
  const outcome = await ctx.run(stepRequest(ctx, step));
  writeStepLog(ctx, step.name, outcome.output);
  noteStep(ctx, step, outcome);
  return {
    outcome,
    report: {
      name: step.name,
      command: step.command,
      ok: outcome.exitCode === 0 && !outcome.timedOut,
      exitCode: outcome.exitCode,
      seconds: (Date.now() - startedAt) / 1000,
      timedOut: outcome.timedOut,
      head: headOf(outcome.output),
      tail: tailOf(outcome.output)
    }
  };
};

/** A step runs with the safe environment plus this run's package caches inside the work folder. */
const stepRequest = (ctx: CheckContext, step: PlannedStep): StepRequest => ({
  command: step.command,
  args: step.args,
  cwd: ctx.projectDir,
  timeoutMs: step.timeoutMs,
  env: { ...safeEnv(), ...cacheEnv(ctx.workDir) }
});

/** Each step's full output lands in runs/<runId>/repos/<name>/<step>.log, without the home folder. */
const writeStepLog = (ctx: CheckContext, step: string, output: string): void => {
  const dir = join("runs", ctx.runId, "repos", ctx.name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${step}.log`), redactPaths(output));
};

const noteStep = (ctx: CheckContext, step: PlannedStep, outcome: StepOutcome): void => {
  ctx.log?.event("step", `${ctx.repo} ${step.name} ${outcome.exitCode === 0 ? "passed" : "failed"}`, {
    repo: ctx.repo,
    step: step.name,
    exitCode: outcome.exitCode,
    timedOut: outcome.timedOut
  });
};

/** Remove node_modules from the clone, and the clone itself unless it is broken. */
const tidyClone = (cloneDir: string, projectDir: string | null, status: RepoStatus): void => {
  rmSync(join(cloneDir, "node_modules"), { recursive: true, force: true });
  if (projectDir !== null && projectDir !== cloneDir) {
    rmSync(join(projectDir, "node_modules"), { recursive: true, force: true });
  }
  if (status !== "broken") rmSync(cloneDir, { recursive: true, force: true });
};

/** Only PATH, HOME, LANG, TMPDIR and CI=1 reach the checked repository. */
export const safeEnv = (): Record<string, string> => {
  const env: Record<string, string> = { CI: "1" };
  for (const key of PASS_THROUGH_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
};

/** The first 20 lines of a step's combined output, next to the tail. */
export const headOf = (output: string): string =>
  output.split(/\r?\n/).slice(0, HEAD_LINES).join("\n");

/** The last 60 lines of a step's combined output. */
export const tailOf = (output: string): string =>
  output.replace(/\r?\n$/, "").split(/\r?\n/).slice(-TAIL_LINES).join("\n");

/** The real runner: spawn with the given environment and kill on timeout. */
export const runStep: StepRunner = ({ command, args, cwd, timeoutMs, env }) =>
  new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env });
    let output = "";
    let timedOut = false;
    const collect = (chunk: Buffer): void => {
      output += chunk.toString();
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    const finish = (outcome: StepOutcome): void => {
      clearTimeout(timer);
      resolve(outcome);
    };
    child.once("error", (error) =>
      finish({ exitCode: -1, timedOut: false, missing: isMissing(error), output: String(error) }));
    child.once("exit", (code) =>
      finish({ exitCode: code ?? -1, timedOut, missing: false, output }));
  });

const isMissing = (error: NodeJS.ErrnoException): boolean => error.code === "ENOENT";
