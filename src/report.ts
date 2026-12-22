import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BUDGET_USED_UP, type CrewResult } from "./crew.ts";
import { gateLine, type GateCondition, type GateResult } from "./gate.ts";

/** One parsed line of runs/<runId>/events.jsonl, as written by openRunLog. */
export type RunEvent = {
  time: string;
  kind: string;
  message: string;
  data?: unknown;
};

/** One repair's Tirion usage, as the "result" events' `tirion` field carries it. */
type UsageData = { runs: number; inputTokens: number; outputTokens: number; costUsd: number };

const BAD_KINDS = ["error", "restart", "paused", "stopped", "disk", "watchdog"];
/** More "disk" events than this fold into the one line that counts them. */
const FOLDED_DISK_EVENTS = 3;
/** Why a checks-only night records no repair for a broken repository. */
const CHECKS_ONLY_REASON = "checks only";
const CHECKS_ONLY_WHY = "checks only: no repair was attempted";
/** The reason a repair records when every attempt failed the fresh-clone verification. */
const FRESH_CLONE_CHECK = "the repair did not pass the fresh-clone check";

/**
 * Render the morning report from one run's events: the count line first — or,
 * when the run stopped before the queue was finished, the stopped-early line
 * with the counts after it — then Repaired, Refused by SonarQube, Stopped
 * working, Went wrong tonight and The bill, in that order. A repository checked
 * more than once counts once, by its latest result. An event the report does
 * not understand is skipped, never thrown on.
 */
export function morningReport(rawEvents: RunEvent[]): string {
  const events = rawEvents.filter(isReadable);
  const results = latestResults(events);
  return [
    openingLine(events, results),
    section("Repaired", repairedLines(results)),
    section("Refused by SonarQube", refusedLines(results)),
    section("Stopped working, needs you", stoppedLines(results)),
    section("Went wrong tonight", wentWrongLines(events, results)),
    section("The bill", billLines(results))
  ].join("\n\n") + "\n";
}

/** A well-formed event: strings where strings belong; anything else is skipped. */
const isReadable = (event: RunEvent): boolean =>
  typeof event.time === "string" && typeof event.kind === "string" && typeof event.message === "string";

/**
 * The report's first line: the usual counts, or — when the run stopped before
 * the queue was finished — why it stopped early, with the counts after it.
 */
const openingLine = (events: RunEvent[], results: CrewResult[]): string => {
  const stopped = stoppedEarlyOf(events);
  return stopped === null ? countLine(results) : stoppedEarlyLine(stopped, results);
};

/** The "stopped" event of a run that never went on to finish its queue, or null. */
const stoppedEarlyOf = (events: RunEvent[]): RunEvent | null => {
  const at = events.findLastIndex((event) => event.kind === "stopped");
  if (at < 0) return null;
  return events.slice(at).some((event) => event.kind === "finished") ? null : events[at];
};

const stoppedEarlyLine = (event: RunEvent, results: CrewResult[]): string => {
  const counts = event.data as { done?: unknown; total?: unknown } | null | undefined;
  const done = isNumber(counts?.done) ? counts.done : results.length;
  const total = isNumber(counts?.total) ? counts.total : results.length;
  return `Stopped early (${stoppedReason(event.message)}) after ${done} of ${total} repositories: ${countLine(results)}`;
};

/** "low disk (1.5 GB free)" out of "stopped: low disk (1.5 GB free)". */
const stoppedReason = (message: string): string =>
  message.startsWith("stopped: ") ? message.slice("stopped: ".length) : message.replace(/^stopped /, "");

/** The opening count line: how many repositories, by how each one ended. */
export const countLine = (results: CrewResult[]): string =>
  `${results.length} repositories knocked on: `
  + `${countOf(results, "works")} still work, `
  + `${countOf(results, "broken")} stopped working, `
  + `${countOf(results, "nothing-to-run")} have nothing to run, `
  + `${countOf(results, "tool-missing")} could not be checked, `
  + `${results.filter(isRepaired).length} repaired, `
  + `${results.filter(isRefused).length} refused by SonarQube.`;

const countOf = (results: CrewResult[], status: CrewResult["status"]): number =>
  results.filter((result) => result.status === status).length;

/** One repository's results over the night, newest last, with its latest finished repair. */
type RepoResults = { results: { result: CrewResult; at: number }[]; repaired: CrewResult | null };

const resultsByRepo = (events: RunEvent[]): Map<string, RepoResults> => {
  const byRepo = new Map<string, RepoResults>();
  events.forEach((event, at) => {
    const result = event.kind === "result" ? asResult(event.data) : null;
    if (result === null) return;
    const entry = byRepo.get(result.repo) ?? { results: [], repaired: null };
    if (result.outcome !== "no-repair") entry.repaired = result;
    entry.results.push({ result, at });
    byRepo.set(result.repo, entry);
  });
  return byRepo;
};

