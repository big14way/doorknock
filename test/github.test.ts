import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  changedFiles,
  cloneAnonymously,
  cloneFresh,
  commitAndPush,
  openPullRequest,
  pullRequestState,
  startBranch,
  type CommandRequest,
  type CommandRunner
} from "../src/github.ts";

const PR_URL = "https://github.com/owner/name/pull/13";

/** A runner that records every request and plays back scripted stdout. */
const fakeRunner = (responses: string[]): { run: CommandRunner; seen: CommandRequest[] } => {
  const seen: CommandRequest[] = [];
  let next = 0;
  const run: CommandRunner = async (request) => {
    seen.push(request);
    const output = responses[next];
    next += 1;
    if (output === undefined) {
      throw new Error(`unexpected command ${request.command} ${request.args.join(" ")}`);
    }
    return output;
  };
  return { run, seen };
};

test("cloneFresh removes an existing folder inside the work folder, then clones shallow", async () => {
  const work = mkdtempSync(join(tmpdir(), "night-shift-work-"));
  process.env.NIGHTSHIFT_WORK = work;
  try {
    const dir = join(work, "name");
    mkdirSync(dir);
    writeFileSync(join(dir, "stale.txt"), "old checkout");

    const { run, seen } = fakeRunner(["cloned"]);
    await cloneFresh({ repo: "owner/name", dir }, run);

    assert.equal(existsSync(join(dir, "stale.txt")), false, "the stale checkout was removed");
    assert.deepEqual(seen, [
      { command: "gh", args: ["repo", "clone", "owner/name", dir, "--", "--depth", "1"], cwd: "." }
    ]);
  } finally {
    delete process.env.NIGHTSHIFT_WORK;
    rmSync(work, { recursive: true, force: true });
  }
});

test("cloneAnonymously removes a stale folder inside the work folder, then clones with plain git over https", async () => {
  const work = mkdtempSync(join(tmpdir(), "night-shift-work-"));
  process.env.NIGHTSHIFT_WORK = work;
  try {
    const dir = join(work, "name");
    mkdirSync(dir);
    writeFileSync(join(dir, "stale.txt"), "old checkout");

    const { run, seen } = fakeRunner(["cloned"]);
    await cloneAnonymously({ repo: "owner/name", dir }, run);

    assert.equal(existsSync(join(dir, "stale.txt")), false, "the stale checkout was removed");
    assert.deepEqual(seen, [
      { command: "git", args: ["clone", "--depth", "1", "https://github.com/owner/name.git", dir], cwd: "." }
    ]);
  } finally {
    delete process.env.NIGHTSHIFT_WORK;
    rmSync(work, { recursive: true, force: true });
  }
});

