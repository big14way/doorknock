import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep } from "@future-agi/omega-core";
import type { AgentWorkflowRunOutput } from "@future-agi/omega-core";
import type { DoorknockConfig } from "./config.ts";
import { diagnose, ruleDiagnosis, type Ask, type Diagnosis, type DiagnosisKind } from "./diagnose.ts";
import type { GateResult } from "./gate.ts";
import { openRunLog, type RunLog } from "./log.ts";
import { repairRepo, type RepairOutcome, type RepairRequest, type RepairResult, type TirionUsage } from "./repair.ts";
import { checkRepo, DISK_FULL_REASON, repoName, type CheckRepoRequest, type Clone, type RepoCheck, type RepoStatus, type StepReport } from "./scout.ts";
import { openState, toolJournal } from "./state.ts";
import type { Target } from "./targets.ts";

const RETRY_MS = 2 * 60_000;
const NO_USAGE: TirionUsage = { runs: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };

/** The recorded reason when a repository is only checked because the night's Tirion budget was used up. */
export const BUDGET_USED_UP = "the night's Tirion budget was used up";

/** The Scout's answer: the check that counts, and whether the first check failed. */
export type ScoutResult = { check: RepoCheck; failedOnce: boolean };

/** The Fixer's outcome as the workflow carries it between steps: every field present. */
export type RepairDone = {
  outcome: RepairOutcome;
  attempts: number;
  pullRequestUrl: string | null;
  pullRequestNumber: number | null;
  patchPath: string | null;
  gate: GateResult | null;
  reason: string | null;
  tirion: TirionUsage;
};

/** How one repository's crew ended: a repair outcome, or no repair was attempted. */
export type CrewOutcome = RepairOutcome | "no-repair";

/** One repository's whole night, and everything the morning report needs. */
export type CrewResult = {
  repo: string;
  status: RepoStatus;
  cause: string | null;
  kind: DiagnosisKind | null;
  outcome: CrewOutcome;
  reason: string | null;
  pullRequestUrl: string | null;
  pullRequestNumber: number | null;
  patchPath: string | null;
  gate: GateResult | null;
  failedOnce: boolean;
  seconds: number;
  tirion: TirionUsage;
};

/** Checks one repository; injectable so tests start no clone. */
export type Check = (request: CheckRepoRequest) => Promise<RepoCheck>;

/** Repairs one repository; injectable so tests run no real Tirion. */
export type Fix = (request: RepairRequest) => Promise<RepairResult>;

/** Everything one crew run needs. */
export type CrewRequest = {
  runId: string;
  target: Target;
  config: DoorknockConfig;
  workDir?: string;
  stateDir?: string;
  log?: RunLog;
  /** Which pass this is; the second and later passes get their own workflow thread. */
  pass?: number;
  check?: Check;
  ask?: Ask;
  fix?: Fix;
  sleep?: (ms: number) => Promise<void>;
  /** Re-check only: the Fixer returns null, so a repository is repaired at most once a night. */
  checkOnly?: boolean;
  /** Why no repair is attempted when the crew only checks; recorded in the result. */
  checkOnlyReason?: string;
  /** Every repair ends as a saved patch, whatever the config or target says. */
  noPullRequests?: boolean;
  /** The clone the Scout uses instead of `gh repo clone`: plain git over https, as a checks-only night needs. */
  clone?: Clone;
  /** Diagnose with the fixed rules only, no Omega agent: as a checks-only night needs. */
  rulesOnly?: boolean;
};

/** What every step of the crew works with. */
type CrewDeps = {
  runId: string;
  target: Target;
  config: DoorknockConfig;
  workDir: string;
  log: RunLog;
  check: Check;
  ask?: Ask;
  fix: Fix;
  sleep: (ms: number) => Promise<void>;
  checkOnly: boolean;
  /** Why no repair runs, when the crew only checks. */
  checkOnlyReason: string | null;
  noPullRequests: boolean;
  /** The clone the Scout uses, when the night brings its own. */
  clone?: Clone;
  /** The fixed rules answer the diagnosis alone: no Omega agent. */
  rulesOnly: boolean;
};

/**
 * One repository's crew: the Scout checks it, the Diagnoser names the break,
 * the Fixer repairs it through Tirion, and the Reporter writes the result event.
 * Every step is its own checkpoint, so after a kill the same thread resumes with
 * the finished steps skipped.
 */
