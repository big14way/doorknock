import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { DoorknockConfig } from "../src/config.ts";
import type { CrewRequest, CrewResult } from "../src/crew.ts";
import { runNight, type ListTargets, type NightOptions, type PrState, type RunCrew } from "../src/night.ts";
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
const fakeCrew = (script: Record<string, (CrewResult | "error")[]>): { crew: RunCrew; calls: string[] } => {
  const calls: string[] = [];
  const next: Record<string, number> = {};
  const crew: RunCrew = async (request: CrewRequest): Promise<CrewResult> => {
    const repo = request.target.repo;
    calls.push(repo);
    const at = next[repo] ?? 0;
    next[repo] = at + 1;
    const answers = script[repo] ?? [];
    const answer = answers[Math.min(at, answers.length - 1)] ?? result(repo);
    if (answer === "error") throw new Error("the crew workflow failed");
    request.log?.event("result", `${repo} ${answer.status}`, answer);
    return answer;
  };
  return { crew, calls };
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
      "owner/c": ["error", result("owner/c", { status: "broken", cause: "the tests fail", kind: "code", outcome: "not-repaired", reason: "no attempt produced a verified repair" })]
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
    assert.deepEqual(crew.calls, ["owner/a", "owner/b", "owner/c", "owner/c"], "only the unfinished repository is tried again");

    const events = readEvents(join(dir, "runs", "night-1", "events.jsonl"));
    const restart = events.filter((event) => event.kind === "restart");
    assert.equal(restart.length, 1, "the restart is logged");
    assert.match(restart[0].message, /picking up at c \(2 of 3 done\)/);
    assert.ok(events.some((event) => event.kind === "finished"), "the night logs its totals");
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
        gate: "PASSED"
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
