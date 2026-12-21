import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig, type DoorknockConfig } from "./config.ts";
import { runCrew, type CrewRequest, type CrewResult } from "./crew.ts";
import { pullRequestState, type PullRequestState } from "./github.ts";
import { openRunLog, type RunLog } from "./log.ts";
import { asResult, countLine, isRepaired, latestResults, readEvents, writeMorningReport, type RunEvent } from "./report.ts";
import { repoName } from "./scout.ts";
import { listTargets, type Target } from "./targets.ts";

const DEFAULT_MIN_HOURS = 6;
const HOUR_MS = 3_600_000;
const ROUND_MS = 30 * 60_000;
const HEARTBEAT_MS = 10 * 60_000;
const MAX_REQUEUES = 2;
const PAUSE_MS: Record<string, number> = { network: 5 * 60_000, limit: 20 * 60_000 };

/** Lists the night's targets; injectable so tests run no `gh`. */
export type ListTargets = (config: DoorknockConfig) => Promise<Target[]>;

/** Runs one repository's crew and writes its result event; injectable so tests run no clone. */
export type RunCrew = (request: CrewRequest) => Promise<CrewResult>;

/** Reads one pull request's state; injectable so tests run no `gh`. */
export type PrState = (request: { repo: string; number: number }) => Promise<PullRequestState>;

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
};

/** Everything one running night holds after its options are filled in. */
type Night = {
  options: NightOptions;
  runsDir: string;
  log: RunLog;
  clock: () => Date;
  sleep: (ms: number) => Promise<void>;
  crew: RunCrew;
};

/**
 * Work one night shift: load (or reuse) the queue, work through it one
 * repository at a time, requeue network failures and provider limits, hold
 * follow-up rounds until the minimum hours are up, then write the morning
 * report and log the totals.
 */
export async function runNight(options: NightOptions): Promise<void> {
  const night: Night = {
    options,
    runsDir: options.runsDir ?? "runs",
    log: openRunLog(options.runId, options.runsDir ?? "runs"),
    clock: options.now ?? ((): Date => new Date()),
    sleep: options.sleep ?? sleepMs,
    crew: options.crew ?? runCrew
  };
  withStopSignals(night);
  try {
    const queue = await loadQueue(night);
    const done = doneRepos(eventsOf(night));
    logStart(night, queue, done);
    await workQueue(night, [...queue], done);
    await followUpRounds(night, queue);
    writeMorningReport(options.runId, night.runsDir);
    night.log.event("finished", `finished: ${countLine(resultsOf(night))}`);
  } finally {
    withoutStopSignals();
  }
}

/** The saved queue is reused on a restart; the first run lists once and saves. */
const loadQueue = async (night: Night): Promise<Target[]> => {
  const file = join(night.runsDir, night.options.runId, "queue.json");
  if (existsSync(file)) return readQueue(file);
  const queue = await listQueue(night);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(queue, null, 2)}\n`);
  return queue;
};

const readQueue = (file: string): Target[] => JSON.parse(readFileSync(file, "utf8")) as Target[];

const listQueue = async (night: Night): Promise<Target[]> => {
  const list = night.options.list ?? listTargets;
  return filterQueue(await list(night.options.config), night.options.only, night.options.limit);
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
    night.log.event("start", "night shift starting", { runId: night.options.runId });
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

/** One repository at a time; a repository already finished when the night started is skipped. */
const workQueue = async (night: Night, pending: Target[], done: Set<string>): Promise<void> => {
  while (pending.length > 0) {
    const target = pending.shift();
    if (target === undefined) break;
    if (done.has(target.repo)) continue;
    const result = await runOne(night, target);
    if (result !== null) await requeue(night, target, result, pending);
  }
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
const runOne = async (night: Night, target: Target): Promise<CrewResult | null> => {
  const request: CrewRequest = {
    runId: night.options.runId,
    target,
    config: night.options.config,
    log: night.log,
    pass: resultCount(night, target.repo) + 1,
    sleep: night.sleep
  };
  try {
    const result = await withHeartbeat(night, target, (): Promise<CrewResult> => night.crew(request));
    writeMorningReport(night.options.runId, night.runsDir);
    return result;
  } catch (error) {
    night.log.event("error", `${target.repo}: ${errorText(error)}`, { repo: target.repo });
    return null;
  }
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

/** Until the minimum hours are up: a follow-up round every 30 minutes. */
const followUpRounds = async (night: Night, queue: Target[]): Promise<void> => {
  const deadline = deadlineOf(night);
  while (night.clock().getTime() + ROUND_MS <= deadline) {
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
    await runOne(night, target);
  }
  await readPullRequests(night);
  writeMorningReport(night.options.runId, night.runsDir);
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

const doneRepos = (events: RunEvent[]): Set<string> =>
  new Set(events.filter((event) => event.kind === "result").map((event) => asResult(event.data)?.repo ?? ""));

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
type NightArgs = { runId: string; minHours?: number; only?: string[]; limit?: number };

const FLAGS = ["--run", "--min-hours", "--only", "--limit"];

const parseArgs = (argv: string[]): NightArgs | null => {
  const args: NightArgs = { runId: "" };
  for (let at = 0; at < argv.length; at += 2) {
    const flag = argv[at];
    const value = argv[at + 1];
    if (value === undefined || !FLAGS.includes(flag) || !setArg(args, flag, value)) return null;
  }
  return args.runId === "" ? null : args;
};

const setArg = (args: NightArgs, flag: string, value: string): boolean => {
  if (flag === "--run") {
    args.runId = value;
    return true;
  }
  if (flag === "--only") {
    args.only = value.split(",").filter((name) => name !== "");
    return true;
  }
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return false;
  if (flag === "--min-hours") args.minHours = number;
  else args.limit = Math.floor(number);
  return true;
};

const main = async (): Promise<void> => {
  const args = parseArgs(process.argv.slice(2));
  if (args === null) {
    console.error("usage: node src/night.ts --run <runId> [--min-hours 6] [--only a,b,c] [--limit N]");
    process.exitCode = 1;
    return;
  }
  if (existsSync(".env")) process.loadEnvFile();
  await runNight({ ...args, config: loadConfig() });
};

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) await main();