const crewWorkflow = defineWorkflow({
  id: "night-shift-crew",
  name: "Night Shift crew",
  description: "One repository through the night shift: scout, diagnoser, fixer, reporter.",
  steps: [
    inputStep(),
    toolStep("scout", "crew_scout", {
      label: "Scout",
      arguments: { repo: "{{input.repo}}", runId: "{{input.runId}}", workDir: "{{input.workDir}}" }
    }),
    toolStep("diagnoser", "crew_diagnoser", {
      label: "Diagnoser",
      arguments: { repo: "{{input.repo}}", scout: "{{nodes.scout.content}}" }
    }),
    toolStep("fixer", "crew_fixer", {
      label: "Fixer",
      arguments: {
        runId: "{{input.runId}}",
        scout: "{{nodes.scout.content}}",
        diagnosis: "{{nodes.diagnoser.content}}"
      }
    }),
    toolStep("reporter", "crew_reporter", {
      label: "Reporter",
      arguments: {
        repo: "{{input.repo}}",
        startedAt: "{{input.startedAt}}",
        scout: "{{nodes.scout.content}}",
        diagnosis: "{{nodes.diagnoser.content}}",
        repair: "{{nodes.fixer.content}}"
      }
    }),
    outputStep("final", { inputFrom: "nodes.reporter.content" })
  ]
}).workflow;

/**
 * Run (or, after a crash, resume) one repository's crew. The thread id is
 * `<runId>/<name>` for the first pass and `<runId>/<name>-<pass>` for the
 * later passes, so a requeue or a follow-up round starts a fresh workflow
 * while a killed pass resumes where it stopped.
 */
export async function runCrew(request: CrewRequest): Promise<CrewResult> {
  const log = request.log ?? openRunLog(request.runId);
  const deps = crewDeps(request, log);
  const { checkpointer } = openState(request.stateDir);
  const app = createOmega({
    tools: crewTools(deps),
    journal: toolJournal(request.stateDir, threadOf(request))
  });
  const input = {
    runId: request.runId,
    repo: request.target.repo,
    workDir: deps.workDir,
    startedAt: Date.now()
  };
  try {
    const run = await app.runWorkflow(crewWorkflow, input, { threadId: threadOf(request), checkpointer });
    return crewOutput(request.target.repo, run);
  } finally {
    removeRepoFolder(deps.workDir, request.target.repo);
  }
}

/** Once the crew has finished with a repository, whatever the outcome, its folder in the work space is gone. */
const removeRepoFolder = (workDir: string, repo: string): void => {
  rmSync(join(workDir, repoName(repo)), { recursive: true, force: true });
};

const crewDeps = (request: CrewRequest, log: RunLog): CrewDeps => ({
  runId: request.runId,
  target: request.target,
  config: request.config,
  workDir: request.workDir ?? ".work",
  log,
  check: request.check ?? checkRepo,
  ask: request.ask,
  fix: request.fix ?? repairRepo,
  sleep: request.sleep ?? sleepMs,
  checkOnly: request.checkOnly === true,
  checkOnlyReason: request.checkOnlyReason ?? null,
  noPullRequests: request.noPullRequests === true,
  clone: request.clone,
  rulesOnly: request.rulesOnly === true
});

const threadOf = (request: CrewRequest): string => {
  const base = `${request.runId}/${repoName(request.target.repo)}`;
  return request.pass !== undefined && request.pass > 1 ? `${base}-${request.pass}` : base;
};

const crewOutput = (repo: string, run: AgentWorkflowRunOutput): CrewResult => {
  if (run.status !== "succeeded" || typeof run.output !== "object" || run.output === null) {
    throw new Error(crewFailure(repo, run));
  }
  return run.output as CrewResult;
};

/** Why a crew workflow did not complete: its status, the failing step, and that step's error message. */
const crewFailure = (repo: string, run: AgentWorkflowRunOutput): string => {
  const failed = run.steps.findLast((step) => step.status === "failed");
  const where = failed === undefined ? "" : ` at step ${failed.nodeId}`;
  const why = failed?.error ?? run.statusReason ?? "no step reported an error";
  return `the crew workflow for ${repo} ended ${run.status}${where}: ${why}`;
};