/**
 * One result per repository: the latest result that is not "could not be
 * checked" wins, so a failed re-check never hides what an earlier round found;
 * only a repository with no such result counts as "could not be checked". A
 * later re-check that repaired nothing keeps the earlier repair's fields, and a
 * repository checked after Tirion turned out not to be set up, or after the
 * night's Tirion budget was used up, is marked with that reason.
 */
export const latestResults = (events: RunEvent[]): CrewResult[] => {
  const setupAt = events.findIndex(isSetupFailure);
  const budgetAt = events.findIndex(isBudgetEvent);
  return [...resultsByRepo(events).entries()].map(([repo, entry]) =>
    countedResult(repo, entry, setupAt, budgetAt));
};

/** The result that counts, with the repair and marker fields the report adds. */
const countedResult = (
  repo: string,
  entry: RepoResults,
  setupAt: number,
  budgetAt: number
): CrewResult => {
  const counted = entry.results.findLast(({ result }) => result.status !== "tool-missing")
    ?? entry.results.at(-1);
  if (counted === undefined) throw new Error(`no result for ${repo}`);
  return keptResult(
    counted.result,
    entry.repaired,
    setupAt >= 0 && counted.at > setupAt,
    budgetAt >= 0 && counted.at > budgetAt
  );
};

/** The result data of an event, or null when the event carries none. */
export const asResult = (value: unknown): CrewResult | null =>
  typeof value === "object" && value !== null && "repo" in value && "status" in value
    ? (value as CrewResult)
    : null;

/** The night's record that Tirion is not set up. */
const isSetupFailure = (event: RunEvent): boolean =>
  event.kind === "error" && (event.data as { tirionSetup?: unknown } | null | undefined)?.tirionSetup === true;

/** The night's record that the Tirion budget was used up. */
const isBudgetEvent = (event: RunEvent): boolean => event.kind === "budget";

/** What a re-checked repository keeps: its earlier repair, the setup reason, or the budget reason. */
const keptResult = (
  result: CrewResult,
  repair: CrewResult | null,
  afterSetup: boolean,
  afterBudget: boolean
): CrewResult => {
  if (result.outcome !== "no-repair") return result;
  if (repair !== null) return { ...result, ...repairFieldsOf(repair) };
  if (afterSetup) return { ...result, reason: "setup" };
  return afterBudget ? { ...result, reason: BUDGET_USED_UP } : result;
};

const repairFieldsOf = (repair: CrewResult): Partial<CrewResult> => ({
  outcome: repair.outcome,
  reason: repair.reason,
  pullRequestUrl: repair.pullRequestUrl,
  pullRequestNumber: repair.pullRequestNumber,
  patchPath: repair.patchPath,
  gate: repair.gate,
  tirion: repair.tirion
});

/** A repair finished with a pull request or a patch. */
export const isRepaired = (result: CrewResult): boolean =>
  result.outcome === "pull-request" || result.outcome === "patch-only";

/** A repair SonarQube refused. */
export const isRefused = (result: CrewResult): boolean => result.outcome === "refused";

const repairedLines = (results: CrewResult[]): string[] =>
  results
    .filter(isRepaired)
    .map((result) => `- ${result.repo}: ${result.cause ?? "an unknown failure"} — ${changeOf(result)}${gateOf(result)}`);

/** The repairs SonarQube refused, each with its failing conditions. */
const refusedLines = (results: CrewResult[]): string[] =>
  results
    .filter(isRefused)
    .map((result) => `- ${result.repo}: ${result.cause ?? "an unknown failure"} — ${refusedWhy(result)}`);

const refusedWhy = (result: CrewResult): string => {
  const conditions = result.gate?.conditions ?? [];
  if (conditions.length === 0) return "SonarQube refused this change";
  return `SonarQube refused this change: ${conditions.map(conditionLine).join("; ")}`;
};

const conditionLine = (condition: GateCondition): string =>
  `${condition.metricKey} ${condition.actualValue ?? "?"} (needs ${condition.errorThreshold ?? "?"})`;

const changeOf = (result: CrewResult): string =>
  result.pullRequestUrl !== null
    ? `[pull request](${result.pullRequestUrl})`
    : `patch \`${result.patchPath ?? "not written"}\``;

/** The SonarQube line a repaired bullet ends with: the verdict, and its link when there is one. */
const gateOf = (result: CrewResult): string => {
  const gate: GateResult | null = result.gate;
  return gate === null ? "" : ` · ${gateLine(gate)}`;
};

