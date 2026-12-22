import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { cacheEnv } from "../src/childenv.ts";
import { checkRepo, type RepoCheck, type StepOutcome, type StepRequest, type StepRunner } from "../src/scout.ts";

const ok = (output = "done\n"): StepOutcome => ({ exitCode: 0, timedOut: false, missing: false, output });
const failed = (output = "failed\n"): StepOutcome => ({ exitCode: 1, timedOut: false, missing: false, output });
const missingTool = (output = "spawn npm ENOENT"): StepOutcome =>
  ({ exitCode: -1, timedOut: false, missing: true, output });
const timedOut = (output = "still going\n"): StepOutcome =>
  ({ exitCode: -1, timedOut: true, missing: false, output });

/** A clone that writes a package.json and extra files instead of running git. */
const fakeClone = (pkg: Record<string, unknown> | null, files: string[] = []) =>
  async ({ dir }: { repo: string; dir: string }): Promise<void> => {
    mkdirSync(dir, { recursive: true });
    if (pkg !== null) writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
    for (const file of files) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), "");
    }
  };

/** A runner that plays back one outcome per step name and records every request. */
const fakeRunner = (script: Record<string, StepOutcome>): { run: StepRunner; seen: StepRequest[] } => {
  const seen: StepRequest[] = [];
  const run: StepRunner = async (request) => {
    seen.push(request);
    const step = request.args[0] === "run" ? request.args[1] : "install";
    const outcome = script[step];
    if (outcome === undefined) {
      throw new Error(`unexpected command ${request.command} ${request.args.join(" ")}`);
    }
    return outcome;
  };
  return { run, seen };
};

/** One check with a fake clone and a fake runner; returns what happened. */
const runCheck = async (options: {
  pkg?: Record<string, unknown> | null;
  files?: string[];
  script: Record<string, StepOutcome>;
}): Promise<{ check: RepoCheck; seen: StepRequest[]; work: string; runId: string }> => {
  const work = mkdtempSync(join(tmpdir(), "doorknock-scout-"));
  const runId = `scout-test-${Math.random().toString(36).slice(2, 10)}`;
  const { run, seen } = fakeRunner(options.script);
  const check = await checkRepo({
    repo: "owner/name",
    runId,
    workDir: work,
    run,
    clone: fakeClone(options.pkg === undefined ? {} : options.pkg, options.files ?? [])
  });
  return { check, seen, work, runId };
};

const cleanUp = (work: string, runId: string): void => {
  rmSync(work, { recursive: true, force: true });
  rmSync(join("runs", runId), { recursive: true, force: true });
};

test("checkRepo reports works when install, build and test all pass", async () => {
  const { check, seen, work, runId } = await runCheck({
    pkg: { scripts: { build: "tsc", test: "node --test" } },
    script: { install: ok("installed\n"), build: ok("built\n"), test: ok("tested\n") }
  });
  try {
    assert.equal(check.repo, "owner/name");
    assert.equal(check.projectDir, join(work, "name"));
    assert.equal(check.manager, "npm");
    assert.equal(check.status, "works");
    assert.deepEqual(check.steps.map((step) => step.name), ["install", "build", "test"]);
    assert.ok(check.steps.every((step) => step.ok));
    assert.deepEqual(seen[0].args, ["install", "--no-audit", "--no-fund"]);
    assert.equal(seen[0].cwd, join(work, "name"));
    assert.equal(readFileSync(join("runs", runId, "repos", "name", "install.log"), "utf8"), "installed\n");
    assert.equal(existsSync(join(work, "name")), false, "a working clone is deleted");
  } finally {
    cleanUp(work, runId);
  }
});

test("checkRepo stops at the first failing step and keeps the broken clone", async () => {
  const { check, seen, work, runId } = await runCheck({
    pkg: { scripts: { build: "tsc", test: "node --test" } },
    files: ["node_modules/left-behind.txt"],
    script: { install: ok(), build: failed("build failed\n") }
  });
  try {
    assert.equal(check.status, "broken");
    assert.deepEqual(check.steps.map((step) => step.name), ["install", "build"]);
    assert.equal(check.steps[1].ok, false);
    assert.equal(check.steps[1].tail, "build failed");
    assert.deepEqual(seen.map((request) => request.args[0]), ["install", "run"], "the test step never ran");
    assert.equal(existsSync(join(work, "name")), true, "a broken clone is kept for the repair step");
    assert.equal(existsSync(join(work, "name", "node_modules")), false, "node_modules is removed");
  } finally {
    cleanUp(work, runId);
  }
});

test("checkRepo reports nothing-to-run when the clone has no package.json", async () => {
  const { check, seen, work, runId } = await runCheck({ pkg: null, script: {} });
  try {
    assert.deepEqual(check, {
      repo: "owner/name",
      projectDir: null,
      manager: null,
      status: "nothing-to-run",
      steps: []
    });
    assert.deepEqual(seen, [], "no command ran");
    assert.equal(existsSync(join(work, "name")), false, "the clone is deleted");
  } finally {
    cleanUp(work, runId);
  }
});

