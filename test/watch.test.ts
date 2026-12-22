import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import type { RunLog } from "../src/log.ts";
import { watchNight, type StartNight } from "../src/watch.ts";

type End = { exitCode: number | null; signal: string | null };

/** A night that answers from a script, repeating the last answer; counts its calls and arguments. */
const fakeNight = (ends: End[]): { start: StartNight; calls: () => number; args: string[][] } => {
  let calls = 0;
  let next = 0;
  const args: string[][] = [];
  const start: StartNight = async (argv) => {
    calls += 1;
    args.push([...argv]);
    const answer = ends[Math.min(next, ends.length - 1)];
    next += 1;
    return answer;
  };
  return { start, calls: () => calls, args };
};

/** A run log that records its events in memory. */
const recordingLog = (): { log: RunLog; events: { kind: string; message: string }[] } => {
  const events: { kind: string; message: string }[] = [];
  const log: RunLog = {
    event: (kind, message): void => {
      events.push({ kind, message });
    }
  };
  return { log, events };
};

/** A sleep that records the waits instead of waiting. */
const recordingSleep = (): { sleep: (ms: number) => Promise<void>; waits: number[] } => {
  const waits: number[] = [];
  return { sleep: async (ms): Promise<void> => { waits.push(ms); }, waits };
};

const watched = (night: { start: StartNight }) => (log: RunLog, sleep: (ms: number) => Promise<void>) =>
  watchNight({ argv: ["--run", "watch-1"], start: night.start, log, sleep });

test("a clean exit ends the watch with no watchdog event", async () => {
  const night = fakeNight([{ exitCode: 0, signal: null }]);
  const { log, events } = recordingLog();
  const { sleep, waits } = recordingSleep();

  await watched(night)(log, sleep);

  assert.equal(night.calls(), 1, "the night is started once");
  assert.deepEqual(night.args, [["--run", "watch-1"]], "the night gets the same arguments");
  assert.deepEqual(events, [], "a clean exit logs nothing");
  assert.deepEqual(waits, [], "the watch returns at once");
});

test("a night that exits with an error is logged and started again after 30 seconds", async () => {
  const night = fakeNight([{ exitCode: 1, signal: null }, { exitCode: 0, signal: null }]);
  const { log, events } = recordingLog();
  const { sleep, waits } = recordingSleep();

  await watched(night)(log, sleep);

  assert.equal(night.calls(), 2, "the night is started again");
  assert.deepEqual(events.map((event) => event.message), [
    "the night process ended (exit 1); starting it again in 30 seconds"
  ]);
  assert.deepEqual(waits, [30_000]);
});

test("a night that is killed is started again, with the signal in the watchdog line", async () => {
  const night = fakeNight([{ exitCode: null, signal: "SIGKILL" }, { exitCode: 0, signal: null }]);
  const { log, events } = recordingLog();
  const { sleep, waits } = recordingSleep();

  await watched(night)(log, sleep);

  assert.equal(night.calls(), 2, "the night is started again");
  assert.deepEqual(events.map((event) => event.message), [
    "the night process ended (signal SIGKILL); starting it again in 30 seconds"
  ]);
  assert.deepEqual(waits, [30_000]);
});

test("a night that never exits cleanly is started at most 20 times again", async () => {
  const night = fakeNight([{ exitCode: 1, signal: null }]);
  const { log, events } = recordingLog();
  const { sleep, waits } = recordingSleep();

  await watched(night)(log, sleep);

  assert.equal(night.calls(), 21, "the first start plus twenty restarts");
  assert.equal(events.length, 20, "twenty watchdog events");
  assert.equal(events[0].kind, "watchdog");
  assert.deepEqual(waits, Array(20).fill(30_000));
});

test("a checks-only night's arguments reach the night process unchanged, and a kill is restarted", async () => {
  const night = fakeNight([{ exitCode: null, signal: "SIGKILL" }, { exitCode: 0, signal: null }]);
  const { log, events } = recordingLog();
  const { sleep } = recordingSleep();
  const argv = ["--run", "watch-2", "--checks-only", "--only", "a,b"];

  await watchNight({ argv, start: night.start, log, sleep });

  assert.deepEqual(night.args, [argv, argv], "every start gets the same arguments, checks-only included");
  assert.deepEqual(events.map((event) => event.message), [
    "the night process ended (signal SIGKILL); starting it again in 30 seconds"
  ]);
});

test("a --run value that is not one plain name is refused with the usage message", () => {
  const child = spawnSync(process.execPath, ["src/watch.ts", "--run", "../x"], { encoding: "utf8" });
  assert.equal(child.status, 1, "the watch refuses to start");
  assert.match(child.stderr, /usage: node src\/watch\.ts --run <runId>/, "the usage message is shown");
});
