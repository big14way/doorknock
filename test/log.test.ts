import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openRunLog } from "../src/log.ts";

const readEvents = (dir: string, runId: string) =>
  readFileSync(join(dir, runId, "events.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { time: string; kind: string; message: string; data: unknown });

test("two opens append to the same run log without overwriting", () => {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-log-"));
  try {
  const runId = "run-1";

  openRunLog(runId, dir).event("info", "first event", { step: 1 });
  openRunLog(runId, dir).event("info", "second event");

  const events = readEvents(dir, runId);
  assert.equal(events.length, 2, "the second open appends, it does not overwrite");
  assert.equal(events[0].message, "first event");
  assert.deepEqual(events[0].data, { step: 1 });
  assert.deepEqual(events[1].data, null, "an event without data still has the field");
  for (const event of events) {
    assert.equal(event.kind, "info");
    assert.equal(new Date(event.time).toISOString(), event.time, "time is an ISO string");
  }

  const human = readFileSync(join(dir, runId, "night-shift.log"), "utf8").trim().split("\n");
  assert.equal(human.length, 2);
  assert.match(human[0], /^\d{2}:\d{2}:\d{2}  info  first event$/);
  assert.match(human[1], /^\d{2}:\d{2}:\d{2}  info  second event$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
