import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const script = fileURLToPath(new URL("../src/demo-workflow.ts", import.meta.url));

type StepEvent = { kind: string; message: string; data: { step?: number } };

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

const readEvents = (dir: string, runId: string): StepEvent[] => {
  try {
    return readFileSync(join(dir, "runs", runId, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as StepEvent);
  } catch {
    return [];
  }
};

const waitForStep = async (dir: string, runId: string, step: number, timeoutMs: number): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (readEvents(dir, runId).some((event) => event.data.step === step)) return true;
    await sleep(25);
  }
  return false;
};

const exitOf = (child: ChildProcess): Promise<{ code: number | null; signal: string | null }> =>
  new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });

const startDemo = (dir: string, runId: string): ChildProcess =>
  // OMEGA_HOME keeps the run store's key file inside the test directory.
  spawn(process.execPath, [script, runId], {
    cwd: dir,
    stdio: "ignore",
    env: { ...process.env, OMEGA_HOME: join(dir, "omega-home") }
  });

test(
  "killing the demo workflow during step 2 and restarting does not repeat step 1",
  { timeout: 120_000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "night-shift-resume-"));
    const runId = "demo-crash";
    try {
      const first = startDemo(dir, runId);
      const firstExit = exitOf(first);
      assert.equal(
        await waitForStep(dir, runId, 2, 30_000),
        true,
        "the workflow never reached step 2, so there was nothing to kill"
      );
      first.kill("SIGKILL");
      assert.deepEqual(await firstExit, { code: null, signal: "SIGKILL" });

      const second = startDemo(dir, runId);
      const secondExit = exitOf(second);
      assert.deepEqual(await secondExit, { code: 0, signal: null }, "the restarted workflow finished");

      const steps = readEvents(dir, runId)
        .filter((event) => event.kind === "step")
        .map((event) => event.data.step);
      assert.equal(steps.filter((step) => step === 1).length, 1, "step 1 ran exactly once");
      assert.equal(steps.filter((step) => step === 3).length, 1, "the restart finished the workflow");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
);
