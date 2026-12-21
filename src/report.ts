import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CrewResult } from "./crew.ts";

/** One parsed line of runs/<runId>/events.jsonl, as written by openRunLog. */
export type RunEvent = {
  time: string;
  kind: string;
  message: string;
  data?: unknown;
};

/** One Tirion run's usage: kind "tirion", with the numbers from runTirion. */
type UsageData = { inputTokens: number; outputTokens: number; costUsd: number };

const BAD_KINDS = ["error", "restart", "paused"];

/**
 * Render the morning report from one run's events: the count line first, then
 * Repaired, Stopped working, Went wrong tonight and The bill, in that order.
 * A repository checked more than once counts once, by its latest result.
 */
export function morningReport(events: RunEvent[]): string {
  const results = latestResults(events);
  return [
    countLine(results),
    section("Repaired", repairedLines(results)),
    section("Stopped working, needs you", stoppedLines(results)),
    section("Went wrong tonight", wentWrongLines(events, results)),
    section("The bill", billLines(events, results))
  ].join("\n\n") + "\n";
}

/** The opening count line: how many repositories, by how each one ended. */
export const countLine = (results: CrewResult[]): string =>
  `${results.length} repositories knocked on: `
  + `${countOf(results, "works")} still work, `
  + `${countOf(results, "broken")} stopped working, `
  + `${countOf(results, "nothing-to-run")} have nothing to run, `
  + `${countOf(results, "tool-missing")} could not be checked.`;

const countOf = (results: CrewResult[], status: CrewResult["status"]): number =>
  results.filter((result) => result.status === status).length;

/** One result per repository: the latest wins. */
export const latestResults = (events: RunEvent[]): CrewResult[] => {
  const byRepo = new Map<string, CrewResult>();
  for (const event of events) {
    if (event.kind !== "result") continue;
    const result = asResult(event.data);
    if (result !== null) byRepo.set(result.repo, result);
  }
  return [...byRepo.values()];
};

/** The result data of an event, or null when the event carries none. */
export const asResult = (value: unknown): CrewResult | null =>
  typeof value === "object" && value !== null && "repo" in value && "status" in value
    ? (value as CrewResult)
    : null;

/** A repair finished with a pull request or a patch. */
export const isRepaired = (result: CrewResult): boolean =>
  result.outcome === "pull-request" || result.outcome === "patch-only";

const repairedLines = (results: CrewResult[]): string[] =>
  results
    .filter(isRepaired)
    .map((result) => `- ${result.repo}: ${result.cause ?? "an unknown failure"} — ${changeOf(result)}${gateOf(result)}`);

const changeOf = (result: CrewResult): string =>
  result.pullRequestUrl !== null
    ? `[pull request](${result.pullRequestUrl})`
    : `patch \`${result.patchPath ?? "not written"}\``;

const gateOf = (result: CrewResult): string =>
  result.gate === null ? "" : ` · gate ${result.gate}`;

const stoppedLines = (results: CrewResult[]): string[] =>
  results
    .filter((result) => result.status === "broken" && !isRepaired(result))
    .map((result) => `- ${result.repo}: ${result.cause ?? "could not be diagnosed"} — ${whyNotRepaired(result)}`);

const whyNotRepaired = (result: CrewResult): string =>
  result.outcome === "not-repaired"
    ? `the repair did not finish (${result.reason ?? "no reason recorded"})`
    : "the diagnosis said it was not repairable overnight";

const wentWrongLines = (events: RunEvent[], results: CrewResult[]): string[] => [
  ...events
    .filter((event) => BAD_KINDS.includes(event.kind))
    .map((event) => `- ${hhmmss(event.time)} — ${event.message}`),
  ...results
    .filter((result) => result.failedOnce)
    .map((result) => `- ${result.repo} failed once and passed on the second try`)
];

const billLines = (events: RunEvent[], results: CrewResult[]): string[] => {
  const usage = events.filter((event) => event.kind === "tirion").map((event) => asUsage(event.data));
  const repairs = results.filter(isRepaired).length;
  const cost = sum(usage.map((run) => run.costUsd));
  return [
    `- Tirion runs: ${usage.length}`,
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

const asUsage = (value: unknown): UsageData => value as UsageData;

const hhmmss = (iso: string): string => iso.slice(11, 19);

const sum = (values: number[]): number => values.reduce((total, value) => total + value, 0);
