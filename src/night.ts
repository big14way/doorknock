import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig, type DoorknockConfig } from "./config.ts";
import { BUDGET_USED_UP, resultLine, runCrew, uncheckedResult, type CrewRequest, type CrewResult } from "./crew.ts";
import { cloneAnonymously, pullRequestState, runCommand, workFolder, type PullRequestState } from "./github.ts";
import { isRunId, openRunLog, type RunLog } from "./log.ts";
import { asResult, countLine, isRepaired, latestResults, readEvents, writeMorningReport, type RunEvent } from "./report.ts";
import { repoName } from "./scout.ts";
import { runTirion } from "./tirion.ts";
import { listTargets, type Target } from "./targets.ts";

const DEFAULT_MIN_HOURS = 6;
const HOUR_MS = 3_600_000;
const ROUND_MS = 30 * 60_000;
const HEARTBEAT_MS = 10 * 60_000;
const MAX_REQUEUES = 2;
const PAUSE_MS: Record<string, number> = { network: 5 * 60_000, limit: 20 * 60_000 };
const PREFLIGHT_MS = 2 * 60_000;
const CLEAR_CACHE_BYTES = 4 * 1024 ** 3;
const LOW_DISK_BYTES = 2 * 1024 ** 3;
const READY_PROMPT = "Reply with the single word ready.";
/** Why a checks-only night records no repair. */
const CHECKS_ONLY_REASON = "checks only";
/** The line a checks-only night's report carries under its count line. */
const CHECKS_ONLY_NOTE = "Checks only: no repairs were attempted.";

/** Lists the night's targets; injectable so tests run no `gh`. */
export type ListTargets = (config: DoorknockConfig) => Promise<Target[]>;

/** Runs one repository's crew and writes its result event; injectable so tests run no clone. */
export type RunCrew = (request: CrewRequest) => Promise<CrewResult>;

/** Reads one pull request's state; injectable so tests run no `gh`. */
export type PrState = (request: { repo: string; number: number }) => Promise<PullRequestState>;

/** What the preflight found: gh is authenticated, and Tirion answers a one-line prompt. */
export type PreflightReport = { gh: boolean; tirion: boolean };

/** Everything the preflight checks; injectable so tests start no `gh` and no Tirion. */
export type Preflight = (config: DoorknockConfig) => Promise<PreflightReport>;

/** Reads a folder's free space in bytes; injectable so tests touch no filesystem. */
export type DiskFree = (dir: string) => number;

/** Checks that plain git runs; injectable so tests start no git. */
export type GitCheck = () => Promise<boolean>;

/** What one night needs beyond its command-line options. */
export type NightOptions = {
  runId: string;
  config: DoorknockConfig;
  minHours?: number;
  only?: string[];
  limit?: number;
  runsDir?: string;
  list?: ListTargets;
  crew?: RunCrew;
  prState?: PrState;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  /** Every repair ends as a saved patch: no branch pushed, no pull request opened. */
  noPullRequests?: boolean;
  /** The whole night runs checks only: no repairs, no model, no `gh`; it needs `--only`. */
  checksOnly?: boolean;
  /** The preflight checks; injectable so tests start no `gh` and no Tirion. */
  preflight?: Preflight;
  /** The git check the checks-only preflight runs; injectable so tests start no git. */
  gitCheck?: GitCheck;
  /** Reads the work folder's free space in bytes; injectable so tests touch no filesystem. */
  diskFree?: DiskFree;
  /** Deletes the run's package caches under the work folder; injectable so tests touch no filesystem. */
  clearCache?: () => void;
};

/** Everything one running night holds after its options are filled in. */
type Night = {
  options: NightOptions;
  runsDir: string;
  log: RunLog;
  clock: () => Date;
  sleep: (ms: number) => Promise<void>;
  crew: RunCrew;
  /** True when the whole night runs checks only: no repairs, no model, no `gh`. */
  checksOnly: boolean;
  /** True when no repair may run for the rest of the night: Tirion is not set up. */
  repairsOff: boolean;
  /** True when the night stopped early, so follow-up rounds are skipped. */
  stoppedEarly: boolean;
};