/** Scout: a failure counts as broken only when it happens twice. */
const scoutStep = async (
  deps: CrewDeps,
  input: { repo: string; runId: string; workDir: string }
): Promise<ScoutResult> => {
  const first = await checkOnce(deps, input);
  if (first.status !== "broken") return { check: first, failedOnce: false };
  await deps.sleep(RETRY_MS);
  const second = await checkOnce(deps, input);
  if (second.status === "broken") return { check: second, failedOnce: false };
  deps.log.event("scout", `${input.repo} failed once, passed on the second try`);
  return { check: second, failedOnce: true };
};

const checkOnce = (
  deps: CrewDeps,
  input: { repo: string; runId: string; workDir: string }
): Promise<RepoCheck> =>
  deps.check({
    repo: input.repo,
    runId: input.runId,
    workDir: input.workDir,
    log: deps.log,
    ...(deps.clone === undefined ? {} : { clone: deps.clone })
  });

/** Diagnoser: names the break, or null when the repository is not broken. */
const diagnoseStep = async (
  deps: CrewDeps,
  input: { repo: string; scout: ScoutResult }
): Promise<Diagnosis | null> => {
  const failing = failingStep(input.scout.check);
  if (failing === null) return null;
  if (deps.rulesOnly) return rulesOnlyDiagnosis(failing);
  const facts = projectFacts(input.scout.check.projectDir);
  return diagnose({
    repo: input.repo,
    command: failing.command,
    exitCode: failing.exitCode,
    head: failing.head,
    tail: failing.tail,
    scripts: facts.scripts,
    dependencies: facts.dependencies,
    model: deps.config.model
  }, deps.ask);
};

/** A checks-only diagnosis: the fixed rules answer, or "not diagnosed" when none applies. */
const rulesOnlyDiagnosis = (failing: StepReport): Diagnosis =>
  ruleDiagnosis({ head: failing.head, tail: failing.tail }) ?? NOT_DIAGNOSED;

/** What a checks-only night records when no fixed rule names the break. */
const NOT_DIAGNOSED: Diagnosis = {
  cause: "not diagnosed (checks only)",
  kind: "checker",
  repairable: false,
  brief: ""
};

/** The step that broke the check: the last one that did not pass, null when nothing is broken. */
const failingStep = (check: RepoCheck): StepReport | null => {
  if (check.status !== "broken") return null;
  return check.steps.findLast((step) => !step.ok) ?? null;
};

