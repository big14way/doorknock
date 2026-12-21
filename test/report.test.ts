import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { morningReport, writeMorningReport, type RunEvent } from "../src/report.ts";

const event = (time: string, kind: string, message: string, data: unknown = null): RunEvent => ({
  time,
  kind,
  message,
  data
});

const PR_12 = "https://github.com/owner/name/pull/12";

/** One fixed night: a fix, a pause, a restart, an error, a skip, approvals and two Tirion runs. */
const NIGHT: RunEvent[] = [
  event("2026-01-01T22:00:00.000Z", "start", "night shift starting"),
  event("2026-01-01T22:31:00.000Z", "tirion", "tirion run finished",
    { inputTokens: 18_939, outputTokens: 56, costUsd: 0.02 }),
  event("2026-01-01T23:10:00.000Z", "fix", "fix finished",
    { repo: "owner/name", rule: "typescript:S123", url: PR_12 }),
  event("2026-01-02T01:04:00.000Z", "paused", "the provider paused requests"),
  event("2026-01-02T01:05:00.000Z", "restart", "restarted after a crash"),
  event("2026-01-02T03:00:00.000Z", "error", "the SonarQube check failed"),
  event("2026-01-02T04:00:00.000Z", "skipped", "repo skipped",
    { repo: "owner/other", reason: "no open issues" }),
  event("2026-01-02T05:00:00.000Z", "approval", "pull request opened",
    { repo: "owner/name", url: PR_12 }),
  event("2026-01-02T06:00:00.000Z", "tirion", "tirion run finished",
    { inputTokens: 1_000, outputTokens: 10, costUsd: 0.01 }),
  event("2026-01-02T06:30:00.000Z", "done", "night shift finished")
];

test("the report greets with start, end and total hours, then the sections in order", () => {
  const report = morningReport(NIGHT);

  assert.ok(report.startsWith("Night shift ran from 22:00 to 06:30, 8.5 hours in total."));
  const at = ["## Done", "## Went wrong", "## Needs you", "## The bill"].map((part) =>
    report.indexOf(part)
  );
  assert.ok(at.every((index) => index >= 0), "every section is present");
  assert.deepEqual(at, [...at].sort((a, b) => a - b), "the sections appear in order");
});

test("Done lists each finished fix with its repo, rule and pull request link", () => {
  const report = morningReport(NIGHT);
  assert.ok(report.includes(`- owner/name: fixed typescript:S123 — [pull request](${PR_12})`));
});

test("Went wrong lists every error, restart and paused event with its time", () => {
  const report = morningReport(NIGHT);
  assert.ok(report.includes("- 01:04:00 — the provider paused requests"));
  assert.ok(report.includes("- 01:05:00 — restarted after a crash"));
  assert.ok(report.includes("- 03:00:00 — the SonarQube check failed"));
});

test("Needs you lists pull requests waiting for approval and skipped items with the reason", () => {
  const report = morningReport(NIGHT);
  assert.ok(report.includes(`- owner/name has a pull request waiting for approval: [pull request](${PR_12})`));
  assert.ok(report.includes("- owner/other was skipped: no open issues"));
});

test("The bill counts the runs, tokens, cost and cost per finished fix", () => {
  const report = morningReport(NIGHT);
  assert.ok(report.includes("- Tirion runs: 2"));
  assert.ok(report.includes("- Input tokens: 19939"));
  assert.ok(report.includes("- Output tokens: 66"));
  assert.ok(report.includes("- Cost: $0.03"));
  assert.ok(report.includes("- Cost per finished fix: $0.03"));
});

test("with no finished fixes the bill says so instead of dividing by zero", () => {
  const report = morningReport(NIGHT.filter((item) => item.kind !== "fix"));

  assert.ok(report.includes("## Done\n\nNothing."));
  assert.ok(report.includes("- Cost per finished fix: no fixes finished"));
});

test("writeMorningReport reads the events file and writes the report beside it", () => {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-report-"));
  const runId = "run-1";
  try {
    mkdirSync(join(dir, runId), { recursive: true });
    writeFileSync(join(dir, runId, "events.jsonl"), `${NIGHT.map((item) => JSON.stringify(item)).join("\n")}\n`);

    writeMorningReport(runId, dir);

    const written = readFileSync(join(dir, runId, "morning-report.md"), "utf8");
    assert.equal(written, morningReport(NIGHT));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
