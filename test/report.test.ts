import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { CrewResult } from "../src/crew.ts";
import { morningReport, writeMorningReport, type RunEvent } from "../src/report.ts";

const PR_12 = "https://github.com/owner/name/pull/12";
const PATCH_PATH = "runs/night-1/repos/patchy/fix.patch";

const event = (time: string, kind: string, message: string, data?: unknown): RunEvent => ({
  time,
  kind,
  message,
  data
});

const result = (repo: string, over: Partial<CrewResult> = {}): CrewResult => ({
  repo,
  status: "works",
  cause: null,
  kind: null,
  outcome: "no-repair",
  reason: null,
  pullRequestUrl: null,
  pullRequestNumber: null,
  patchPath: null,
  gate: null,
  failedOnce: false,
  seconds: 10,
  tirion: { runs: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
  ...over
});

const repaired = result("owner/name", {
  status: "broken",
  cause: "the test expects a value the code no longer returns",
  kind: "code",
  outcome: "pull-request",
  pullRequestUrl: PR_12,
  pullRequestNumber: 12,
  gate: "PASSED",
  seconds: 612,
  tirion: { runs: 1, inputTokens: 18_939, outputTokens: 56, costUsd: 0.03 }
});

const patched = result("owner/patchy", {
  status: "broken",
  cause: "a dependency stopped installing",
  kind: "dependency",
  outcome: "patch-only",
  patchPath: PATCH_PATH,
  seconds: 400
});

const secret = result("owner/secret", {
  status: "broken",
  cause: "the build needs an API key to run",
  kind: "secret-needed",
  outcome: "no-repair"
});

const offline = result("owner/offline", {
  status: "broken",
  cause: "the step could not reach the registry or host it needed",
  kind: "network",
  outcome: "no-repair"
});

const worn = result("owner/worn", {
  status: "broken",
  cause: "the tests fail on the newest Node",
  kind: "code",
  outcome: "not-repaired",
  reason: "no attempt produced a verified repair"
});

/** One fixed night: two repairs, one flaky repository, a pause, a restart, an error and two Tirion runs. */
const NIGHT: RunEvent[] = [
  event("2026-01-01T22:00:00.000Z", "start", "night shift starting"),
  event("2026-01-01T22:31:00.000Z", "tirion", "tirion run finished",
    { inputTokens: 18_939, outputTokens: 56, costUsd: 0.03 }),
  event("2026-01-01T22:40:00.000Z", "result", "owner/name broken", repaired),
  event("2026-01-01T23:00:00.000Z", "result", "owner/other works", result("owner/other")),
  event("2026-01-01T23:10:00.000Z", "result", "owner/patchy broken", patched),
  event("2026-01-02T00:00:00.000Z", "result", "owner/secret broken", secret),
  event("2026-01-02T01:04:00.000Z", "paused", "owner/offline paused 5 minutes: network"),
  event("2026-01-02T01:05:00.000Z", "restart", "picking up at offline (3 of 9 done)"),
  event("2026-01-02T01:30:00.000Z", "result", "owner/offline broken", offline),
  event("2026-01-02T02:00:00.000Z", "result", "owner/worn broken", worn),
  event("2026-01-02T03:00:00.000Z", "error", "the SonarQube check failed"),
  event("2026-01-02T04:00:00.000Z", "result", "owner/empty nothing-to-run",
    result("owner/empty", { status: "nothing-to-run" })),
  event("2026-01-02T04:30:00.000Z", "result", "owner/tools tool-missing",
    result("owner/tools", { status: "tool-missing" })),
  event("2026-01-02T05:00:00.000Z", "result", "owner/flaky broken",
    result("owner/flaky", { status: "broken", cause: "the tests failed once", kind: "code" })),
  event("2026-01-02T05:10:00.000Z", "result", "owner/flaky works",
    result("owner/flaky", { failedOnce: true })),
  event("2026-01-02T06:00:00.000Z", "tirion", "tirion run finished",
    { inputTokens: 1_000, outputTokens: 10, costUsd: 0.01 }),
  event("2026-01-02T06:30:00.000Z", "finished", "finished: 9 repositories knocked on")
];

test("the report opens with the count line, then the sections in order", () => {
  const report = morningReport(NIGHT);

  assert.ok(report.startsWith("9 repositories knocked on: 2 still work, 5 stopped working, 1 have nothing to run, 1 could not be checked."));
  const at = ["## Repaired", "## Stopped working, needs you", "## Went wrong tonight", "## The bill"].map((part) =>
    report.indexOf(part)
  );
  assert.ok(at.every((index) => index >= 0), "every section is present");
  assert.deepEqual(at, [...at].sort((a, b) => a - b), "the sections appear in order");
});

test("Repaired lists each repair with its cause, pull request or patch, and gate result", () => {
  const report = morningReport(NIGHT);

  assert.ok(report.includes(
    `- owner/name: the test expects a value the code no longer returns — [pull request](${PR_12}) · gate PASSED`
  ));
  assert.ok(report.includes(`- owner/patchy: a dependency stopped installing — patch \`${PATCH_PATH}\``));
});

test("Stopped working lists each broken repository with the cause and why it was not repaired", () => {
  const report = morningReport(NIGHT);

  assert.ok(report.includes(
    "- owner/secret: the build needs an API key to run — the diagnosis said it was not repairable overnight"
  ));
  assert.ok(report.includes(
    "- owner/offline: the step could not reach the registry or host it needed — the diagnosis said it was not repairable overnight"
  ));
  assert.ok(report.includes(
    "- owner/worn: the tests fail on the newest Node — the repair did not finish (no attempt produced a verified repair)"
  ));
});

test("Went wrong lists every pause, restart and error with its time, and the repositories that failed once", () => {
  const report = morningReport(NIGHT);

  assert.ok(report.includes("- 01:04:00 — owner/offline paused 5 minutes: network"));
  assert.ok(report.includes("- 01:05:00 — picking up at offline (3 of 9 done)"));
  assert.ok(report.includes("- 03:00:00 — the SonarQube check failed"));
  assert.ok(report.includes("- owner/flaky failed once and passed on the second try"));
});

test("The bill counts the runs, tokens, cost and cost per repair", () => {
  const report = morningReport(NIGHT);

  assert.ok(report.includes("- Tirion runs: 2"));
  assert.ok(report.includes("- Input tokens: 19939"));
  assert.ok(report.includes("- Output tokens: 66"));
  assert.ok(report.includes("- Cost: $0.04"));
  assert.ok(report.includes("- Cost per repair: $0.02"));
});

test("with no repairs the bill says so instead of dividing by zero", () => {
  const report = morningReport(NIGHT.filter((item) => item.kind !== "result" || item.data === null
    ? true
    : !["owner/name", "owner/patchy"].includes((item.data as CrewResult).repo)));

  assert.ok(report.includes("## Repaired\n\nNothing."));
  assert.ok(report.includes("- Cost per repair: no repairs finished"));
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