/**
 * Work one night shift: preflight the tools, load (or reuse) the queue, work
 * through it one repository at a time, requeue network failures and provider
 * limits, hold follow-up rounds until the minimum hours are up, then write the
 * morning report and log the totals.
 */
export async function runNight(options: NightOptions): Promise<void> {
  // the work folder must exist before the first disk check reads its free space
  mkdirSync(workFolder(), { recursive: true });
  const night: Night = {
    options,
    runsDir: options.runsDir ?? "runs",
    log: openRunLog(options.runId, options.runsDir ?? "runs"),
    clock: options.now ?? ((): Date => new Date()),
    sleep: options.sleep ?? sleepMs,
    crew: options.crew ?? runCrew,
    checksOnly: options.checksOnly === true,
    repairsOff: false,
    stoppedEarly: false
  };
  withStopSignals(night);
  try {
    const queue = await loadQueue(night);
    const done = doneRepos(eventsOf(night));
    logStart(night, queue, done);
    await preflight(night);
    await workQueue(night, [...queue], done);
    if (!night.stoppedEarly) await followUpRounds(night, queue);
    writeReport(night);
    night.log.event("finished", `finished: ${countLine(resultsOf(night))}`);
  } finally {
    withoutStopSignals();
  }
}

/** The real preflight: `gh auth status` succeeds, and Tirion answers from an empty folder. */
export const runPreflight: Preflight = async (config) => ({
  gh: await ghAuthenticated(),
  tirion: await tirionReady(config)
});

const ghAuthenticated = async (): Promise<boolean> => {
  try {
    await runCommand({ command: "gh", args: ["auth", "status"], cwd: "." });
    return true;
  } catch {
    return false;
  }
};

/** The real git check: `git --version` runs. */
const gitVersionOk: GitCheck = async (): Promise<boolean> => {
  try {
    await runCommand({ command: "git", args: ["--version"], cwd: "." });
    return true;
  } catch {
    return false;
  }
};