/** package.json as the Diagnoser needs it: script names and dependency names. */
const projectFacts = (projectDir: string | null): { scripts: string[]; dependencies: string[] } => {
  if (projectDir === null) return { scripts: [], dependencies: [] };
  let pkg: { scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  try {
    pkg = JSON.parse(readFileSync(join(projectDir, "package.json"), "utf8"));
  } catch {
    return { scripts: [], dependencies: [] };
  }
  return {
    scripts: Object.keys(pkg.scripts ?? {}),
    dependencies: [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]
  };
};

/** Fixer: the only step that edits the checked repository, through Tirion. */
const fixStep = async (
  deps: CrewDeps,
  input: { runId: string; scout: ScoutResult; diagnosis: Diagnosis | null }
): Promise<RepairDone | null> => {
  if (deps.checkOnly || input.diagnosis === null || !input.diagnosis.repairable) return null;
  const repair = await deps.fix({
    check: input.scout.check,
    diagnosis: input.diagnosis,
    target: deps.target,
    config: deps.config,
    runId: input.runId,
    log: deps.log,
    noPullRequests: deps.noPullRequests
  });
  return repairDone(repair);
};

const repairDone = (repair: RepairResult): RepairDone => ({
  outcome: repair.outcome,
  attempts: repair.attempts,
  pullRequestUrl: repair.pullRequestUrl ?? null,
  pullRequestNumber: repair.pullRequestNumber ?? null,
  patchPath: repair.patchPath ?? null,
  gate: repair.gate ?? null,
  reason: repair.reason ?? null,
  tirion: repair.tirion
});

/** Reporter: one "result" event with everything the morning report needs. */
type CrewReportInput = {
  repo: string;
  startedAt: number;
  scout: ScoutResult;
  diagnosis: Diagnosis | null;
  repair: RepairDone | null;
};

const reportStep = async (deps: CrewDeps, input: CrewReportInput): Promise<CrewResult> => {
  const result = crewResult(input, deps.checkOnlyReason);
  deps.log.event("result", resultLine(result), result);
  return result;
};

/** One result line: what happened to the repository — and, when it broke, to its repair. */
export const resultLine = (result: CrewResult): string =>
  result.status === "broken" ? `${result.repo} broken, ${fateOf(result)}` : `${result.repo} ${result.status}`;

/** What became of a broken repository's repair: kept, refused by SonarQube, or not repaired. */
const fateOf = (result: CrewResult): string => {
  if (isKeptRepair(result)) return "repaired";
  return result.outcome === "refused" ? "repair refused by SonarQube" : "not repaired";
};

/** A repair the night kept: a pull request, or a saved patch. */
const isKeptRepair = (result: CrewResult): boolean =>
  result.outcome === "pull-request" || result.outcome === "patch-only";

const crewResult = (input: CrewReportInput, noRepairReason: string | null): CrewResult => ({
  repo: input.repo,
  status: input.scout.check.status,
  cause: input.diagnosis?.cause ?? null,
  kind: input.diagnosis?.kind ?? null,
  outcome: input.repair === null ? "no-repair" : input.repair.outcome,
  reason: input.repair?.reason ?? diskFullReason(input.scout.check) ?? noRepairReason,
  pullRequestUrl: input.repair?.pullRequestUrl ?? null,
  pullRequestNumber: input.repair?.pullRequestNumber ?? null,
  patchPath: input.repair?.patchPath ?? null,
  gate: input.repair?.gate ?? null,
  failedOnce: input.scout.failedOnce,
  seconds: (Date.now() - input.startedAt) / 1_000,
  tirion: input.repair?.tirion ?? NO_USAGE
});

/** The recorded reason when the check never happened because this machine's disk was full. */
const diskFullReason = (check: RepoCheck): string | null =>
  check.diskFull === true ? DISK_FULL_REASON : null;

/** The result written when the crew workflow itself did not complete: the repository could not be checked. */
export const uncheckedResult = (repo: string, reason: string): CrewResult => ({
  repo,
  status: "tool-missing",
  cause: null,
  kind: null,
  outcome: "no-repair",
  reason,
  pullRequestUrl: null,
  pullRequestNumber: null,
  patchPath: null,
  gate: null,
  failedOnce: false,
  seconds: 0,
  tirion: NO_USAGE
});

const OBJECT_SCHEMA = { type: "object" };
const OBJECT_OR_NULL_SCHEMA = { anyOf: [{ type: "object" }, { type: "null" }] };

const crewTools = (deps: CrewDeps) => [
  tool({
    name: "crew_scout",
    description: "Check one repository from a fresh clone; a failure counts as broken only when it happens twice.",
    annotations: { readOnly: true },
    inputSchema: { repo: "string", runId: "string", workDir: "string" },
    execute: (input: { repo: string; runId: string; workDir: string }) => scoutStep(deps, input)
  }),
  tool({
    name: "crew_diagnoser",
    description: "Diagnose the failing step of a broken repository; null when it is not broken.",
    annotations: { readOnly: true },
    inputSchema: { repo: "string", scout: OBJECT_SCHEMA },
    execute: (input: { repo: string; scout: ScoutResult }) => diagnoseStep(deps, input)
  }),
  tool({
    name: "crew_fixer",
    description: "Repair a repairable repository through Tirion; null when there is nothing to repair.",
    // idempotent: the repair resets its own branch before it starts, so a repeat after a kill is safe.
    annotations: { idempotent: true },
    inputSchema: { runId: "string", scout: OBJECT_SCHEMA, diagnosis: OBJECT_OR_NULL_SCHEMA },
    execute: (input: { runId: string; scout: ScoutResult; diagnosis: Diagnosis | null }) => fixStep(deps, input)
  }),
  tool({
    name: "crew_reporter",
    description: "Write the repository's result event to the run log.",
    // idempotent: the latest result event for a repository is the one that counts.
    annotations: { idempotent: true },
    inputSchema: {
      repo: "string",
      startedAt: "number",
      scout: OBJECT_SCHEMA,
      diagnosis: OBJECT_OR_NULL_SCHEMA,
      repair: OBJECT_OR_NULL_SCHEMA
    },
    execute: (input: CrewReportInput) => reportStep(deps, input)
  })
];

const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });
