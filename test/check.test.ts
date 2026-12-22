import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { checkRepository, exitCodeOf, parseRepoArg, verdictLine, type CheckVerdict } from "../src/check.ts";
import type { StepOutcome, StepRunner } from "../src/scout.ts";

const ok = (output = "done\n"): StepOutcome => ({ exitCode: 0, timedOut: false, missing: false, output });
const failed = (output = "failed\n"): StepOutcome => ({ exitCode: 1, timedOut: false, missing: false, output });
const missingTool = (): StepOutcome => ({ exitCode: -1, timedOut: false, missing: true, output: "spawn npm ENOENT" });

/** A clone that writes a package.json instead of running git. */
const fakeClone = (pkg: Record<string, unknown> | null): StepRunner =>
  async ({ args }) => {
    const dir = args.at(-1) ?? "";
    mkdirSync(dir, { recursive: true });
    if (pkg !== null) writeFileSync(`${dir}/package.json`, JSON.stringify(pkg));
    return ok("cloned\n");
  };

/** A runner that plays back one outcome per step name. */
const fakeRunner = (script: Record<string, StepOutcome>): StepRunner =>
  async ({ args }) => {
    const step = args[0] === "run" ? args[1] : "install";
    const outcome = script[step];
    if (outcome === undefined) throw new Error(`unexpected step ${step}`);
    return outcome;
  };

const runCheck = async (options: {
  pkg?: Record<string, unknown> | null;
  script: Record<string, StepOutcome>;
  clone?: StepRunner;
}) =>
  checkRepository("owner/name", {
    clone: options.clone ?? fakeClone(options.pkg === undefined ? {} : options.pkg),
    run: fakeRunner(options.script)
  });

test("parseRepoArg takes owner/name, a full GitHub URL, and their .git and slash variants", () => {
  const accepted: [string, string][] = [
    ["owner/name", "owner/name"],
    ["https://github.com/owner/name", "owner/name"],
    ["https://github.com/owner/name.git", "owner/name"],
    ["https://github.com/owner/name/", "owner/name"]
  ];
  for (const [arg, repo] of accepted) assert.equal(parseRepoArg(arg), repo, arg);
  for (const arg of ["", "name", "a/b/c", "https://gitlab.com/owner/name", "owner/", "/name", "ow ner/name", "../x"]) {
    assert.equal(parseRepoArg(arg), null, arg);
  }
});

test("a repository whose steps all pass is works, exit 0, one line per step", async () => {
  const { verdict, lines } = await runCheck({
    pkg: { scripts: { build: "tsc", test: "node --test" } },
    script: { install: ok(), build: ok(), test: ok() }
  });

  assert.deepEqual(verdict, { kind: "works" });
  assert.deepEqual(lines, ["install passed (0 s)", "build passed (0 s)", "test passed (0 s)"]);
  assert.equal(exitCodeOf(verdict), 0);
  assert.equal(verdictLine("owner/name", verdict), "owner/name: works");
});

test("a clone with no package.json has nothing to run, exit 0", async () => {
  const { verdict, lines } = await runCheck({ pkg: null, script: {} });

  assert.deepEqual(verdict, { kind: "nothing-to-run" });
  assert.deepEqual(lines, []);
  assert.equal(exitCodeOf(verdict), 0);
  assert.equal(verdictLine("owner/name", verdict), "owner/name: has nothing to run");
});

test("a repository with only an install step that passes has nothing to run", async () => {
  const { verdict } = await runCheck({ pkg: {}, script: { install: ok() } });
  assert.deepEqual(verdict, { kind: "nothing-to-run" });
});

test("a lockfile mismatch in the head of the output gets the rule sentence, exit 1", async () => {
  const output = [
    "npm error code EUSAGE",
    "npm error `npm ci` can only install packages when your package.json and package-lock.json or npm-shrinkwrap.json are in sync.",
    "npm error Missing: left-pad@1.3.0 from lock file",
    ...[...Array(80).keys()].map((n) => `usage line ${n + 1}`)
  ].join("\n");
  const { verdict, lines } = await runCheck({ script: { install: failed(`${output}\n`) } });

  assert.deepEqual(verdict, {
    kind: "broken",
    step: "install",
    sentence: "package-lock.json is out of sync with package.json (npm error Missing: left-pad@1.3.0 from lock file), so `npm ci` refuses to install."
  });
  assert.equal(exitCodeOf(verdict), 1);
  assert.equal(
    verdictLine("owner/name", verdict),
    "owner/name: stopped working at install: package-lock.json is out of sync with package.json (npm error Missing: left-pad@1.3.0 from lock file), so `npm ci` refuses to install."
  );
  assert.deepEqual(lines, ["install failed (0 s)"], "the failing step gets its line too");
});

test("a failure no rule names gets the last line of the output, exit 1", async () => {
  const { verdict } = await runCheck({
    pkg: { scripts: { test: "node --test" } },
    script: { install: ok(), test: failed("Asserter: boom\nAssertionError: expected 3 to equal 4\n") }
  });

  assert.deepEqual(verdict, {
    kind: "broken",
    step: "test",
    sentence: "AssertionError: expected 3 to equal 4"
  });
  assert.equal(exitCodeOf(verdict), 1);
});

test("a clone that fails could not be checked, exit 2, and nothing runs", async () => {
  const clone: StepRunner = async (): Promise<StepOutcome> =>
    ({ exitCode: 128, timedOut: false, missing: false, output: "Cloning into 'x'...\nfatal: repository not found\n" });
  const run: StepRunner = async (): Promise<StepOutcome> => { throw new Error("no step may run"); };
  const { verdict, lines } = await checkRepository("owner/name", { clone, run });

  assert.deepEqual(verdict, { kind: "unchecked", reason: "fatal: repository not found" });
  assert.deepEqual(lines, []);
  assert.equal(exitCodeOf(verdict), 2);
  assert.equal(verdictLine("owner/name", verdict), "owner/name: could not be checked: fatal: repository not found");
});

test("a missing package manager or a full disk could not be checked, exit 2", async () => {
  const cases: [StepOutcome, string][] = [
    [missingTool(), "the npm command is not installed"],
    [failed("npm error code ENOSPC\nnpm error no space left on device\n"), "this machine's disk was full"]
  ];
  for (const [outcome, reason] of cases) {
    const { verdict } = await runCheck({ script: { install: outcome } });
    assert.deepEqual(verdict, { kind: "unchecked", reason }, reason);
    assert.equal(exitCodeOf(verdict), 2, reason);
  }
});

test("exitCodeOf covers every verdict kind", () => {
  const cases: [CheckVerdict, number][] = [
    [{ kind: "works" }, 0],
    [{ kind: "nothing-to-run" }, 0],
    [{ kind: "broken", step: "install", sentence: "x" }, 1],
    [{ kind: "unchecked", reason: "x" }, 2]
  ];
  for (const [verdict, code] of cases) assert.equal(exitCodeOf(verdict), code);
});