const tirionReady = async (config: DoorknockConfig): Promise<boolean> => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-preflight-"));
  try {
    const answer = await runTirion({
      cwd: dir,
      prompt: READY_PROMPT,
      model: config.model,
      timeoutMs: PREFLIGHT_MS,
      providerProfile: config.tirionProviderProfile,
      workDir: workFolder(),
      maxModelRequests: config.tirionMaxModelRequests
    });
    return answer.ok;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

/** Run the preflight and log what passed; a Tirion that is not set up means checks only. */
const preflight = async (night: Night): Promise<void> => {
  if (night.checksOnly) return checksPreflight(night);
  const check = night.options.preflight ?? runPreflight;
  const report = await check(night.options.config);
  night.log.event("preflight", `preflight: ${preflightLine(report)}`, report);
  if (report.tirion) return;
  turnRepairsOff(night, null);
};

/** The checks-only preflight: git runs, and nothing else is checked — no `gh`, no Tirion. */
const checksPreflight = async (night: Night): Promise<void> => {
  const git = await (night.options.gitCheck ?? gitVersionOk)();
  night.log.event("preflight", `preflight: git ${git ? "ok" : "failed"}, checks only (no repairs, no model)`, {
    git,
    checksOnly: true
  });
};

const preflightLine = (report: PreflightReport): string =>
  `gh auth ${report.gh ? "ok" : "failed"}, tirion ${report.tirion ? "ready" : "not set up"}`;

/** Tirion is not set up: say so once, and run the rest of the night as checks only. */
const turnRepairsOff = (night: Night, repo: string | null): void => {
  if (night.repairsOff) return;
  night.repairsOff = true;
  night.log.event("error", "Tirion is not set up: running checks only, no repairs tonight", {
    tirionSetup: true,
    ...(repo === null ? {} : { repo })
  });
};

/** The saved queue is reused on a restart; the first run lists once and saves. */
const loadQueue = async (night: Night): Promise<Target[]> => {
  const file = join(night.runsDir, night.options.runId, "queue.json");
  if (existsSync(file)) return readQueue(file);
  const queue = night.checksOnly ? onlyQueue(night) : await listQueue(night);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(queue, null, 2)}\n`);
  return queue;
};

const readQueue = (file: string): Target[] => JSON.parse(readFileSync(file, "utf8")) as Target[];

const listQueue = async (night: Night): Promise<Target[]> => {
  const list = night.options.list ?? listTargets;
  return filterQueue(await list(night.options.config), night.options.only, night.options.limit);
};

/** The checks-only queue: the --only names as this owner's repositories, with no `gh` listing. */
const onlyQueue = (night: Night): Target[] => {
  const owner = night.options.config.owner;
  const queue = (night.options.only ?? [])
    .map((name) => onlyTarget(owner, name))
    .filter((target): target is Target => target !== null);
  return night.options.limit === undefined ? queue : queue.slice(0, night.options.limit);
};

/** One --only name as a target of the configured owner: a bare name, or the same owner's "owner/name". */
const onlyTarget = (owner: string, name: string): Target | null => {
  const repo = name.includes("/") ? name : `${owner}/${name}`;
  return repo.startsWith(`${owner}/`) ? { repo, pushedAt: "", pullRequestAllowed: false } : null;
};

/** `--only` keeps the named repositories; `--limit` takes the first N. */
const filterQueue = (targets: Target[], only?: string[], limit?: number): Target[] => {
  const kept = only === undefined
    ? targets
    : targets.filter((target) => only.includes(repoName(target.repo)) || only.includes(target.repo));
  return limit === undefined ? kept : kept.slice(0, limit);
};

/** "start" on a fresh run, or "restart: picking up at <name> (<done> of <total> done)". */
const logStart = (night: Night, queue: Target[], done: Set<string>): void => {
  const events = eventsOf(night);
  if (events.length === 0) {
    night.log.event("start", "night shift starting", {
      runId: night.options.runId,
      pullRequests: night.options.noPullRequests !== true,
      ...(night.checksOnly ? { checksOnly: true } : {})
    });
    return;
  }
  const next = queue.find((target) => !done.has(target.repo));
  const name = next === undefined ? "nothing left" : repoName(next.repo);
  night.log.event("restart", `picking up at ${name} (${done.size} of ${queue.length} done)`, {
    repo: next?.repo ?? null,
    done: done.size,
    total: queue.length
  });
};

/**
 * One repository at a time; a repository already finished when the night started
 * is skipped, and the night stops taking new repositories when the disk runs low.
 */
const workQueue = async (night: Night, pending: Target[], done: Set<string>): Promise<void> => {
  const total = pending.length;
  while (pending.length > 0) {
    const target = pending.shift();
    if (target === undefined) break;
    if (done.has(target.repo)) continue;
    if (stoppedForLowDisk(night, total)) return;
    const spent = budgetSpent(night);
    const result = await runOne(night, target, night.repairsOff || spent, spent ? BUDGET_USED_UP : undefined);
    if (result === null) continue;
    if (isSetupFailure(result)) turnRepairsOff(night, result.repo);
    await requeue(night, target, result, pending);
  }
};

/** A repair that met an unset-up Tirion: not a failed attempt, but a stop to repairing. */
const isSetupFailure = (result: CrewResult): boolean =>
  result.outcome === "not-repaired" && result.reason === "setup";

/**
 * True when the night's Tirion budget is used up, so every later repository is
 * only checked. The one "budget" event is logged the first time the run's
 * "result" events reach the budget; a restart reads it back from the events.
 */
const budgetSpent = (night: Night): boolean => {
  const budget = night.options.config.maxTirionInputTokensPerNight;
  if (budget === undefined) return false;
  const events = eventsOf(night);
  if (events.some(isBudgetEvent)) return true;
  const used = inputTokensOf(latestResults(events));
  if (used < budget) return false;
  night.log.event(
    "budget",
    `the night's Tirion budget is used up: ${used} of ${budget} input tokens; checks go on, repairs stop`,
    { used, budget }
  );
  return true;
};

/** True for the night's one event that says the Tirion budget was used up. */
const isBudgetEvent = (event: RunEvent): boolean => event.kind === "budget";