test("cloneAnonymously refuses a path outside the work folder, like cloneFresh", async () => {
  const work = mkdtempSync(join(tmpdir(), "night-shift-work-"));
  const outside = mkdtempSync(join(tmpdir(), "night-shift-outside-"));
  process.env.NIGHTSHIFT_WORK = work;
  try {
    writeFileSync(join(outside, "keep.txt"), "not ours");

    const { run, seen } = fakeRunner([]);
    await assert.rejects(
      cloneAnonymously({ repo: "owner/name", dir: outside }, run),
      /outside the work folder/
    );

    assert.deepEqual(seen, [], "no command ran");
    assert.equal(existsSync(join(outside, "keep.txt")), true, "nothing outside was removed");
  } finally {
    delete process.env.NIGHTSHIFT_WORK;
    rmSync(work, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("cloneFresh refuses a path outside the work folder and removes nothing", async () => {
  const work = mkdtempSync(join(tmpdir(), "night-shift-work-"));
  const outside = mkdtempSync(join(tmpdir(), "night-shift-outside-"));
  process.env.NIGHTSHIFT_WORK = work;
  try {
    writeFileSync(join(outside, "keep.txt"), "not ours");

    const { run, seen } = fakeRunner([]);
    await assert.rejects(
      cloneFresh({ repo: "owner/name", dir: outside }, run),
      /outside the work folder/
    );

    assert.deepEqual(seen, [], "no command ran");
    assert.equal(existsSync(join(outside, "keep.txt")), true, "nothing outside was removed");
  } finally {
    delete process.env.NIGHTSHIFT_WORK;
    rmSync(work, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("cloneFresh accepts the default .work folder without NIGHTSHIFT_WORK", async () => {
  const { run, seen } = fakeRunner(["cloned"]);
  await cloneFresh({ repo: "owner/name", dir: ".work/name" }, run);
  assert.deepEqual(seen, [
    { command: "gh", args: ["repo", "clone", "owner/name", ".work/name", "--", "--depth", "1"], cwd: "." }
  ]);
});

test("startBranch creates and switches to the branch", async () => {
  const { run, seen } = fakeRunner([""]);
  await startBranch({ dir: ".work/name", branch: "fix/sonar-s123" }, run);
  assert.deepEqual(seen, [{ command: "git", args: ["checkout", "-B", "fix/sonar-s123"], cwd: ".work/name" }]);
});

test("changedFiles lists the changed files, new names for renames", async () => {
  const { run, seen } = fakeRunner(["M  src/a.ts\0R  src/new.ts\0src/old.ts\0?? dev.log\0"]);
  assert.deepEqual(await changedFiles({ dir: ".work/name" }, run), ["src/a.ts", "src/new.ts", "dev.log"]);
  assert.deepEqual(seen, [
    { command: "git", args: ["status", "--porcelain", "-z"], cwd: ".work/name" }
  ], "the NUL-separated format keeps every record's leading status space");

  const empty = fakeRunner([""]);
  assert.deepEqual(await changedFiles({ dir: ".work/name" }, empty.run), []);
});

test("changedFiles keeps the first file's whole path when it is modified but not staged", async () => {
  const { run } = fakeRunner(["M src/lib/pinta.ts\0?? dev.log\0"]);
  assert.deepEqual(await changedFiles({ dir: ".work/name" }, run), ["src/lib/pinta.ts", "dev.log"]);
});

test("commitAndPush adds, commits, pushes and returns the commit id", async () => {
  const { run, seen } = fakeRunner(["", "[fix/sonar-s123 abc123]", "", "abc123"]);
  const commit = await commitAndPush(
    { dir: ".work/name", branch: "fix/sonar-s123", message: "fix the failing test" },
    run
  );

  assert.equal(commit, "abc123");
  assert.deepEqual(seen, [
    { command: "git", args: ["add", "--all"], cwd: ".work/name" },
    { command: "git", args: ["commit", "-m", "fix the failing test"], cwd: ".work/name" },
    { command: "git", args: ["push", "-u", "origin", "fix/sonar-s123"], cwd: ".work/name" },
    { command: "git", args: ["rev-parse", "HEAD"], cwd: ".work/name" }
  ]);
});

test("commitAndPush refuses to push to the default branch", async () => {
  for (const branch of ["main", "master"]) {
    const { run, seen } = fakeRunner([]);
    await assert.rejects(
      commitAndPush({ dir: ".work/name", branch, message: "fix" }, run),
      /refusing to push to the default branch/
    );
    assert.deepEqual(seen, [], "no command ran");
  }
});

test("openPullRequest creates a pull request and reads its number from the url", async () => {
  const { run, seen } = fakeRunner(["[]", PR_URL]);
  const pr = await openPullRequest(
    { dir: ".work/name", repo: "owner/name", branch: "fix/sonar-s123", title: "Fix S123", body: "Fixes it." },
    run
  );

  assert.deepEqual(pr, { number: 13, url: PR_URL });
  assert.deepEqual(seen, [
    {
      command: "gh",
      args: [
        "pr", "list",
        "--repo", "owner/name",
        "--head", "fix/sonar-s123",
        "--state", "open",
        "--json", "number,url",
        "--limit", "1"
      ],
      cwd: ".work/name"
    },
    {
      command: "gh",
      args: [
        "pr", "create",
        "--repo", "owner/name",
        "--head", "fix/sonar-s123",
        "--title", "Fix S123",
        "--body", "Fixes it."
      ],
      cwd: ".work/name"
    }
  ]);
});

test("openPullRequest returns an existing pull request instead of creating a second", async () => {
  const existing = JSON.stringify([{ number: 12, url: "https://github.com/owner/name/pull/12" }]);
  const { run, seen } = fakeRunner([existing]);
  const pr = await openPullRequest(
    { dir: ".work/name", repo: "owner/name", branch: "fix/sonar-s123", title: "Fix S123", body: "Fixes it." },
    run
  );

  assert.deepEqual(pr, { number: 12, url: "https://github.com/owner/name/pull/12" });
  assert.equal(seen.length, 1, "only the list command ran, no create");
  assert.equal(seen[0].args[1], "list");
});

test("pullRequestState maps the state and merged flag", async () => {
  const { run, seen } = fakeRunner(['{"state":"MERGED","merged":true}']);
  const state = await pullRequestState({ repo: "owner/name", number: 12 }, run);

  assert.deepEqual(state, { state: "MERGED", merged: true });
  assert.deepEqual(seen, [
    { command: "gh", args: ["pr", "view", "12", "--repo", "owner/name", "--json", "state,merged"], cwd: "." }
  ]);
});
