import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { detectManager, findProjects, planSteps } from "../src/detect.ts";

/** A yarn.lock whose content we choose, written into `dir`. */
const withYarnLock = (dir: string, firstLine: string): string => {
  writeFileSync(join(dir, "yarn.lock"), firstLine);
  return dir;
};

const INSTALL_MS = 480_000;
const BUILD_MS = 300_000;
const TEST_MS = 300_000;

/** A folder with a package.json, plus optional extra files such as lock files. */
const makeProject = (dir: string, pkg: Record<string, unknown>, files: string[] = []): string => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
  for (const file of files) writeFileSync(join(dir, file), "");
  return dir;
};

/** A fresh empty folder under the system temp folder. */
const freshDir = (): string => mkdtempSync(join(tmpdir(), "doorknock-detect-"));

test("findProjects returns the folder itself when it holds the package.json", () => {
  const root = makeProject(freshDir(), {});
  try {
    assert.deepEqual(findProjects(root), [root]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("findProjects prefers frontend, web, app and client, then alphabetical", () => {
  const root = freshDir();
  try {
    for (const name of ["api", "client", "docs", "frontend", "web"]) {
      makeProject(join(root, name), {});
    }
    mkdirSync(join(root, "empty"));
    assert.deepEqual(findProjects(root), [
      join(root, "frontend"),
      join(root, "web"),
      join(root, "client")
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("findProjects falls back to alphabetical order and caps at three", () => {
  const root = freshDir();
  try {
    for (const name of ["alpha", "beta", "delta", "gamma"]) {
      makeProject(join(root, name), {});
    }
    assert.deepEqual(findProjects(root), [
      join(root, "alpha"),
      join(root, "beta"),
      join(root, "delta")
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("findProjects returns nothing when no folder has a package.json", () => {
  const root = freshDir();
  try {
    mkdirSync(join(root, "docs"));
    assert.deepEqual(findProjects(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("detectManager reads the packageManager field first", () => {
  const root = makeProject(freshDir(), { packageManager: "pnpm@9.1.0" }, ["yarn.lock"]);
  try {
    assert.equal(detectManager(root), "pnpm");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("detectManager follows the lock file when there is no field", () => {
  const cases: [string, string][] = [
    ["pnpm-lock.yaml", "pnpm"],
    ["yarn.lock", "yarn"],
    ["bun.lockb", "bun"],
    ["bun.lock", "bun"],
    ["package-lock.json", "npm"]
  ];
  for (const [lockFile, manager] of cases) {
    const root = makeProject(freshDir(), {}, [lockFile]);
    try {
      assert.equal(detectManager(root), manager, lockFile);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("detectManager picks pnpm for workspace: dependencies", () => {
  const root = makeProject(freshDir(), { devDependencies: { tools: "workspace:^" } });
  try {
    assert.equal(detectManager(root), "pnpm");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("detectManager lets a lock file beat workspace: dependencies", () => {
  const root = makeProject(freshDir(), { dependencies: { left: "workspace:*" } }, ["yarn.lock"]);
  try {
    assert.equal(detectManager(root), "yarn");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("detectManager falls back to npm", () => {
  const root = makeProject(freshDir(), { dependencies: { left: "^2.0.0" } });
  try {
    assert.equal(detectManager(root), "npm");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("planSteps installs, then builds and tests only when the scripts exist", () => {
  const root = makeProject(freshDir(), { scripts: { build: "tsc", test: "node --test" } }, ["package-lock.json"]);
  try {
    assert.deepEqual(planSteps(root), [
      { name: "install", command: "npm", args: ["ci", "--no-audit", "--no-fund"], timeoutMs: INSTALL_MS },
      { name: "build", command: "npm", args: ["run", "build"], timeoutMs: BUILD_MS },
      { name: "test", command: "npm", args: ["run", "test"], timeoutMs: TEST_MS }
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("planSteps stops at install when there are no scripts", () => {
  const root = makeProject(freshDir(), {});
  try {
    assert.deepEqual(planSteps(root), [
      { name: "install", command: "npm", args: ["install", "--no-audit", "--no-fund"], timeoutMs: INSTALL_MS }
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("planSteps adds only the steps whose scripts exist", () => {
  const root = makeProject(freshDir(), { scripts: { test: "node --test" } });
  try {
    assert.deepEqual(planSteps(root).map((step) => step.name), ["install", "test"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("planSteps runs npm ci with a lock file and npm install without one", () => {
  const locked = makeProject(freshDir(), {}, ["package-lock.json"]);
  const unlocked = makeProject(freshDir(), {});
  try {
    assert.deepEqual(planSteps(locked)[0].args, ["ci", "--no-audit", "--no-fund"]);
    assert.deepEqual(planSteps(unlocked)[0].args, ["install", "--no-audit", "--no-fund"]);
  } finally {
    rmSync(locked, { recursive: true, force: true });
    rmSync(unlocked, { recursive: true, force: true });
  }
});

test("planSteps runs every step of a version 1 yarn.lock through classic Yarn on npx", () => {
  const root = withYarnLock(
    makeProject(freshDir(), { scripts: { build: "tsc", test: "node --test" } }),
    "# yarn lockfile v1\n"
  );
  try {
    assert.deepEqual(planSteps(root), [
      { name: "install", command: "npx", args: ["--yes", "yarn@1.22.22", "install", "--frozen-lockfile"], timeoutMs: INSTALL_MS },
      { name: "build", command: "npx", args: ["--yes", "yarn@1.22.22", "run", "build"], timeoutMs: BUILD_MS },
      { name: "test", command: "npx", args: ["--yes", "yarn@1.22.22", "run", "test"], timeoutMs: TEST_MS }
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("planSteps keeps today's yarn commands for a newer lock file", () => {
  const root = withYarnLock(
    makeProject(freshDir(), { scripts: { test: "node --test" } }),
    "# This file is generated - see https://yarnpkg.com\n"
  );
  try {
    assert.deepEqual(planSteps(root), [
      { name: "install", command: "yarn", args: ["install", "--frozen-lockfile"], timeoutMs: INSTALL_MS },
      { name: "test", command: "yarn", args: ["run", "test"], timeoutMs: TEST_MS }
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("planSteps keeps today's yarn commands for a version 1 lock with a packageManager field", () => {
  const root = withYarnLock(
    makeProject(freshDir(), { packageManager: "yarn@4.0.0" }),
    "# yarn lockfile v1\n"
  );
  try {
    assert.deepEqual(planSteps(root)[0],
      { name: "install", command: "yarn", args: ["install", "--frozen-lockfile"], timeoutMs: INSTALL_MS });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("planSteps plans each manager's install", () => {
  const frozen = makeProject(freshDir(), { packageManager: "pnpm@9.0.0" }, ["pnpm-lock.yaml"]);
  const loose = makeProject(freshDir(), { packageManager: "pnpm@9.0.0" });
  const yarn = makeProject(freshDir(), { packageManager: "yarn@1.22.0" });
  const bun = makeProject(freshDir(), { packageManager: "bun@1.1.0" });
  try {
    assert.deepEqual(planSteps(frozen)[0],
      { name: "install", command: "pnpm", args: ["install", "--frozen-lockfile"], timeoutMs: INSTALL_MS });
    assert.deepEqual(planSteps(loose)[0],
      { name: "install", command: "pnpm", args: ["install"], timeoutMs: INSTALL_MS });
    assert.deepEqual(planSteps(yarn)[0],
      { name: "install", command: "yarn", args: ["install", "--frozen-lockfile"], timeoutMs: INSTALL_MS });
    assert.deepEqual(planSteps(bun)[0],
      { name: "install", command: "bun", args: ["install"], timeoutMs: INSTALL_MS });
  } finally {
    for (const dir of [frozen, loose, yarn, bun]) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