/** The Tirion input tokens the run's results carry so far: the bill's input-token line. */
const inputTokensOf = (results: CrewResult[]): number =>
  results.reduce((total, result) => total + (result.tirion?.inputTokens ?? 0), 0);

/**
 * Under 4 GB free in the work folder the run's package caches are deleted and
 * the free space read again; only below 2 GB after that does the night stop,
 * still writing its report.
 */
const stoppedForLowDisk = (night: Night, total: number): boolean => {
  const free = freeBytes(night);
  if (free >= CLEAR_CACHE_BYTES) return false;
  clearRunCaches(night, free);
  const after = freeBytes(night);
  if (after >= LOW_DISK_BYTES) return false;
  stopForLowDisk(night, after, total);
  return true;
};

const freeBytes = (night: Night): number => (night.options.diskFree ?? diskFreeBytes)(workFolder());

/** Delete the run's package caches under the work folder, and say so in one "disk" event. */
const clearRunCaches = (night: Night, free: number): void => {
  (night.options.clearCache ?? clearWorkCaches)();
  night.log.event("disk", `low disk (${gbOf(free)} GB free): cleared this run's package caches`, { freeBytes: free });
};

const clearWorkCaches = (): void => {
  rmSync(join(workFolder(), ".cache"), { recursive: true, force: true });
};

/** Below 2 GB free even after clearing: the night stops, still writing its report. */
const stopForLowDisk = (night: Night, free: number, total: number): void => {
  night.stoppedEarly = true;
  night.log.event("stopped", `stopped: low disk (${gbOf(free)} GB free)`, {
    freeBytes: free,
    done: resultsOf(night).length,
    total
  });
};

const gbOf = (bytes: number): string => (bytes / 1024 ** 3).toFixed(1);

/** The work folder's free space, as fs.statfsSync reports it. */
const diskFreeBytes: DiskFree = (dir): number => {
  const stats = statfsSync(dir);
  return stats.bavail * stats.bsize;
};

/** A network result or a repair stopped by a limit goes back at the end, at most twice each. */
const requeue = async (night: Night, target: Target, result: CrewResult, pending: Target[]): Promise<void> => {
  const reason = requeueReason(result);
  if (reason === null || pausedCount(night, target.repo, reason) >= MAX_REQUEUES) return;
  const ms = PAUSE_MS[reason];
  night.log.event("paused", `${target.repo} paused ${ms / 60_000} minutes: ${reason}`, {
    repo: target.repo,
    reason
  });
  await night.sleep(ms);
  pending.push(target);
};

const requeueReason = (result: CrewResult): "network" | "limit" | null => {
  if (result.kind === "network") return "network";
  if (result.reason === "limit") return "limit";
  return null;
};

const pausedCount = (night: Night, repo: string, reason: string): number =>
  eventsOf(night).filter((event) => isPausedFor(event, repo, reason)).length;

const isPausedFor = (event: RunEvent, repo: string, reason: string): boolean => {
  if (event.kind !== "paused") return false;
  const data = event.data as { repo?: string; reason?: string } | null | undefined;
  return data?.repo === repo && data?.reason === reason;
};

/** Run one crew pass with a heartbeat, then refresh the morning report. */
const runOne = async (
  night: Night,
  target: Target,
  checkOnly: boolean,
  checkOnlyReason?: string
): Promise<CrewResult | null> => {
  const reason = night.checksOnly ? CHECKS_ONLY_REASON : checkOnlyReason;
  const request: CrewRequest = {
    runId: night.options.runId,
    target,
    config: night.options.config,
    log: night.log,
    pass: resultCount(night, target.repo) + 1,
    sleep: night.sleep,
    checkOnly: night.checksOnly || checkOnly,
    ...(reason === undefined ? {} : { checkOnlyReason: reason }),
    noPullRequests: night.options.noPullRequests === true,
    ...(night.checksOnly ? { clone: cloneAnonymously, rulesOnly: true } : {})
  };
  try {
    const result = await withHeartbeat(night, target, (): Promise<CrewResult> => night.crew(request));
    writeReport(night);
    return result;
  } catch (error) {
    return crewFailed(night, target.repo, errorText(error));
  }
};

/**
 * A crew workflow that did not complete: the reason is logged, and the
 * repository still gets a result line, counted under "could not be checked".
 */
