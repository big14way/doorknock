import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { cacheEnv } from "./childenv.ts";
import { findProjects, planSteps, type PlannedStep } from "./detect.ts";
import { ruleDiagnosis } from "./diagnose.ts";
import { DISK_FULL_REASON, headOf, isDiskFull, runStep, safeEnv, tailOf, type StepOutcome, type StepRunner } from "./scout.ts";

const CLONE_MS = 2 * 60_000;
const GITHUB_PREFIX = "https://github.com/";
const NAME_PATTERN = /^[A-Za-z0-9._-]+$/;
const USAGE = "usage: npm run check -- <owner>/<repo>";

/** How one anonymous check ended. */
export type CheckVerdict =
  | { kind: "works" }
  | { kind: "nothing-to-run" }
  | { kind: "broken"; step: string; sentence: string }
  | { kind: "unchecked"; reason: string };

/** Everything one check needs; the clone and the steps are injectable so tests run neither. */
export type CheckOptions = {
  clone?: StepRunner;
  run?: StepRunner;
};

/** One check's outcome, with the one line it printed per step. */
export type CheckRun = { verdict: CheckVerdict; lines: string[] };

/**
 * Check one public repository without any account: shallow-clone it over https
 * into a fresh folder under the system's temporary folder, run the Scout's
 * install, build and test steps once with private caches, apply only the rules
 * that need no model, and report one verdict. The folder is always deleted.
 */
export async function checkRepository(repo: string, options: CheckOptions = {}): Promise<CheckRun> {
  const root = mkdtempSync(join(tmpdir(), "doorknock-check-"));
  try {
    return await checkInRoot(repo, root, options);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const checkInRoot = async (repo: string, root: string, options: CheckOptions): Promise<CheckRun> => {
  const lines: string[] = [];
  const clone = await cloneRepo(repo, join(root, "repo"), options.clone);
  if (clone.timedOut) return { verdict: { kind: "unchecked", reason: "the clone did not finish in time" }, lines };
  if (clone.exitCode !== 0) return { verdict: { kind: "unchecked", reason: lastLineOf(clone.output) }, lines };
  const projectDir = findProjects(join(root, "repo"))[0] ?? null;
  if (projectDir === null) return { verdict: { kind: "nothing-to-run" }, lines };
  const verdict = await runSteps(projectDir, cacheEnv(join(root, "cache")), options.run ?? runStep, lines);
  return { verdict, lines };
};

/** Shallow-clone the repository over https, with no login and no token. */
const cloneRepo = (repo: string, dir: string, clone: StepRunner = runStep): Promise<StepOutcome> =>
  clone({
    command: "git",
    args: ["clone", "--depth", "1", `${GITHUB_PREFIX}${repo}.git`, dir],
    cwd: tmpdir(),
    timeoutMs: CLONE_MS,
    env: safeEnv()
  });

/** Run the planned steps once, one line each, and say how the check ended. */
const runSteps = async (
  projectDir: string,
  caches: Record<string, string>,
  run: StepRunner,
  lines: string[]
): Promise<CheckVerdict> => {
  const steps = planSteps(projectDir);
  const env = { ...safeEnv(), ...caches };
  for (const step of steps) {
    const ran = await runOnce(step, projectDir, env, run);
    lines.push(`${step.name} ${ran.ok ? "passed" : "failed"} (${Math.round(ran.seconds)} s)`);
    if (!ran.ok) return failedVerdict(step, ran.outcome);
  }
  return steps.length === 1 ? { kind: "nothing-to-run" } : { kind: "works" };
};

type RanStep = { ok: boolean; seconds: number; outcome: StepOutcome };

const runOnce = async (
  step: PlannedStep,
  projectDir: string,
  env: Record<string, string>,
  run: StepRunner
): Promise<RanStep> => {
  const startedAt = Date.now();
  const outcome = await run({ command: step.command, args: step.args, cwd: projectDir, timeoutMs: step.timeoutMs, env });
  return { ok: outcome.exitCode === 0 && !outcome.timedOut, seconds: (Date.now() - startedAt) / 1000, outcome };
};

/** What a failing step means for the check: this machine's fault, or the repository's. */
const failedVerdict = (step: PlannedStep, outcome: StepOutcome): CheckVerdict => {
  if (outcome.missing) return { kind: "unchecked", reason: `the ${step.command} command is not installed` };
  if (isDiskFull(outcome.output)) return { kind: "unchecked", reason: DISK_FULL_REASON };
  return { kind: "broken", step: step.name, sentence: breakSentence(outcome) };
};

/** The rule sentence for a failing step, or the last line of its output. */
const breakSentence = (outcome: StepOutcome): string => {
  const rule = ruleDiagnosis({ head: headOf(outcome.output), tail: tailOf(outcome.output) });
  return rule?.cause ?? lastLineOf(outcome.output);
};

/** The last non-empty line of an output. */
const lastLineOf = (output: string): string =>
  output.split(/\r?\n/).findLast((line) => line.trim() !== "") ?? "the step produced no output";

/** The "owner/name" of the argument: a plain owner/name, or a full https://github.com URL. */
export const parseRepoArg = (arg: string): string | null => {
  const path = arg.startsWith(GITHUB_PREFIX) ? arg.slice(GITHUB_PREFIX.length) : arg;
  const trimmed = path.endsWith("/") ? path.slice(0, -1) : path;
  const bare = trimmed.endsWith(".git") ? trimmed.slice(0, -4) : trimmed;
  const parts = bare.split("/");
  return parts.length === 2 && parts.every(isPlainName) ? bare : null;
};

const isPlainName = (part: string): boolean =>
  part !== "." && part !== ".." && NAME_PATTERN.test(part);

/** The one verdict line the check ends with. */
export const verdictLine = (repo: string, verdict: CheckVerdict): string => {
  if (verdict.kind === "works") return `${repo}: works`;
  if (verdict.kind === "nothing-to-run") return `${repo}: has nothing to run`;
  if (verdict.kind === "broken") return `${repo}: stopped working at ${verdict.step}: ${verdict.sentence}`;
  return `${repo}: could not be checked: ${verdict.reason}`;
};

/** 0 for works and nothing to run, 1 for stopped working, 2 for could not be checked. */
export const exitCodeOf = (verdict: CheckVerdict): number => {
  if (verdict.kind === "broken") return 1;
  return verdict.kind === "unchecked" ? 2 : 0;
};

const main = async (): Promise<void> => {
  const arg = process.argv.slice(2).at(-1);
  const repo = arg === undefined ? null : parseRepoArg(arg);
  if (repo === null) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  const { verdict, lines } = await checkRepository(repo);
  for (const line of lines) console.log(line);
  console.log(verdictLine(repo, verdict));
  process.exitCode = exitCodeOf(verdict);
};

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) await main();
