import assert from "node:assert/strict";
import { test } from "node:test";
import type { CommandRequest, CommandRunner } from "../src/github.ts";
import type { DoorknockConfig } from "../src/config.ts";
import { listTargets } from "../src/targets.ts";

const CONFIG: DoorknockConfig = {
  owner: "big14way",
  model: "accounts/fireworks/models/glm-5p3",
  skip: ["boring"],
  pullRequestsOnlyIfPushedBefore: "2026-09-01",
  alsoAllowPullRequests: ["simpatico"],
  neverPullRequest: ["risky"],
  maxRepairAttempts: 2
};

type Listed = {
  name: string;
  pushedAt: string;
  isFork: boolean;
  isArchived: boolean;
  visibility: string;
};

const listed = (fields: Partial<Listed>): Listed => ({
  name: "plain",
  pushedAt: "2025-06-01T00:00:00Z",
  isFork: false,
  isArchived: false,
  visibility: "PUBLIC",
  ...fields
});

const fakeRunner = (repos: Listed[]): { run: CommandRunner; seen: CommandRequest[] } => {
  const seen: CommandRequest[] = [];
  const run: CommandRunner = async (request) => {
    seen.push(request);
    return JSON.stringify(repos);
  };
  return { run, seen };
};

test("listTargets asks gh for the owner's repositories with the fields it needs", async () => {
  const { run, seen } = fakeRunner([]);
  assert.deepEqual(await listTargets(CONFIG, run), []);
  assert.deepEqual(seen, [
    {
      command: "gh",
      args: [
        "repo", "list", "big14way",
        "--limit", "300",
        "--json", "name,pushedAt,isFork,isArchived,visibility,primaryLanguage"
      ],
      cwd: "."
    }
  ]);
});

test("only public, non-fork, non-archived, unskipped repositories that are not doorknock itself are kept", async () => {
  const repos = [
    listed({ name: "visible", pushedAt: "2025-01-01T00:00:00Z" }),
    listed({ name: "private", visibility: "PRIVATE" }),
    listed({ name: "internal", visibility: "INTERNAL" }),
    listed({ name: "forked", isFork: true }),
    listed({ name: "archived", isArchived: true }),
    listed({ name: "boring" }),
    listed({ name: "doorknock" })
  ];
  const { run } = fakeRunner(repos);
  const targets = await listTargets(CONFIG, run);
  assert.deepEqual(targets.map((target) => target.repo), ["big14way/visible"]);
});

test("targets are ordered oldest push first", async () => {
  const repos = [
    listed({ name: "newest", pushedAt: "2026-08-01T00:00:00Z" }),
    listed({ name: "oldest", pushedAt: "2020-01-01T00:00:00Z" }),
    listed({ name: "middle", pushedAt: "2023-05-05T00:00:00Z" })
  ];
  const { run } = fakeRunner(repos);
  const targets = await listTargets(CONFIG, run);
  assert.deepEqual(targets.map((target) => target.repo), ["big14way/oldest", "big14way/middle", "big14way/newest"]);
  assert.deepEqual(targets.map((target) => target.pushedAt), [
    "2020-01-01T00:00:00Z",
    "2023-05-05T00:00:00Z",
    "2026-08-01T00:00:00Z"
  ]);
});

test("pull requests are allowed before the cutoff or by name, and on the cutoff day they are not", async () => {
  const repos = [
    listed({ name: "before-cutoff", pushedAt: "2026-08-31T23:59:59Z" }),
    listed({ name: "on-cutoff", pushedAt: "2026-09-01T00:00:00Z" }),
    listed({ name: "after-cutoff", pushedAt: "2026-09-02T00:00:00Z" }),
    listed({ name: "simpatico", pushedAt: "2027-01-01T00:00:00Z" })
  ];
  const { run } = fakeRunner(repos);
  const byName = new Map(
    (await listTargets(CONFIG, run)).map((target) => [target.repo.split("/")[1], target.pullRequestAllowed])
  );
  assert.equal(byName.get("before-cutoff"), true);
  assert.equal(byName.get("on-cutoff"), false, "a push on the cutoff day is not before it");
  assert.equal(byName.get("after-cutoff"), false);
  assert.equal(byName.get("simpatico"), true, "alsoAllowPullRequests overrides the cutoff");
});

test("neverPullRequest wins over both the cutoff and alsoAllowPullRequests", async () => {
  const repos = [
    listed({ name: "risky", pushedAt: "2020-01-01T00:00:00Z" }),
    listed({ name: "plain", pushedAt: "2027-01-01T00:00:00Z" })
  ];
  const config = { ...CONFIG, alsoAllowPullRequests: ["risky", "plain"] };
  const { run } = fakeRunner(repos);
  const byName = new Map(
    (await listTargets(config, run)).map((target) => [target.repo.split("/")[1], target.pullRequestAllowed])
  );
  assert.equal(byName.get("risky"), false, "neverPullRequest bars the repository");
  assert.equal(byName.get("plain"), true, "an allow-listed name stays allowed");
});