test("checkRepo reports nothing-to-run when only the install step exists and it passes", async () => {
  const { check, work, runId } = await runCheck({ pkg: {}, script: { install: ok() } });
  try {
    assert.equal(check.status, "nothing-to-run");
    assert.deepEqual(check.steps.map((step) => step.name), ["install"]);
    assert.ok(check.steps[0].ok);
  } finally {
    cleanUp(work, runId);
  }
});

test("checkRepo reports tool-missing without counting it as broken", async () => {
  const { check, work, runId } = await runCheck({
    pkg: { scripts: { build: "tsc" } },
    script: { install: missingTool() }
  });
  try {
    assert.equal(check.status, "tool-missing");
    assert.deepEqual(check.steps, []);
    assert.equal(existsSync(join(work, "name")), false, "nothing to repair");
  } finally {
    cleanUp(work, runId);
  }
});

test("checkRepo marks a step that ran past its timeout", async () => {
  const { check, work, runId } = await runCheck({
    pkg: { scripts: { test: "node --test" } },
    script: { install: ok(), test: timedOut() }
  });
  try {
    assert.equal(check.status, "broken");
    assert.deepEqual(check.steps.map((step) => step.name), ["install", "test"]);
    assert.equal(check.steps[1].timedOut, true);
    assert.equal(check.steps[1].ok, false);
  } finally {
    cleanUp(work, runId);
  }
});

test("a failing step's report keeps the first 20 lines of its output next to the tail", async () => {
  const output = [...Array(80).keys()].map((n) => `line ${n + 1}`).join("\n");
  const { check, work, runId } = await runCheck({
    pkg: { scripts: { build: "tsc" } },
    script: { install: ok(), build: failed(`${output}\n`) }
  });
  try {
    const step = check.steps[1];
    assert.equal(step.head.split("\n").length, 20, "exactly the first 20 lines");
    assert.ok(step.head.startsWith("line 1\n"), "the head starts at the first line");
    assert.ok(step.head.endsWith("line 20"), "it ends at line 20");
    assert.equal(step.head.includes("line 21"), false, "nothing beyond the first 20");
    assert.ok(step.tail.endsWith("line 80"), "the tail still holds the last 60");
  } finally {
    cleanUp(work, runId);
  }
});

test("a step that failed on a full disk could not be checked, and keeps no clone", async () => {
  const outputs = ["npm error code ENOSPC\nnpm error no space left on device\n", "fs: no space left on device, close some files\n"];
  for (const output of outputs) {
    const { check, work, runId } = await runCheck({
      pkg: { scripts: { build: "tsc" } },
      script: { install: failed(output) }
    });
    try {
      assert.equal(check.status, "tool-missing", output);
      assert.equal(check.diskFull, true, output);
      assert.deepEqual(check.steps.map((step) => step.name), ["install"], output);
      assert.equal(existsSync(join(work, "name")), false, "nothing to diagnose or repair, so no clone is kept");
    } finally {
      cleanUp(work, runId);
    }
  }
});

test("a saved step log never contains the home folder", async () => {
  const home = mkdtempSync(join(tmpdir(), "doorknock-scout-home-"));
  const prior = process.env.HOME;
  process.env.HOME = home;
  try {
    const noisy = `node:internal/modules/cjs/loader:1145\n  at ${join(home, "Developer/doorknock/.work/name/src/a.ts")}:12:9\n`;
    const { work, runId } = await runCheck({ pkg: {}, script: { install: ok(noisy) } });
    try {
      const log = readFileSync(join("runs", runId, "repos", "name", "install.log"), "utf8");
      assert.ok(!log.includes(home), "the home folder never appears");
      assert.ok(log.includes("~/Developer/doorknock/.work/name/src/a.ts"), "it appears as ~");
    } finally {
      cleanUp(work, runId);
    }
  } finally {
    if (prior === undefined) delete process.env.HOME;
    else process.env.HOME = prior;
    rmSync(home, { recursive: true, force: true });
  }
});

test("commands run with only PATH, HOME, LANG, TMPDIR, CI=1 and the work folder's caches, never this project's secrets", async () => {
  process.env.FIREWORKS_API_KEY = "not-for-the-guest";
  process.env.SONAR_TOKEN = "also-not-for-the-guest";
  try {
    const { seen, work, runId } = await runCheck({ pkg: {}, script: { install: ok() } });
    try {
      const expected: Record<string, string> = { CI: "1", ...cacheEnv(work) };
      for (const key of ["PATH", "HOME", "LANG", "TMPDIR"]) {
        if (process.env[key] !== undefined) expected[key] = process.env[key] as string;
      }
      assert.deepEqual(seen[0].env, expected);
      assert.equal("FIREWORKS_API_KEY" in seen[0].env, false);
      assert.equal("SONAR_TOKEN" in seen[0].env, false);
    } finally {
      cleanUp(work, runId);
    }
  } finally {
    delete process.env.FIREWORKS_API_KEY;
    delete process.env.SONAR_TOKEN;
  }
});
