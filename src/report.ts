import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** One parsed line of runs/<runId>/events.jsonl, as written by openRunLog. */
export type RunEvent = {
  time: string;
  kind: string;
  message: string;
  data?: unknown;
};

/** A finished fix: kind "fix", with `{ repo, rule, url }` in data. */
type FixData = { repo: string; rule: string; url: string };

/** A pull request waiting for approval: kind "approval", with `{ repo, url }`. */
type PullRequestData = { repo: string; url: string };

/** A skipped item: kind "skipped", with `{ repo, reason }` in data. */
type SkippedData = { repo: string; reason: string };

/** One Tirion run's usage: kind "tirion", with the numbers from runTirion. */
type UsageData = { inputTokens: number; outputTokens: number; costUsd: number };

const BAD_KINDS = ["error", "restart", "paused"];

/**
 * Render the morning report from one run's events: the greeting first, then
 * Done, Went wrong, Needs you and The bill, in that order.
 */
export function morningReport(events: RunEvent[]): string {
  return [
    greeting(events),
    section("Done", doneLines(events)),
    section("Went wrong", wentWrongLines(events)),
    section("Needs you", needsYouLines(events)),
    section("The bill", billLines(events))
  ].join("\n\n") + "\n";
}

const section = (title: string, lines: string[]): string =>
  [`## ${title}`, "", lines.length === 0 ? "Nothing." : lines.join("\n")].join("\n");

const greeting = (events: RunEvent[]): string => {
  const first = events[0]?.time;
  const last = events.at(-1)?.time;
  if (first === undefined || last === undefined) return "The night shift recorded no events.";
  const hours = (Date.parse(last) - Date.parse(first)) / 3_600_000;
  return `Night shift ran from ${hhmm(first)} to ${hhmm(last)}, ${hours.toFixed(1)} hours in total.`;
};

const doneLines = (events: RunEvent[]): string[] =>
  events
    .filter((event) => event.kind === "fix")
    .map((event) => {
      const fix = asFix(event.data);
      return `- ${fix.repo}: fixed ${fix.rule} — [pull request](${fix.url})`;
    });

const wentWrongLines = (events: RunEvent[]): string[] =>
  events
    .filter((event) => BAD_KINDS.includes(event.kind))
    .map((event) => `- ${hhmmss(event.time)} — ${event.message}`);

const needsYouLines = (events: RunEvent[]): string[] => [
  ...events
    .filter((event) => event.kind === "approval")
    .map((event) => {
      const pr = asPullRequest(event.data);
      return `- ${pr.repo} has a pull request waiting for approval: [pull request](${pr.url})`;
    }),
  ...events
    .filter((event) => event.kind === "skipped")
    .map((event) => {
      const skipped = asSkipped(event.data);
      return `- ${skipped.repo} was skipped: ${skipped.reason}`;
    })
];

const billLines = (events: RunEvent[]): string[] => {
  const usage = events.filter((event) => event.kind === "tirion").map((event) => asUsage(event.data));
  const fixes = doneLines(events).length;
  const cost = sum(usage.map((run) => run.costUsd));
  return [
    `- Tirion runs: ${usage.length}`,
    `- Input tokens: ${sum(usage.map((run) => run.inputTokens))}`,
    `- Output tokens: ${sum(usage.map((run) => run.outputTokens))}`,
    `- Cost: $${cost.toFixed(2)}`,
    `- Cost per finished fix: ${fixes === 0 ? "no fixes finished" : `$${(cost / fixes).toFixed(2)}`}`
  ];
};

/** Read runs/<runId>/events.jsonl and write its morning report beside it. */
export function writeMorningReport(runId: string, dir = "runs"): void {
  const events = readEvents(join(dir, runId, "events.jsonl"));
  writeFileSync(join(dir, runId, "morning-report.md"), morningReport(events));
}

const readEvents = (file: string): RunEvent[] =>
  readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as RunEvent);

const asFix = (value: unknown): FixData => value as FixData;
const asPullRequest = (value: unknown): PullRequestData => value as PullRequestData;
const asSkipped = (value: unknown): SkippedData => value as SkippedData;
const asUsage = (value: unknown): UsageData => value as UsageData;

const hhmm = (iso: string): string => iso.slice(11, 16);
const hhmmss = (iso: string): string => iso.slice(11, 19);

const sum = (values: number[]): number => values.reduce((total, value) => total + value, 0);
