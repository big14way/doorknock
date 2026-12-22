import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { CrewResult } from "../src/crew.ts";
import { morningReport, writeMorningReport, type RunEvent } from "../src/report.ts";

const PR_12 = "https://github.com/owner/name/pull/12";
const PATCH_PATH = "runs/night-1/repos/patchy/fix.patch";
const GATE_URL = "https://sonar.example.test/dashboard?id=big14way_name&pullRequest=night-1";
const GATE_VERDICT_URL = "https://sonar.example.test/api/qualitygates/project_status?projectKey=big14way_name&pullRequest=night-1";

/** A gate verdict every passing repair can use. */
const passedGate = { status: "passed" as const, url: GATE_URL, verdictUrl: GATE_VERDICT_URL };
const notConfiguredGate = { status: "not-configured" as const, url: "", verdictUrl: "" };
const refusedGate = {
  ok: false,
  status: "failed" as const,
  detail: "the quality gate refused this change",
  url: GATE_URL,
  verdictUrl: GATE_VERDICT_URL,
  conditions: [{ metricKey: "coverage", actualValue: "12.5", errorThreshold: "80" }],
  issues: [{ rule: "typescript:S123", file: "src/a.ts", line: 5, message: "do not use console.log" }]
};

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
  gate: { ok: true, ...passedGate, detail: "every quality gate condition passed", conditions: [], issues: [] },
  seconds: 612,
  tirion: { runs: 1, inputTokens: 18_939, outputTokens: 56, costUsd: 0.03 }
});

const patched = result("owner/patchy", {
  status: "broken",
  cause: "a dependency stopped installing",
  kind: "dependency",
  outcome: "patch-only",
  patchPath: PATCH_PATH,
  gate: { ok: true, ...notConfiguredGate, detail: "no SonarQube organization or token is configured", conditions: [], issues: [] },
  seconds: 400,
  tirion: { runs: 1, inputTokens: 1_000, outputTokens: 10, costUsd: 0.01 }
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

/** One fixed night: two repairs, one flaky repository, a pause, a restart, an error and two Tirion events. */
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

  assert.ok(report.startsWith(
    "9 repositories knocked on: 2 still work, 5 stopped working, 1 have nothing to run, "
    + "1 could not be checked, 2 repaired, 0 refused by SonarQube."
  ));
  const at = [
    "## Repaired",
    "## Refused by SonarQube",
    "## Stopped working, needs you",
    "## Went wrong tonight",
    "## The bill"
  ].map((part) => report.indexOf(part));
  assert.ok(at.every((index) => index >= 0), "every section is present");
  assert.deepEqual(at, [...at].sort((a, b) => a - b), "the sections appear in order");
});

test("Repaired lists each repair with its cause, change and SonarQube line", () => {
  const report = morningReport(NIGHT);

  assert.ok(report.includes(
    `- owner/name: the test expects a value the code no longer returns — [pull request](${PR_12}) · SonarQube quality gate: passed (verdict: ${GATE_VERDICT_URL}, analysis: ${GATE_URL})`
  ));
  assert.ok(report.includes(
    `- owner/patchy: a dependency stopped installing — patch \`${PATCH_PATH}\` · SonarQube: not configured`
  ));
});