const stoppedLines = (results: CrewResult[]): string[] =>
  results
    .filter((result) => result.status === "broken" && !isRepaired(result) && !isRefused(result))
    .map((result) => `- ${result.repo}: ${result.cause ?? "could not be diagnosed"} — ${whyNotRepaired(result)}`);

const whyNotRepaired = (result: CrewResult): string => {
  if (result.reason === "setup") return "not repaired: Tirion was not set up";
  if (result.reason === BUDGET_USED_UP) return `not repaired: ${BUDGET_USED_UP}`;
  if (result.reason === CHECKS_ONLY_REASON) return CHECKS_ONLY_WHY;
  if (result.outcome === "not-repaired") return unfinishedWhy(result.reason);
  return "the diagnosis said it was not repairable overnight";
};

/**
 * The why of a repair that never finished: a fresh-clone failure is its own
 * why, every other unfinished repair wraps the reason it recorded.
 */
const unfinishedWhy = (reason: string | null): string =>
  reason !== null && reason.startsWith(FRESH_CLONE_CHECK)
    ? reason
    : `the repair did not finish (${reason ?? "no reason recorded"})`;

/**
 * The night's own bad events as report lines, in order — with more than three
 * "disk" events folded into the one line that sits in the first one's place.
 */
const badEventLines = (events: RunEvent[]): string[] => {
  const bad = events.filter((event) => BAD_KINDS.includes(event.kind));
  const disks = bad.filter((event) => event.kind === "disk");
  if (disks.length <= FOLDED_DISK_EVENTS) return bad.map(badEventLine);
  let folded = false;
  return bad.flatMap((event) => {
    if (event.kind !== "disk") return [badEventLine(event)];
    if (folded) return [];
    folded = true;
    return [foldedDiskLine(disks)];
  });
};

const badEventLine = (event: RunEvent): string => `- ${hhmmss(event.time)} — ${event.message}`;

/** The one line for a night that cleared its package caches many times over. */
const foldedDiskLine = (disks: RunEvent[]): string =>
  `- ${hhmmss(disks[0].time)} to ${hhmmss(disks[disks.length - 1].time)} — `
  + `low disk ${disks.length} times: cleared this run's package caches each time`;

const wentWrongLines = (events: RunEvent[], results: CrewResult[]): string[] => [
  ...badEventLines(events),
  ...results
    .filter((result) => result.failedOnce)
    .map((result) => `- ${result.repo} failed once and passed on the second try`)
];

/** The bill, computed from the "result" events' `tirion` numbers. */
const billLines = (results: CrewResult[]): string[] => {
  const usage = results.map((result) => asUsage(result.tirion)).filter((usage): usage is UsageData => usage !== null);
  const repairs = results.filter(isRepaired).length;
  const cost = sum(usage.map((run) => run.costUsd));
  return [
    `- Tirion runs: ${sum(usage.map((run) => run.runs))}`,
    `- Input tokens: ${sum(usage.map((run) => run.inputTokens))}`,
    `- Output tokens: ${sum(usage.map((run) => run.outputTokens))}`,
    `- Cost: $${cost.toFixed(2)}`,
    `- Cost per repair: ${repairs === 0 ? "no repairs finished" : `$${(cost / repairs).toFixed(2)}`}`
  ];
};

/** Read runs/<runId>/events.jsonl and write its morning report beside it. */
export function writeMorningReport(runId: string, dir = "runs"): void {
  const events = readEvents(join(dir, runId, "events.jsonl"));
  writeFileSync(join(dir, runId, "morning-report.md"), morningReport(events));
}

/** One parsed event per line; a missing file is a run with no events yet. */
export function readEvents(file: string): RunEvent[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as RunEvent);
}

const section = (title: string, lines: string[]): string =>
  [`## ${title}`, "", lines.length === 0 ? "Nothing." : lines.join("\n")].join("\n");

/** The usage numbers of a result, or null when they are absent or not numbers. */
const asUsage = (value: unknown): UsageData | null => {
  if (typeof value !== "object" || value === null) return null;
  const { inputTokens, outputTokens, costUsd, runs } = value as Record<string, unknown>;
  if (!isNumber(inputTokens) || !isNumber(outputTokens) || !isNumber(costUsd)) return null;
  return { runs: isNumber(runs) ? runs : 0, inputTokens, outputTokens, costUsd };
};

const isNumber = (value: unknown): value is number => typeof value === "number";

const hhmmss = (iso: string): string => iso.slice(11, 19);

const sum = (values: number[]): number => values.reduce((total, value) => total + value, 0);