const crewFailed = (night: Night, repo: string, reason: string): CrewResult => {
  night.log.event("error", `${repo}: ${reason}`, { repo });
  const result = uncheckedResult(repo, reason);
  night.log.event("result", resultLine(result), result);
  writeReport(night);
  return result;
};

/** The morning report; a checks-only night adds its note under the count line. */
const writeReport = (night: Night): void => {
  writeMorningReport(night.options.runId, night.runsDir);
  if (night.checksOnly) addChecksOnlyNote(night);
};

/** The checks-only note, set under the report's first line: the count line. */
const addChecksOnlyNote = (night: Night): void => {
  const file = join(night.runsDir, night.options.runId, "morning-report.md");
  const lines = readFileSync(file, "utf8").split("\n");
  writeFileSync(file, [lines[0] ?? "", "", CHECKS_ONLY_NOTE, ...lines.slice(1)].join("\n"));
};

/** A heartbeat line every ten minutes while the crew works. */
const withHeartbeat = async <T>(night: Night, target: Target, work: () => Promise<T>): Promise<T> => {
  const timer = setInterval((): void => {
    night.log.event("heartbeat", `heartbeat: still working on ${target.repo}`);
  }, HEARTBEAT_MS);
  try {
    return await work();
  } finally {
    clearInterval(timer);
  }
};

/** Until the minimum hours are up: a follow-up round every 30 minutes, re-checking only. */
const followUpRounds = async (night: Night, queue: Target[]): Promise<void> => {
  const deadline = deadlineOf(night);
  while (!night.stoppedEarly && night.clock().getTime() + ROUND_MS <= deadline) {
    await night.sleep(ROUND_MS);
    await runRound(night, queue);
  }
};

/** The first event of the run plus the minimum hours. */
const deadlineOf = (night: Night): number => {
  const first = eventsOf(night)[0]?.time;
  const start = first === undefined ? night.clock().getTime() : Date.parse(first);
  return start + (night.options.minHours ?? DEFAULT_MIN_HOURS) * HOUR_MS;
};

/** Re-check the broken and unrepaired repositories, and read the open pull requests. */
const runRound = async (night: Night, queue: Target[]): Promise<void> => {
  const toCheck = targetsToRecheck(night, queue);
  const round = roundCount(night) + 2;
  night.log.event("round", `round ${round}: re-checking ${toCheck.length} repositories`, {
    round,
    count: toCheck.length
  });
  for (const target of toCheck) {
    if (stoppedForLowDisk(night, queue.length)) return;
    await runOne(night, target, true);
  }
  await readPullRequests(night);
  writeReport(night);
};

const roundCount = (night: Night): number =>
  eventsOf(night).filter((event) => event.kind === "round").length;

/** The repositories that were broken and did not get a repair, as targets of the queue. */
const targetsToRecheck = (night: Night, queue: Target[]): Target[] =>
  resultsOf(night)
    .filter((result) => result.status === "broken" && !isRepaired(result))
    .map((result) => queue.find((target) => target.repo === result.repo))
    .filter((target): target is Target => target !== undefined);

const readPullRequests = async (night: Night): Promise<void> => {
  const prState = night.options.prState ?? pullRequestState;
  for (const result of resultsOf(night)) {
    const number = result.pullRequestNumber;
    if (number === null) continue;
    await readOnePullRequest(night, prState, result.repo, number);
  }
};

const readOnePullRequest = async (
  night: Night,
  prState: PrState,
  repo: string,
  number: number
): Promise<void> => {
  try {
    const pr = await prState({ repo, number });
    night.log.event("pull-request", `${repo} pull request ${pr.state}${pr.merged ? ", merged" : ""}`, {
      repo,
      number,
      state: pr.state,
      merged: pr.merged
    });
  } catch (error) {
    night.log.event("error", `${repo}: pull request state unavailable (${errorText(error)})`, {
      repo
    });
  }
};

const eventsOf = (night: Night): RunEvent[] =>
  readEvents(join(night.runsDir, night.options.runId, "events.jsonl"));

const resultsOf = (night: Night): CrewResult[] => latestResults(eventsOf(night));