test("a repair SonarQube refused gets its own section with the failing conditions", () => {
  const events = [
    event("2026-01-01T22:00:00.000Z", "start", "night shift starting"),
    event("2026-01-01T22:30:00.000Z", "result", "owner/gated broken", result("owner/gated", {
      status: "broken",
      cause: "the tests fail on the newest Node",
      kind: "code",
      outcome: "refused",
      reason: "SonarQube refused this change",
      gate: refusedGate
    }))
  ];
  const report = morningReport(events);

  assert.ok(report.startsWith("1 repositories knocked on: 0 still work, 1 stopped working, 0 have nothing to run, "
    + "0 could not be checked, 0 repaired, 1 refused by SonarQube."));
  assert.ok(report.includes(
    "## Refused by SonarQube\n\n- owner/gated: the tests fail on the newest Node — "
    + "SonarQube refused this change: coverage 12.5 (needs 80)"
  ));
  assert.ok(report.includes("## Repaired\n\nNothing."), "a refused repair is not a repaired one");
  assert.ok(
    !report.includes("- owner/gated: the tests fail on the newest Node — the diagnosis"),
    "a refused repair is not repeated under Stopped working"
  );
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

test("a checks-only night's stopped lines say no repair was attempted", () => {
  const events = [
    event("2026-01-01T22:00:00.000Z", "start", "night shift starting"),
    event("2026-01-01T22:30:00.000Z", "result", "owner/plain broken", result("owner/plain", {
      status: "broken",
      cause: "not diagnosed (checks only)",
      outcome: "no-repair",
      reason: "checks only"
    }))
  ];
  const report = morningReport(events);

  assert.ok(
    report.includes("- owner/plain: not diagnosed (checks only) — checks only: no repair was attempted"),
    "the line ends with the checks-only reason"
  );
  assert.equal(
    report.includes("the diagnosis said it was not repairable overnight"),
    false,
    "a checks-only night makes no diagnosis verdict"
  );
});

test("a repository whose attempts all failed verification reads as a fresh-clone check failure", () => {
  const events = [
    event("2026-01-01T22:00:00.000Z", "start", "night shift starting"),
    event("2026-01-01T22:30:00.000Z", "result", "owner/verify broken", result("owner/verify", {
      status: "broken",
      cause: "the tests fail on the newest Node",
      kind: "code",
      outcome: "not-repaired",
      reason: "the repair did not pass the fresh-clone check (test failed)"
    }))
  ];
  const report = morningReport(events);

  assert.ok(report.includes(
    "- owner/verify: the tests fail on the newest Node — the repair did not pass the fresh-clone check (test failed)"
  ), "the fresh-clone failure is its own why, not wrapped in 'the repair did not finish'");
});

test("Went wrong lists every pause, restart and error with its time, and the repositories that failed once", () => {
  const report = morningReport(NIGHT);

  assert.ok(report.includes("- 01:04:00 — owner/offline paused 5 minutes: network"));
  assert.ok(report.includes("- 01:05:00 — picking up at offline (3 of 9 done)"));
  assert.ok(report.includes("- 03:00:00 — the SonarQube check failed"));
  assert.ok(report.includes("- owner/flaky failed once and passed on the second try"));
});

test("Went wrong lists every stop, disk and watchdog event too", () => {
  const events = [
    ...NIGHT.slice(0, -1),
    event("2026-01-02T06:40:00.000Z", "disk", "low disk (3.0 GB free): cleared this run's package caches"),
    event("2026-01-02T06:45:00.000Z", "watchdog", "the watchdog restarted a stuck crew"),
    event("2026-01-02T06:50:00.000Z", "stopped", "stopped: low disk (1.5 GB free)", { freeBytes: 1_610_612_736, done: 9, total: 118 }),
    event("2026-01-02T07:00:00.000Z", "finished", "finished: 9 repositories knocked on")
  ];
  const report = morningReport(events);

  assert.ok(report.startsWith("9 repositories knocked on:"), "the run finished later, so the count line opens the report");
  assert.ok(report.includes("- 06:40:00 — low disk (3.0 GB free): cleared this run's package caches"));
  assert.ok(report.includes("- 06:45:00 — the watchdog restarted a stuck crew"));
  assert.ok(report.includes("- 06:50:00 — stopped: low disk (1.5 GB free)"));
});

/** A night that hit low disk five times, with other trouble between the clearings. */
const LOW_DISK_NIGHT: RunEvent[] = [
  event("2026-01-01T22:00:00.000Z", "start", "night shift starting"),
  event("2026-01-01T22:30:00.000Z", "disk", "low disk (1.9 GB free): cleared this run's package caches"),
  event("2026-01-01T23:00:00.000Z", "disk", "low disk (1.8 GB free): cleared this run's package caches"),
  event("2026-01-01T23:10:00.000Z", "paused", "owner/offline paused 5 minutes: network"),
  event("2026-01-02T00:00:00.000Z", "disk", "low disk (1.7 GB free): cleared this run's package caches"),
  event("2026-01-02T00:30:00.000Z", "disk", "low disk (1.6 GB free): cleared this run's package caches"),
  event("2026-01-02T00:40:00.000Z", "disk", "low disk (1.5 GB free): cleared this run's package caches"),
  event("2026-01-02T01:00:00.000Z", "error", "the SonarQube check failed")
];

test("more than three low-disk events fold into one line in the first one's place", () => {
  const report = morningReport(LOW_DISK_NIGHT);

  assert.ok(report.includes(
    "- 22:30:00 to 00:40:00 — low disk 5 times: cleared this run's package caches each time"
  ), "the disk events fold into one line, from the first time to the last");
  assert.equal(report.includes("low disk (1.8 GB free)"), false, "no single low-disk line survives");
  assert.ok(report.includes("- 23:10:00 — owner/offline paused 5 minutes: network"), "the other lines stay");
  assert.ok(report.includes("- 01:00:00 — the SonarQube check failed"), "the later lines stay");
  assert.ok(
    report.indexOf("low disk 5 times") < report.indexOf("paused 5 minutes"),
    "the folded line sits in the first disk event's place"
  );
});

test("three or fewer low-disk events stay one line each", () => {
  const events = LOW_DISK_NIGHT.slice(0, 5);
  const report = morningReport(events);

  assert.ok(report.includes("- 22:30:00 — low disk (1.9 GB free): cleared this run's package caches"));
  assert.ok(report.includes("- 23:00:00 — low disk (1.8 GB free): cleared this run's package caches"));
  assert.ok(report.includes("- 00:00:00 — low disk (1.7 GB free): cleared this run's package caches"));
  assert.equal(report.includes("low disk 3 times"), false, "three events do not fold");
});

/** A run that stopped on low disk before its queue was finished. */
const STOPPED_EARLY: RunEvent[] = [
  event("2026-01-01T22:00:00.000Z", "start", "night shift starting"),
  event("2026-01-01T22:30:00.000Z", "result", "owner/a works", result("owner/a")),
  event("2026-01-01T23:00:00.000Z", "result", "owner/full tool-missing",
    result("owner/full", { status: "tool-missing", reason: "this machine's disk was full" })),
  event("2026-01-01T23:05:00.000Z", "disk", "low disk (1.5 GB free): cleared this run's package caches"),
  event("2026-01-01T23:10:00.000Z", "stopped", "stopped: low disk (1.5 GB free)", { freeBytes: 1_610_612_736, done: 2, total: 118 })
];

test("a run that stopped before the queue was finished opens with the stopped-early line", () => {
  const report = morningReport(STOPPED_EARLY);

  assert.ok(report.startsWith(
    "Stopped early (low disk (1.5 GB free)) after 2 of 118 repositories: "
    + "2 repositories knocked on: 1 still work, 0 stopped working, 0 have nothing to run, "
    + "1 could not be checked, 0 repaired, 0 refused by SonarQube."
  ));
});

test("a stopped event without counts falls back to the results it has", () => {
  const events = [
    ...STOPPED_EARLY.slice(0, -1),
    event("2026-01-01T23:10:00.000Z", "stopped", "stopped: low disk (1.5 GB free)")
  ];
  const report = morningReport(events);

  assert.ok(report.startsWith("Stopped early (low disk (1.5 GB free)) after 2 of 2 repositories:"));
});

test("a run that stopped and later finished opens with the plain count line", () => {
  const events = [
    ...STOPPED_EARLY,
    event("2026-01-02T02:00:00.000Z", "restart", "picking up at b (2 of 118 done)"),
    event("2026-01-02T05:00:00.000Z", "result", "owner/b works", result("owner/b")),
    event("2026-01-02T06:00:00.000Z", "finished", "finished: 3 repositories knocked on")
  ];
  const report = morningReport(events);

  assert.ok(report.startsWith("3 repositories knocked on: 2 still work"));
});

test("a repository counts by its latest result that is not could not be checked", () => {
  const worn = result("owner/worn", {
    status: "broken",
    cause: "the tests fail on the newest Node",
    kind: "code",
    outcome: "not-repaired",
    reason: "no attempt produced a verified repair"
  });
  const unchecked = result("owner/worn", { status: "tool-missing", reason: "the crew workflow failed" });
  const events = [
    event("2026-01-01T22:00:00.000Z", "start", "night shift starting"),
    event("2026-01-01T22:30:00.000Z", "result", "owner/worn broken", worn),
    event("2026-01-02T02:00:00.000Z", "error", "owner/worn: the crew workflow failed"),
    event("2026-01-02T02:01:00.000Z", "result", "owner/worn tool-missing", unchecked),
    event("2026-01-02T03:00:00.000Z", "result", "owner/lost tool-missing",
      result("owner/lost", { status: "tool-missing", reason: "this machine's disk was full" }))
  ];
  const report = morningReport(events);

  assert.ok(report.startsWith(
    "2 repositories knocked on: 0 still work, 1 stopped working, 0 have nothing to run, "
      + "1 could not be checked, 0 repaired, 0 refused by SonarQube."
  ), "only a repository with no other result counts as could not be checked");
  assert.ok(
    report.includes("- owner/worn: the tests fail on the newest Node — the repair did not finish (no attempt produced a verified repair)"),
    "the earlier broken result is the one that counts"
  );
  assert.ok(report.includes("- 02:00:00 — owner/worn: the crew workflow failed"),
    "the failed re-check still appears under Went wrong tonight");
});

test("The bill counts the runs, tokens, cost and cost per repair, from the results", () => {
  const report = morningReport(NIGHT);

  assert.ok(report.includes("- Tirion runs: 2"));
  assert.ok(report.includes("- Input tokens: 19939"));
  assert.ok(report.includes("- Output tokens: 66"));
  assert.ok(report.includes("- Cost: $0.04"));
  assert.ok(report.includes("- Cost per repair: $0.02"));
});

test("a tirion event without data, or any event the report does not understand, is skipped", () => {
  const odd = [
    ...NIGHT,
    event("2026-01-02T07:00:00.000Z", "tirion", "tirion failed", null),
    event("2026-01-02T07:01:00.000Z", "tirion", "tirion failed", "not an object"),
    event("2026-01-02T07:02:00.000Z", "mystery", "some future event", { costUsd: 1 })
  ];
  const report = morningReport(odd);
  assert.ok(report.includes("- Tirion runs: 2"), "the bill comes from the results, and never throws");
  assert.ok(report.includes("- Cost: $0.04"));
});

test("a repair stopped by an unset-up Tirion is reported as not repaired because of setup", () => {
  const events = [
    event("2026-01-01T22:00:00.000Z", "start", "night shift starting"),
    event("2026-01-01T22:30:00.000Z", "result", "owner/x broken", result("owner/x", {
      status: "broken",
      cause: "the tests fail on the newest Node",
      kind: "code",
      outcome: "not-repaired",
      reason: "setup"
    })),
    event("2026-01-01T22:31:00.000Z", "error", "Tirion is not set up: running checks only", { tirionSetup: true })
  ];
  const report = morningReport(events);
  assert.ok(report.includes("- owner/x: the tests fail on the newest Node — not repaired: Tirion was not set up"));
});

test("a repository first checked after Tirion proved not set up is reported as such", () => {
  const events = [
    event("2026-01-01T22:00:00.000Z", "start", "night shift starting"),
    event("2026-01-01T22:10:00.000Z", "preflight", "preflight: gh auth ok, tirion not set up", { gh: true, tirion: false }),
    event("2026-01-01T22:11:00.000Z", "error", "Tirion is not set up: running checks only", { tirionSetup: true }),
    event("2026-01-01T23:00:00.000Z", "result", "owner/late broken", result("owner/late", {
      status: "broken",
      cause: "the tests fail on the newest Node",
      kind: "code",
      outcome: "no-repair"
    }))
  ];
  const report = morningReport(events);
  assert.ok(report.includes("- owner/late: the tests fail on the newest Node — not repaired: Tirion was not set up"));
});

test("a repository checked before Tirion proved not set up keeps its own reason", () => {
  const events = [
    event("2026-01-01T22:00:00.000Z", "start", "night shift starting"),
    event("2026-01-01T22:05:00.000Z", "result", "owner/early broken", result("owner/early", {
      status: "broken",
      cause: "the build needs an API key to run",
      kind: "secret-needed",
      outcome: "no-repair"
    })),
    event("2026-01-01T22:11:00.000Z", "error", "Tirion is not set up: running checks only", { tirionSetup: true })
  ];
  const report = morningReport(events);
  assert.ok(
    report.includes("- owner/early: the build needs an API key to run — the diagnosis said it was not repairable overnight")
  );
});

test("a follow-up re-check that repaired nothing keeps the earlier repair's fields and usage", () => {
  const attempted = result("owner/worn", {
    status: "broken",
    cause: "the tests fail on the newest Node",
    kind: "code",
    outcome: "not-repaired",
    reason: "no attempt produced a verified repair",
    tirion: { runs: 2, inputTokens: 500, outputTokens: 50, costUsd: 0.05 }
  });
  const rechecked = result("owner/worn", {
    status: "broken",
    cause: "the tests fail on the newest Node",
    kind: "code",
    outcome: "no-repair"
  });
  const events = [
    event("2026-01-01T22:00:00.000Z", "start", "night shift starting"),
    event("2026-01-01T22:30:00.000Z", "result", "owner/worn broken", attempted),
    event("2026-01-02T01:00:00.000Z", "result", "owner/worn broken", rechecked)
  ];
  const report = morningReport(events);
  assert.ok(
    report.includes("- owner/worn: the tests fail on the newest Node — the repair did not finish (no attempt produced a verified repair)")
  );
  assert.ok(report.includes("- Tirion runs: 2"));
  assert.ok(report.includes("- Cost: $0.05"));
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
