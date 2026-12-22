import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { DoorknockConfig } from "../src/config.ts";
import { resultLine, type CrewRequest, type CrewResult } from "../src/crew.ts";
import { cloneAnonymously } from "../src/github.ts";
import { parseArgs, runNight, type ListTargets, type NightOptions, type PrState, type RunCrew } from "../src/night.ts";
import { readEvents } from "../src/report.ts";
import type { Target } from "../src/targets.ts";

const CONFIG: DoorknockConfig = {
  owner: "big14way",
  model: "accounts/fireworks/models/glm-5p3",
  skip: [],
  pullRequestsOnlyIfPushedBefore: "2026-09-01",
  alsoAllowPullRequests: [],
  neverPullRequest: [],
  maxRepairAttempts: 2
};

const target = (name: string): Target => ({
  repo: `owner/${name}`,
  pushedAt: "2024-01-01T00:00:00Z",
  pullRequestAllowed: true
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

/** A crew that answers from a script, repeating the last answer; "error" throws. */
const fakeCrew = (
  script: Record<string, (CrewResult | "error")[]>
): { crew: RunCrew; calls: string[]; requests: CrewRequest[] } => {
  const calls: string[] = [];
  const requests: CrewRequest[] = [];
  const next: Record<string, number> = {};
  const crew: RunCrew = async (request: CrewRequest): Promise<CrewResult> => {
    const repo = request.target.repo;
    calls.push(repo);
    requests.push({ ...request });
    const at = next[repo] ?? 0;
    next[repo] = at + 1;
    const answers = script[repo] ?? [];
    const answer = answers[Math.min(at, answers.length - 1)] ?? result(repo);
    if (answer === "error") throw new Error("the crew workflow failed");
    request.log?.event("result", resultLine(answer), answer);
    return answer;
  };
  return { crew, calls, requests };
};

/** A target list that counts its calls. */
const fakeList = (targets: Target[]): { list: ListTargets; calls: string[] } => {
  const calls: string[] = [];
  const list: ListTargets = async (): Promise<Target[]> => {
    calls.push("listed");
    return targets;
  };
  return { list, calls };
};

/** A sleep that records the waits instead of waiting, and a clock it advances. */
const fakeClock = (): { sleep: (ms: number) => Promise<void>; now: () => Date; waits: number[] } => {
  let at = Date.now();
  const waits: number[] = [];
  return {
    sleep: async (ms: number): Promise<void> => {
      waits.push(ms);
      at += ms;
    },
    now: (): Date => new Date(at),
    waits
  };
};

const nightOptions = (dir: string, runId: string, over: Partial<NightOptions>): NightOptions => ({
  runId,
  config: CONFIG,
  minHours: 0,
  runsDir: join(dir, "runs"),
  preflight: async (): Promise<{ gh: boolean; tirion: boolean }> => ({ gh: true, tirion: true }),
  diskFree: (): number => 500 * 1024 ** 3,
  clearCache: (): void => {},
  ...over
});

test("the queue is saved once and reused on a restart, and finished repositories are skipped", async () => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-night-"));
  try {
    const targets = [target("a"), target("b"), target("c")];
    const list = fakeList(targets);
    const clock = fakeClock();
    const crew = fakeCrew({
      "owner/a": [result("owner/a")],
      "owner/b": [result("owner/b")],
      "owner/c": ["error"]
    });

    await runNight(nightOptions(dir, "night-1", {
      list: list.list,
      crew: crew.crew,
      sleep: clock.sleep,
      now: clock.now
    }));
    assert.deepEqual(list.calls, ["listed"], "the targets are listed once");
    assert.deepEqual(crew.calls, ["owner/a", "owner/b", "owner/c"], "every repository is tried");
    const queue = JSON.parse(readFileSync(join(dir, "runs", "night-1", "queue.json"), "utf8")) as Target[];
    assert.deepEqual(queue, targets, "the queue is saved");

    await runNight(nightOptions(dir, "night-1", {
      list: list.list,
      crew: crew.crew,
      sleep: clock.sleep,
      now: clock.now
    }));
    assert.deepEqual(list.calls, ["listed"], "the saved queue is reused, not fetched again");
    assert.deepEqual(crew.calls, ["owner/a", "owner/b", "owner/c"], "a crew that could not complete still counts as finished");

    const events = readEvents(join(dir, "runs", "night-1", "events.jsonl"));
    const restart = events.filter((event) => event.kind === "restart");
    assert.equal(restart.length, 1, "the restart is logged");
    assert.match(restart[0].message, /picking up at nothing left \(3 of 3 done\)/);
    assert.ok(events.some((event) => event.kind === "finished"), "the night logs its totals");
    const failed = events
      .filter((event) => event.kind === "result")
      .find((event) => (event.data as CrewResult).repo === "owner/c");
    assert.ok(failed, "the failed crew still gets a result line");
    assert.equal((failed?.data as CrewResult).status, "tool-missing");
    assert.equal((failed?.data as CrewResult).reason, "the crew workflow failed");
    const report = readFileSync(join(dir, "runs", "night-1", "morning-report.md"), "utf8");
    assert.ok(report.includes("1 could not be checked"), "the count line counts the failure");
    assert.ok(report.includes("owner/c: the crew workflow failed"), "the reason is in the report");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a network result is paused five minutes and put back at the end of the queue", async () => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-night-"));
  try {
    const clock = fakeClock();
    const crew = fakeCrew({
      "owner/a": [
        result("owner/a", {
          status: "broken",
          cause: "the step could not reach the registry or host it needed",
          kind: "network",
          outcome: "no-repair"
        }),
        result("owner/a")
      ],
      "owner/b": [result("owner/b")]
    });

    await runNight(nightOptions(dir, "night-net", {
      list: fakeList([target("a"), target("b")]).list,
      crew: crew.crew,
      sleep: clock.sleep,
      now: clock.now
    }));

    assert.deepEqual(crew.calls, ["owner/a", "owner/b", "owner/a"], "the repository goes back at the end");
    assert.deepEqual(clock.waits, [5 * 60_000], "the pause is five minutes");
    const paused = readEvents(join(dir, "runs", "night-net", "events.jsonl"))
      .filter((event) => event.kind === "paused");
    assert.equal(paused.length, 1);
    assert.match(paused[0].message, /owner\/a paused 5 minutes: network/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a repair stopped by a limit is paused twenty minutes and put back at the end of the queue", async () => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-night-"));
  try {
    const clock = fakeClock();
    const crew = fakeCrew({
      "owner/a": [
        result("owner/a", {
          status: "broken",
          cause: "the tests fail on the newest Node",
          kind: "code",
          outcome: "not-repaired",
          reason: "limit"
        }),
        result("owner/a")
      ],
      "owner/b": [result("owner/b")]
    });

    await runNight(nightOptions(dir, "night-limit", {
      list: fakeList([target("a"), target("b")]).list,
      crew: crew.crew,
      sleep: clock.sleep,
      now: clock.now
    }));

    assert.deepEqual(crew.calls, ["owner/a", "owner/b", "owner/a"], "the repository goes back at the end");
    assert.deepEqual(clock.waits, [20 * 60_000], "the pause is twenty minutes");
    const paused = readEvents(join(dir, "runs", "night-limit", "events.jsonl"))
      .filter((event) => event.kind === "paused");
    assert.equal(paused.length, 1);
    assert.match(paused[0].message, /owner\/a paused 20 minutes: limit/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a repository is put back at most twice", async () => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-night-"));
  try {
    const clock = fakeClock();
    const network = (): CrewResult => result("owner/a", {
      status: "broken",
      cause: "the step could not reach the registry or host it needed",
      kind: "network",
      outcome: "no-repair"
    });
    const crew = fakeCrew({
      "owner/a": [network(), network(), network()],
      "owner/b": [result("owner/b")]
    });

    await runNight(nightOptions(dir, "night-twice", {
      list: fakeList([target("a"), target("b")]).list,
      crew: crew.crew,
      sleep: clock.sleep,
      now: clock.now
    }));

    assert.deepEqual(crew.calls, ["owner/a", "owner/b", "owner/a", "owner/a"], "the third failure is final");
    assert.deepEqual(clock.waits, [5 * 60_000, 5 * 60_000], "only two pauses happen");
    const paused = readEvents(join(dir, "runs", "night-twice", "events.jsonl"))
      .filter((event) => event.kind === "paused");
    assert.equal(paused.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("follow-up rounds re-check the broken repositories and read the pull requests until the minimum hours are up", async () => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-night-"));
  try {
    const clock = fakeClock();
    const broken = (): CrewResult => result("owner/b", {
      status: "broken",
      cause: "the tests fail on the newest Node",
      kind: "code",
      outcome: "not-repaired",
      reason: "no attempt produced a verified repair"
    });
    const crew = fakeCrew({
      "owner/a": [result("owner/a", {
        status: "broken",
        cause: "a dependency stopped installing",
        kind: "dependency",
        outcome: "pull-request",
        pullRequestUrl: "https://github.com/owner/a/pull/3",
        pullRequestNumber: 3,
        gate: {
          ok: true,
          status: "passed",
          detail: "every quality gate condition passed",
          url: "https://sonar.example.test/dashboard?id=big14way_a&pullRequest=night-rounds",
          verdictUrl: "https://sonar.example.test/api/qualitygates/project_status?projectKey=big14way_a&pullRequest=night-rounds",
          conditions: [],
          issues: []
        }
      })],
      "owner/b": [broken(), broken(), broken()]
    });
    const prCalls: { repo: string; number: number }[] = [];
    const prState: PrState = async (request): Promise<{ state: string; merged: boolean }> => {
      prCalls.push({ repo: request.repo, number: request.number });
      return { state: "OPEN", merged: false };
    };

    await runNight(nightOptions(dir, "night-rounds", {
      minHours: 1,
      list: fakeList([target("a"), target("b")]).list,
      crew: crew.crew,
      prState,
      sleep: clock.sleep,
      now: clock.now
    }));

    assert.deepEqual(crew.calls, ["owner/a", "owner/b", "owner/b", "owner/b"], "the broken repository is re-checked every round");
    assert.deepEqual(
      crew.requests.map((request) => request.checkOnly === true),
      [false, false, true, true],
      "the first pass of each repository may repair; every follow-up round re-checks only"
    );
    const rounds = readEvents(join(dir, "runs", "night-rounds", "events.jsonl"))
      .filter((event) => event.kind === "round");
    assert.deepEqual(rounds.map((event) => event.message), [
      "round 2: re-checking 1 repositories",
      "round 3: re-checking 1 repositories"
    ]);
    assert.deepEqual(prCalls, [
      { repo: "owner/a", number: 3 },
      { repo: "owner/a", number: 3 }
    ], "each round reads the pull request it opened");
    assert.ok(existsSync(join(dir, "runs", "night-rounds", "morning-report.md")), "the morning report is written");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a follow-up round runs the low-disk check before each repository too", async () => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-night-"));
  try {
    const clock = fakeClock();
    const broken = (): CrewResult => result("owner/b", {
      status: "broken",
      cause: "the tests fail on the newest Node",
      kind: "code",
      outcome: "not-repaired",
      reason: "no attempt produced a verified repair"
    });
    const crew = fakeCrew({
      "owner/a": [result("owner/a")],
      "owner/b": [broken(), broken(), broken()]
    });
    const reads = [500 * 1024 ** 3, 500 * 1024 ** 3, 1 * 1024 ** 3, 1 * 1024 ** 3];

    await runNight(nightOptions(dir, "night-round-disk", {
      minHours: 1,
      list: fakeList([target("a"), target("b")]).list,
      crew: crew.crew,
      sleep: clock.sleep,
      now: clock.now,
      diskFree: (): number => reads.shift() ?? 500 * 1024 ** 3,
      clearCache: (): void => {}
    }));

    assert.deepEqual(crew.calls, ["owner/a", "owner/b"], "round 2 stops on low disk before the re-check");
    const events = readEvents(join(dir, "runs", "night-round-disk", "events.jsonl"));
    const rounds = events.filter((event) => event.kind === "round");
    assert.equal(rounds.length, 1, "no further round runs after the stop");
    assert.equal(
      events.some((event) => event.kind === "stopped" && /low disk/.test(event.message)),
      true,
      "the round's stop is logged"
    );
    assert.ok(existsSync(join(dir, "runs", "night-round-disk", "morning-report.md")), "the report is still written");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a repository whose re-check could not happen still counts by its earlier result", async () => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-night-"));
  try {
    const clock = fakeClock();
    const crew = fakeCrew({
      "owner/a": [result("owner/a", {
        status: "broken",
        cause: "the tests fail on the newest Node",
        kind: "code",
        outcome: "not-repaired",
        reason: "no attempt produced a verified repair"
      }), "error"],
      "owner/b": [result("owner/b")]
    });

    await runNight(nightOptions(dir, "night-recheck-lost", {
      minHours: 1,
      list: fakeList([target("a"), target("b")]).list,
      crew: crew.crew,
      sleep: clock.sleep,
      now: clock.now
    }));

    const report = readFileSync(join(dir, "runs", "night-recheck-lost", "morning-report.md"), "utf8");
    assert.ok(
      report.includes("2 repositories knocked on: 1 still work, 1 stopped working, 0 have nothing to run, 0 could not be checked"),
      "the failed re-check does not hide the earlier broken result"
    );
    assert.ok(
      report.includes("- owner/a: the tests fail on the newest Node — the repair did not finish (no attempt produced a verified repair)"),
      "the repository appears under Stopped working"
    );
    assert.ok(
      report.includes("— owner/a: the crew workflow failed"),
      "the failed re-check still appears under Went wrong tonight"
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Tirion that fails the preflight means checks only, and every repository says so in the report", async () => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-night-"));
  try {
    const clock = fakeClock();
    const crew = fakeCrew({
      "owner/a": [result("owner/a", {
        status: "broken",
        cause: "the tests fail on the newest Node",
        kind: "code",
        outcome: "no-repair"
      })]
    });

    await runNight(nightOptions(dir, "night-preflight", {
      list: fakeList([target("a")]).list,
      crew: crew.crew,
      sleep: clock.sleep,
      now: clock.now,
      preflight: async (): Promise<{ gh: boolean; tirion: boolean }> => ({ gh: true, tirion: false })
    }));

    assert.ok(crew.requests.every((request) => request.checkOnly === true), "the night runs as checks only");
    const events = readEvents(join(dir, "runs", "night-preflight", "events.jsonl"));
    assert.ok(
      events.some((event) => event.kind === "preflight" && /tirion not set up/.test(event.message)),
      "the preflight logs what passed"
    );
    const setup = events.filter((event) => event.kind === "error");
    assert.equal(setup.length, 1);
    assert.equal((setup[0].data as { tirionSetup?: boolean }).tirionSetup, true);
    const report = readFileSync(join(dir, "runs", "night-preflight", "morning-report.md"), "utf8");
    assert.ok(report.includes("- owner/a: the tests fail on the newest Node — not repaired: Tirion was not set up"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a repair that meets an unset-up Tirion turns repairs off for the rest of the night", async () => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-night-"));
  try {
    const clock = fakeClock();
    const crew = fakeCrew({
      "owner/a": [result("owner/a", {
        status: "broken",
        cause: "the tests fail on the newest Node",
        kind: "code",
        outcome: "not-repaired",
        reason: "setup"
      })],
      "owner/b": [result("owner/b", {
        status: "broken",
        cause: "a dependency stopped installing",
        kind: "dependency",
        outcome: "no-repair"
      })]
    });

    await runNight(nightOptions(dir, "night-setup", {
      list: fakeList([target("a"), target("b")]).list,
      crew: crew.crew,
      sleep: clock.sleep,
      now: clock.now
    }));

    assert.deepEqual(
      crew.requests.map((request) => request.checkOnly === true),
      [false, true],
      "after the setup failure the next repository is only checked"
    );
    const events = readEvents(join(dir, "runs", "night-setup", "events.jsonl"));
    assert.equal(
      events.filter((event) => event.kind === "error" && (event.data as { tirionSetup?: boolean }).tirionSetup).length,
      1,
      "the night logs one error that says Tirion is not set up"
    );
    const report = readFileSync(join(dir, "runs", "night-setup", "morning-report.md"), "utf8");
    assert.ok(report.includes("- owner/a: the tests fail on the newest Node — not repaired: Tirion was not set up"));
    assert.ok(report.includes("- owner/b: a dependency stopped installing — not repaired: Tirion was not set up"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a restart picks up a repository whose latest result was requeued as still pending", async () => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-night-"));
  try {
    const clock = fakeClock();
    const network = (): CrewResult => result("owner/a", {
      status: "broken",
      cause: "the step could not reach the registry or host it needed",
      kind: "network",
      outcome: "no-repair"
    });
    const reads = [500 * 1024 ** 3, 500 * 1024 ** 3, 1 * 1024 ** 3, 1 * 1024 ** 3];
    const first = fakeCrew({
      "owner/a": [network()],
      "owner/b": [result("owner/b")]
    });

    await runNight(nightOptions(dir, "night-requeue", {
      list: fakeList([target("a"), target("b")]).list,
      crew: first.crew,
      sleep: clock.sleep,
      now: clock.now,
      diskFree: (): number => reads.shift() ?? 500 * 1024 ** 3
    }));
    assert.deepEqual(
      first.calls,
      ["owner/a", "owner/b"],
      "the network failure is requeued, and the night stops on low disk before the retry"
    );

    const second = fakeCrew({ "owner/a": [result("owner/a")] });
    await runNight(nightOptions(dir, "night-requeue", {
      list: fakeList([target("a"), target("b")]).list,
      crew: second.crew,
      sleep: clock.sleep,
      now: clock.now
    }));
    assert.deepEqual(second.calls, ["owner/a"], "the requeued repository is still pending; the finished one is skipped");
    const events = readEvents(join(dir, "runs", "night-requeue", "events.jsonl"));
    assert.ok(
      events.some((event) => event.kind === "restart" && /picking up at a \(1 of 2 done\)/.test(event.message))
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("under 4 GB free the run clears its package caches and goes on; below 2 GB after clearing it stops", async () => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-night-"));
  try {
    const clock = fakeClock();
    const reads = [3 * 1024 ** 3, 3 * 1024 ** 3, 1.5 * 1024 ** 3, 1.5 * 1024 ** 3];
    let cleared = 0;
    const crew = fakeCrew({ "owner/a": [result("owner/a")], "owner/b": [result("owner/b")] });

    await runNight(nightOptions(dir, "night-clear", {
      list: fakeList([target("a"), target("b")]).list,
      crew: crew.crew,
      sleep: clock.sleep,
      now: clock.now,
      diskFree: (): number => reads.shift() ?? 500 * 1024 ** 3,
      clearCache: (): void => { cleared += 1; }
    }));

    assert.deepEqual(crew.calls, ["owner/a"], "the night goes on after clearing once, then stops before b");
    assert.equal(cleared, 2, "the caches are cleared at each low-disk check");
    const events = readEvents(join(dir, "runs", "night-clear", "events.jsonl"));
    assert.deepEqual(events.filter((event) => event.kind === "disk").map((event) => event.message), [
      "low disk (3.0 GB free): cleared this run's package caches",
      "low disk (1.5 GB free): cleared this run's package caches"
    ]);
    const stopped = events.find((event) => event.kind === "stopped");
    assert.ok(stopped, "the stop is logged");
    assert.equal(stopped.message, "stopped: low disk (1.5 GB free)");
    assert.deepEqual(stopped.data, { freeBytes: 1.5 * 1024 ** 3, done: 1, total: 2 });
    const report = readFileSync(join(dir, "runs", "night-clear", "morning-report.md"), "utf8");
    assert.ok(report.startsWith(
      "Stopped early (low disk (1.5 GB free)) after 1 of 2 repositories: "
      + "1 repositories knocked on: 1 still work, 0 stopped working, 0 have nothing to run, "
      + "0 could not be checked, 0 repaired, 0 refused by SonarQube."
    ), "the report opens with the stopped-early line");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the run's package caches under the work folder are really deleted", async () => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-night-"));
  const prior = process.env.NIGHTSHIFT_WORK;
  process.env.NIGHTSHIFT_WORK = join(dir, "work");
  try {
    mkdirSync(join(dir, "work", ".cache", "npm"), { recursive: true });
    writeFileSync(join(dir, "work", ".cache", "npm", "pack.tgz"), "");
    const clock = fakeClock();
    const crew = fakeCrew({ "owner/a": [result("owner/a")] });

    await runNight(nightOptions(dir, "night-cache", {
      list: fakeList([target("a")]).list,
      crew: crew.crew,
      sleep: clock.sleep,
      now: clock.now,
      diskFree: (): number => 3 * 1024 ** 3,
      clearCache: undefined
    }));

    assert.equal(existsSync(join(dir, "work", ".cache")), false, "the .cache folder is gone");
    assert.ok(
      readEvents(join(dir, "runs", "night-cache", "events.jsonl")).some((event) => event.kind === "disk"),
      "clearing is logged as a disk event"
    );
  } finally {
    if (prior === undefined) delete process.env.NIGHTSHIFT_WORK;
    else process.env.NIGHTSHIFT_WORK = prior;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("low disk stops the night before the next repository, still writing the report and the totals", async () => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-night-"));
  try {
    const clock = fakeClock();
    let reads = 0;
    const crew = fakeCrew({
      "owner/a": [result("owner/a")],
      "owner/b": [result("owner/b")]
    });

    await runNight(nightOptions(dir, "night-disk", {
      list: fakeList([target("a"), target("b")]).list,
      crew: crew.crew,
      sleep: clock.sleep,
      now: clock.now,
      diskFree: (): number => (reads += 1) === 1 ? 500 * 1024 ** 3 : 1 * 1024 ** 3
    }));

    assert.deepEqual(crew.calls, ["owner/a"], "no new repository is taken once the disk is low");
    const events = readEvents(join(dir, "runs", "night-disk", "events.jsonl"));
    assert.ok(
      events.some((event) => event.kind === "stopped" && event.message === "stopped: low disk (1.0 GB free)"),
      "the stop is logged with the free space"
    );
    assert.ok(events.some((event) => event.kind === "finished"), "the totals are still logged");
    assert.ok(existsSync(join(dir, "runs", "night-disk", "morning-report.md")), "the report is still written");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--no-pull-requests is recorded in the start event and reaches every crew", async () => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-night-"));
  try {
    const clock = fakeClock();
    const crew = fakeCrew({ "owner/a": [result("owner/a")] });

    await runNight(nightOptions(dir, "night-nopr", {
      list: fakeList([target("a")]).list,
      crew: crew.crew,
      sleep: clock.sleep,
      now: clock.now,
      noPullRequests: true
    }));

    assert.ok(crew.requests.every((request) => request.noPullRequests === true), "every crew is told");
    const events = readEvents(join(dir, "runs", "night-nopr", "events.jsonl"));
    const start = events.find((event) => event.kind === "start");
    assert.ok(start, "the night logs its start");
    assert.equal((start?.data as { pullRequests?: boolean }).pullRequests, false, "the start event records the mode");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("without --no-pull-requests the start event records pull requests as allowed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-night-"));
  try {
    const clock = fakeClock();
    const crew = fakeCrew({ "owner/a": [result("owner/a")] });

    await runNight(nightOptions(dir, "night-pr", {
      list: fakeList([target("a")]).list,
      crew: crew.crew,
      sleep: clock.sleep,
      now: clock.now
    }));

    assert.ok(crew.requests.every((request) => request.noPullRequests !== true));
    const events = readEvents(join(dir, "runs", "night-pr", "events.jsonl"));
    const start = events.find((event) => event.kind === "start");
    assert.equal((start?.data as { pullRequests?: boolean }).pullRequests, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a --run value that is not one plain name is refused with the usage message", () => {
  assert.equal(parseArgs(["--run", "../x"]), null);
  assert.equal(parseArgs(["--run", "a/b"]), null);
  assert.equal(parseArgs(["--run", ""]), null);
  assert.notEqual(parseArgs(["--run", "night-1"]), null);
  const child = spawnSync(process.execPath, ["src/night.ts", "--run", "../x"], { encoding: "utf8" });
  assert.equal(child.status, 1, "the night refuses to start");
  assert.match(child.stderr, /usage: node src\/night\.ts --run <runId>/, "the usage message is shown");
});

test("--min-hours 0 is accepted (no follow-up rounds) while --limit still needs a positive number", () => {
  assert.deepEqual(parseArgs(["--run", "night-1", "--min-hours", "0"]), { runId: "night-1", minHours: 0 });
  assert.deepEqual(parseArgs(["--run", "night-1", "--min-hours", "1.5"]), { runId: "night-1", minHours: 1.5 });
  assert.equal(parseArgs(["--run", "night-1", "--min-hours", "-1"]), null);
  assert.equal(parseArgs(["--run", "night-1", "--min-hours", "x"]), null);
  assert.deepEqual(parseArgs(["--run", "night-1", "--limit", "3"]), { runId: "night-1", limit: 3 });
  assert.equal(parseArgs(["--run", "night-1", "--limit", "0"]), null);
  assert.equal(parseArgs(["--run", "night-1", "--limit", "-2"]), null);
});

test("the Tirion budget stops repairs but not checks, and the reason reaches the results and the report", async () => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-night-"));
  try {
    const clock = fakeClock();
    const spent = (inputTokens: number) => ({ runs: 1, inputTokens, outputTokens: 10, costUsd: 0.01 });
    const crew = fakeCrew({
      "owner/a": [result("owner/a", {
        status: "broken",
        cause: "the tests fail on the newest Node",
        kind: "code",
        outcome: "patch-only",
        patchPath: "runs/night-budget/patches/a.patch",
        tirion: spent(150)
      })],
      "owner/b": [result("owner/b", {
        status: "broken",
        cause: "a dependency stopped installing",
        kind: "dependency",
        outcome: "no-repair"
      })]
    });

    await runNight(nightOptions(dir, "night-budget", {
      config: { ...CONFIG, maxTirionInputTokensPerNight: 100 },
      list: fakeList([target("a"), target("b")]).list,
      crew: crew.crew,
      sleep: clock.sleep,
      now: clock.now
    }));

    assert.deepEqual(crew.calls, ["owner/a", "owner/b"], "checks go on after the budget");
    assert.deepEqual(
      crew.requests.map((request) => request.checkOnly === true),
      [false, true],
      "the repository after the budget is only checked"
    );
    assert.equal(crew.requests[1].checkOnlyReason, "the night's Tirion budget was used up");
    const events = readEvents(join(dir, "runs", "night-budget", "events.jsonl"));
    const budget = events.filter((event) => event.kind === "budget");
    assert.equal(budget.length, 1, "one budget event is logged");
    assert.match(
      budget[0].message,
      /the night's Tirion budget is used up: 150 of 100 input tokens; checks go on, repairs stop/
    );
    const report = readFileSync(join(dir, "runs", "night-budget", "morning-report.md"), "utf8");
    assert.ok(
      report.includes("- owner/b: a dependency stopped installing — not repaired: the night's Tirion budget was used up")
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a checks-only night needs only git: no listing, no account preflight, plain-git clones, rules-only crews", async () => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-night-"));
  try {
    const clock = fakeClock();
    const crew = fakeCrew({
      "big14way/a": [result("big14way/a", {
        status: "broken",
        cause: "not diagnosed (checks only)",
        kind: "checker",
        outcome: "no-repair",
        reason: "checks only"
      })],
      "big14way/b": [result("big14way/b")]
    });

    await runNight(nightOptions(dir, "night-checksonly", {
      checksOnly: true,
      only: ["a", "b"],
      list: async (): Promise<Target[]> => { throw new Error("a checks-only night lists no targets with gh"); },
      crew: crew.crew,
      sleep: clock.sleep,
      now: clock.now,
      preflight: async (): Promise<{ gh: boolean; tirion: boolean }> => {
        throw new Error("a checks-only night runs no account preflight");
      },
      gitCheck: async (): Promise<boolean> => true
    }));

    assert.deepEqual(crew.calls, ["big14way/a", "big14way/b"], "every named repository is checked");
    assert.ok(crew.requests.every((request) => request.checkOnly === true), "no repair is attempted");
    assert.ok(crew.requests.every((request) => request.checkOnlyReason === "checks only"), "the reason is recorded");
    assert.ok(crew.requests.every((request) => request.rulesOnly === true), "the diagnosis uses the fixed rules only");
    assert.ok(crew.requests.every((request) => request.clone === cloneAnonymously), "clones go through plain git over https");
    const queue = JSON.parse(readFileSync(join(dir, "runs", "night-checksonly", "queue.json"), "utf8")) as Target[];
    assert.deepEqual(queue.map((item) => item.repo), ["big14way/a", "big14way/b"], "the queue holds the owner's named repositories");
    const events = readEvents(join(dir, "runs", "night-checksonly", "events.jsonl"));
    assert.ok(
      events.some((event) => event.kind === "preflight" && event.message === "preflight: git ok, checks only (no repairs, no model)"),
      "the preflight checks only git"
    );
    const broken = events.find((event) => event.kind === "result" && (event.data as CrewResult).repo === "big14way/a");
    assert.equal(broken?.message, "big14way/a broken, not repaired", "the result line says what happened");
    const report = readFileSync(join(dir, "runs", "night-checksonly", "morning-report.md"), "utf8");
    assert.equal(
      report.split("\n")[2],
      "Checks only: no repairs were attempted.",
      "the note sits under the count line"
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--checks-only needs --only, and with it the arguments parse", () => {
  assert.deepEqual(parseArgs(["--run", "night-1", "--checks-only", "--only", "a,b"]), {
    runId: "night-1",
    only: ["a", "b"],
    checksOnly: true
  });
  assert.equal(parseArgs(["--run", "night-1", "--checks-only"]), null);
  assert.equal(parseArgs(["--run", "night-1", "--checks-only", "--limit", "2"]), null);
  const child = spawnSync(process.execPath, ["src/night.ts", "--run", "night-1", "--checks-only"], { encoding: "utf8" });
  assert.equal(child.status, 1, "the night refuses to start");
  assert.match(child.stderr, /checks-only needs --only/, "the usage error names what is missing");
});

test("the work folder is created before the first disk check, so a fresh clone does not crash on it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-night-"));
  const prior = process.env.NIGHTSHIFT_WORK;
  process.env.NIGHTSHIFT_WORK = join(dir, "fresh-work");
  try {
    const clock = fakeClock();
    const crew = fakeCrew({ "owner/a": [result("owner/a")] });

    await runNight(nightOptions(dir, "night-work", {
      list: fakeList([target("a")]).list,
      crew: crew.crew,
      sleep: clock.sleep,
      now: clock.now,
      diskFree: undefined
    }));

    assert.ok(existsSync(join(dir, "fresh-work")), "the work folder exists before the disk check reads it");
  } finally {
    if (prior === undefined) delete process.env.NIGHTSHIFT_WORK;
    else process.env.NIGHTSHIFT_WORK = prior;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("without a Tirion budget there is no limit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-night-"));
  try {
    const clock = fakeClock();
    const spent = (inputTokens: number) => ({ runs: 1, inputTokens, outputTokens: 10, costUsd: 0.01 });
    const crew = fakeCrew({
      "owner/a": [result("owner/a", {
        status: "broken",
        cause: "the tests fail on the newest Node",
        kind: "code",
        outcome: "not-repaired",
        reason: "no attempt produced a verified repair",
        tirion: spent(150)
      })],
      "owner/b": [result("owner/b", {
        status: "broken",
        cause: "a dependency stopped installing",
        kind: "dependency",
        outcome: "not-repaired",
        reason: "no attempt produced a verified repair",
        tirion: spent(150)
      })]
    });

    await runNight(nightOptions(dir, "night-nolimit", {
      list: fakeList([target("a"), target("b")]).list,
      crew: crew.crew,
      sleep: clock.sleep,
      now: clock.now
    }));

    assert.ok(crew.requests.every((request) => request.checkOnly !== true), "every repair still runs");
    assert.equal(
      readEvents(join(dir, "runs", "night-nolimit", "events.jsonl"))
        .filter((event) => event.kind === "budget").length,
      0,
      "no budget event is logged"
    );
    const report = readFileSync(join(dir, "runs", "night-nolimit", "morning-report.md"), "utf8");
    assert.ok(!report.includes("the night's Tirion budget"), "no budget reason appears");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
