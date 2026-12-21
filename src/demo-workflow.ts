import { createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep } from "@future-agi/omega-core";
import { openRunLog, type RunLog } from "./log.ts";
import { openState } from "./state.ts";

const STEP_MS = 1_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

/** One demo step: append a line to the run log, then sleep a second. */
const stepTool = (log: RunLog, step: number) =>
  tool({
    name: `night_shift_step_${step}`,
    description: `Append step ${step} of 3 to the run log, then sleep one second.`,
    inputSchema: { runId: "string" },
    execute: async (input: { runId: string }) => {
      log.event("step", `step ${step} of 3 ran`, { step });
      await sleep(STEP_MS);
      return { step, runId: input.runId };
    }
  });

const workflow = defineWorkflow({
  id: "night-shift-demo",
  name: "Night Shift demo",
  steps: [
    inputStep(),
    toolStep("step_one", "night_shift_step_1", { arguments: { runId: "{{input.runId}}" } }),
    toolStep("step_two", "night_shift_step_2", { arguments: { runId: "{{input.runId}}" } }),
    toolStep("step_three", "night_shift_step_3", { arguments: { runId: "{{input.runId}}" } }),
    outputStep("final", { inputFrom: "nodes.step_three.content" })
  ]
}).workflow;

/**
 * Run (or, after a crash, resume) the demo workflow under `runId`. The
 * checkpointer under `.state/` records every finished round, so a restart with
 * the same `runId` continues where the killed process left off.
 */
export async function runDemoWorkflow(runId: string) {
  const log = openRunLog(runId);
  const { checkpointer } = openState();
  const app = createOmega({ tools: [stepTool(log, 1), stepTool(log, 2), stepTool(log, 3)] });
  log.event("start", "demo workflow starting", { runId });
  const run = await app.runWorkflow(workflow, { runId }, { threadId: runId, checkpointer });
  log.event("done", `demo workflow ${run.status}`, { runId, status: run.status });
  return run;
}

const runId = process.argv[2];
if (runId === undefined) {
  console.error("usage: node src/demo-workflow.ts <runId>");
  process.exitCode = 1;
} else {
  const run = await runDemoWorkflow(runId);
  console.log(`demo workflow ${run.id} ${run.status}`);
}
