import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openRunLog, redactPaths } from "../src/log.ts";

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
  assert.match(human[0], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z  info  first event$/);
  assert.match(human[1], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z  info  second event$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no written log line or event data contains the home folder", () => {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-log-"));
  const home = mkdtempSync(join(tmpdir(), "night-shift-home-"));
  const prior = process.env.HOME;
  process.env.HOME = home;
  try {
    openRunLog("run-2", dir).event("step", `failed in ${join(home, "Developer/doorknock/.work/name")}`, {
      dir: join(home, "Developer"),
      tail: `at ${join(home, "Developer/doorknock/.work/name/src/a.ts")}:12`
    });

    const text = readFileSync(join(dir, "run-2", "events.jsonl"), "utf8")
      + readFileSync(join(dir, "run-2", "night-shift.log"), "utf8");
    assert.ok(!text.includes(home), "the home folder never appears");
    assert.ok(text.includes("~/Developer/doorknock/.work/name"), "it appears as ~");
    assert.ok(text.includes('"dir":"~/Developer"'), "event data is redacted too");
  } finally {
    if (prior === undefined) delete process.env.HOME;
    else process.env.HOME = prior;
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("redactPaths replaces HOME with ~ only at a folder boundary", () => {
  const prior = process.env.HOME;
  process.env.HOME = "/Users/example";
  try {
    assert.equal(redactPaths("/Users/example/Developer"), "~/Developer");
    assert.equal(redactPaths("/Users/example"), "~");
    assert.equal(redactPaths("/Users/example-private/x"), "/Users/example-private/x");
    assert.equal(redactPaths("/Users/examples/x"), "/Users/examples/x");
  } finally {
    if (prior === undefined) delete process.env.HOME;
    else process.env.HOME = prior;
  }
});

test("a run id that is not one plain name is refused, and no folder is created", () => {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-log-"));
  try {
    for (const runId of ["../x", "a/b", "", ".hidden", "x/../y", "/abs"]) {
      assert.throws(() => openRunLog(runId, dir), /run id/, runId);
    }
    assert.equal(readdirSync(dir).length, 0, "no run folder is written for a refused id");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