/**
 * Repositories this run has finished: one with a result event is done, unless
 * its latest outcome was a requeue still waiting to run again — a restart picks
 * such a repository up as still pending.
 */
const doneRepos = (events: RunEvent[]): Set<string> => {
  const done = new Set<string>();
  for (const event of events) {
    const result = event.kind === "result" ? asResult(event.data) : null;
    if (result !== null) done.add(result.repo);
    const paused = pausedRepo(event);
    if (paused !== null) done.delete(paused);
  }
  return done;
};

/** The repository a "paused" event put back in the queue, or null for any other event. */
const pausedRepo = (event: RunEvent): string | null => {
  if (event.kind !== "paused") return null;
  return (event.data as { repo?: string } | null | undefined)?.repo ?? null;
};

const resultCount = (night: Night, repo: string): number =>
  eventsOf(night).filter((event) => event.kind === "result" && asResult(event.data)?.repo === repo).length;

/** SIGINT and SIGTERM leave one line; SIGKILL leaves none, and that is the pull-the-plug case. */
let stopHandler: (() => void) | null = null;

const withStopSignals = (night: Night): void => {
  stopHandler = (): void => {
    night.log.event("stopped", "stopped by signal");
    process.exit(0);
  };
  process.once("SIGINT", stopHandler);
  process.once("SIGTERM", stopHandler);
};

const withoutStopSignals = (): void => {
  if (stopHandler === null) return;
  process.removeListener("SIGINT", stopHandler);
  process.removeListener("SIGTERM", stopHandler);
  stopHandler = null;
};

const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** The command-line arguments. */
export type NightArgs = {
  runId: string;
  minHours?: number;
  only?: string[];
  limit?: number;
  noPullRequests?: boolean;
  checksOnly?: boolean;
};

const FLAGS = ["--run", "--min-hours", "--only", "--limit"];

export const parseArgs = (argv: string[]): NightArgs | null => {
  const args: NightArgs = { runId: "" };
  for (let at = 0; at < argv.length;) {
    if (argv[at] === "--no-pull-requests") {
      args.noPullRequests = true;
      at += 1;
      continue;
    }
    if (argv[at] === "--checks-only") {
      args.checksOnly = true;
      at += 1;
      continue;
    }
    const value = argv[at + 1];
    if (value === undefined || !FLAGS.includes(argv[at]) || !setArg(args, argv[at], value)) return null;
    at += 2;
  }
  if (args.runId === "") return null;
  return args.checksOnly === true && args.only === undefined ? null : args;
};

const setArg = (args: NightArgs, flag: string, value: string): boolean => {
  if (flag === "--run") {
    if (!isRunId(value)) return false;
    args.runId = value;
    return true;
  }
  if (flag === "--only") {
    args.only = value.split(",").filter((name) => name !== "");
    return true;
  }
  if (flag === "--min-hours") return setMinHours(args, value);
  return setLimit(args, value);
};

/** --min-hours takes 0 (no follow-up rounds) or any positive number of hours. */
const setMinHours = (args: NightArgs, value: string): boolean => {
  const hours = Number(value);
  if (!Number.isFinite(hours) || hours < 0) return false;
  args.minHours = hours;
  return true;
};

/** --limit still needs a positive number of repositories. */
const setLimit = (args: NightArgs, value: string): boolean => {
  const limit = Number(value);
  if (!Number.isFinite(limit) || limit <= 0) return false;
  args.limit = Math.floor(limit);
  return true;
};

const USAGE =
  "usage: node src/night.ts --run <runId> [--min-hours 6] [--only a,b,c] [--limit N] [--no-pull-requests] [--checks-only --only a,b,c]";

const main = async (): Promise<void> => {
  const argv = process.argv.slice(2);
  const args = parseArgs(argv);
  if (args === null) {
    console.error(USAGE);
    if (argv.includes("--checks-only") && !argv.includes("--only")) console.error("checks-only needs --only");
    process.exitCode = 1;
    return;
  }
  if (existsSync(".env")) process.loadEnvFile();
  await runNight({ ...args, config: loadConfig() });
};

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) await main();
