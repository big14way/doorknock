/**
 * One crew run with fake steps, for the kill-and-restart resume test in
 * test/crew.test.ts. Arguments: <runId> <repo> <runsDir> <stateDir> <callsDir>
 * <omegaHome>. Every fake step appends a line to <callsDir>, so the test can
 * count which steps ran; the fixer sleeps so there is something to kill.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { runCrew, type Check, type Fix } from "../src/crew.ts";
import type { Ask } from "../src/diagnose.ts";
import { openRunLog } from "../src/log.ts";
import type { RepoCheck } from "../src/scout.ts";

const [runId, repo, runsDir, stateDir, callsDir, omegaHome] = process.argv.slice(2);
process.env.OMEGA_HOME = omegaHome;
mkdirSync(callsDir, { recursive: true });
mkdirSync(omegaHome, { recursive: true });

const broken = (): RepoCheck => ({
  repo,
  projectDir: null,
  manager: "npm",
  status: "broken",
  steps: [
    { name: "test", command: "npm", ok: false, exitCode: 1, seconds: 1, timedOut: false, head: "AssertionError", tail: "AssertionError" }
  ]
});

const note = (file: string): void => {
  appendFileSync(join(callsDir, file), "ran\n");
};

const check: Check = async () => {
  note("checks.txt");
  return broken();
};

const ask: Ask = async () => {
  note("diagnoses.txt");
  return JSON.stringify({
    cause: "the test expects a value the code no longer returns",
    kind: "code",
    repairable: true,
    brief: "update the expected value"
  });
};

const fix: Fix = async (request) => {
  request.log?.event("child", `${request.check.repo} fixer started`);
  note("fixes.txt");
  await new Promise((resolve) => { setTimeout(resolve, 2_000); });
  return {
    repo: request.check.repo,
    outcome: "not-repaired",
    attempts: 1,
    tirion: { runs: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
    reason: "scripted for the resume test"
  };
};

await runCrew({
  runId,
  target: { repo, pushedAt: "2024-01-01T00:00:00Z", pullRequestAllowed: true },
  config: {
    owner: "big14way",
    model: "accounts/fireworks/models/glm-5p3",
    skip: [],
    pullRequestsOnlyIfPushedBefore: "2026-09-01",
    alsoAllowPullRequests: [],
    neverPullRequest: [],
    maxRepairAttempts: 1
  },
  stateDir,
  log: openRunLog(runId, runsDir),
  check,
  ask,
  fix,
  sleep: async (): Promise<void> => {}
});
console.log("crew finished");
