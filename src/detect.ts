import { closeSync, existsSync, openSync, readSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The package manager that installs a project and runs its scripts. */
export type PackageManager = "pnpm" | "yarn" | "bun" | "npm";

/** One command to run while checking a project. */
export type PlannedStep = { name: string; command: string; args: string[]; timeoutMs: number };

/** package.json as far as detection needs it. */
type PackageJson = {
  packageManager?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
};

const SUBFOLDER_PREFS = ["frontend", "web", "app", "client"];
const LOCK_FILES: [string, PackageManager][] = [
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lockb", "bun"],
  ["bun.lock", "bun"],
  ["package-lock.json", "npm"]
];
const DEP_KEYS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;
const MANAGERS: readonly string[] = ["pnpm", "yarn", "bun", "npm"];
const INSTALL_MS = 8 * 60_000;
const BUILD_MS = 5 * 60_000;
const TEST_MS = 5 * 60_000;
const YARN_V1_LOCK = "# yarn lockfile v1";
/** How much of a lock file to read when looking for its header; lock files are large. */
const LOCK_HEAD_BYTES = 512;
const CLASSIC_YARN = ["--yes", "yarn@1.22.22"];

/**
 * The folders to check in `dir`: the folder itself when it holds the
 * package.json, else up to three first-level subfolders that do, preferring
 * frontend, web, app and client, then alphabetical.
 */
export function findProjects(dir: string): string[] {
  if (existsSync(join(dir, "package.json"))) return [dir];
  if (!existsSync(dir)) return [];
  const names = subfolderNames(dir);
  return names.sort(byPreference).slice(0, 3).map((name) => join(dir, name));
}

const subfolderNames = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(dir, entry.name, "package.json")))
    .map((entry) => entry.name);

/** Preferred names first, then alphabetical. */
const byPreference = (a: string, b: string): number =>
  rankOf(a) - rankOf(b) || a.localeCompare(b);

const rankOf = (name: string): number => {
  const index = SUBFOLDER_PREFS.indexOf(name);
  return index === -1 ? SUBFOLDER_PREFS.length : index;
};

/**
 * The package manager for a project: the packageManager field first, then the
 * lock file present, then "pnpm" for workspace: dependencies, else "npm".
 */
export function detectManager(projectDir: string): PackageManager {
  const pkg = readPackageJson(projectDir);
  return managerFromField(pkg) ?? managerFromLock(projectDir) ?? managerFromDeps(pkg) ?? "npm";
}

const readPackageJson = (projectDir: string): PackageJson | null => {
  try {
    return JSON.parse(readFileSync(join(projectDir, "package.json"), "utf8")) as PackageJson;
  } catch {
    return null;
  }
};

const managerFromField = (pkg: PackageJson | null): PackageManager | null => {
  const field = pkg?.packageManager?.split("@")[0];
  return field !== undefined && isManager(field) ? field : null;
};

const isManager = (value: string): value is PackageManager => MANAGERS.includes(value);

const managerFromLock = (projectDir: string): PackageManager | null =>
  LOCK_FILES.find(([file]) => existsSync(join(projectDir, file)))?.[1] ?? null;

const managerFromDeps = (pkg: PackageJson | null): PackageManager | null => {
  for (const key of DEP_KEYS) {
    const versions = Object.values(pkg?.[key] ?? {});
    if (versions.some((version) => version.startsWith("workspace:"))) return "pnpm";
  }
  return null;
};

/**
 * The commands to check one project: install first, then build and test only
 * when package.json scripts them. Install gets 8 minutes, build and test 5.
 */
export function planSteps(projectDir: string): PlannedStep[] {
  const manager = detectManager(projectDir);
  const classicYarn = manager === "yarn" && usesClassicYarn(projectDir);
  const steps: PlannedStep[] = [installStep(manager, projectDir, classicYarn)];
  const scripts = readPackageJson(projectDir)?.scripts ?? {};
  if (scripts.build !== undefined) steps.push(scriptStep(manager, "build", BUILD_MS, classicYarn));
  if (scripts.test !== undefined) steps.push(scriptStep(manager, "test", TEST_MS, classicYarn));
  return steps;
}

const installStep = (manager: PackageManager, projectDir: string, classicYarn: boolean): PlannedStep =>
  classicYarn
    ? npxYarnStep("install", ["install", "--frozen-lockfile"], INSTALL_MS)
    : { name: "install", command: manager, args: installArgs(manager, projectDir), timeoutMs: INSTALL_MS };

const scriptStep = (manager: PackageManager, name: string, timeoutMs: number, classicYarn: boolean): PlannedStep =>
  classicYarn
    ? npxYarnStep(name, ["run", name], timeoutMs)
    : { name, command: manager, args: ["run", name], timeoutMs };

/** One classic-Yarn step: `npx --yes yarn@1.22.22 <args>`. */
const npxYarnStep = (name: string, args: string[], timeoutMs: number): PlannedStep => ({
  name,
  command: "npx",
  args: [...CLASSIC_YARN, ...args],
  timeoutMs
});

/**
 * True for a project whose yarn.lock is version 1 and whose package.json does
 * not pin a package manager. This machine's `yarn` is Yarn 4, which refuses a
 * version 1 lock file (YN0028), so every step for such a project runs classic
 * Yarn through npx instead.
 */
const usesClassicYarn = (projectDir: string): boolean =>
  readPackageJson(projectDir)?.packageManager === undefined
  && existsSync(join(projectDir, "yarn.lock"))
  && lockHasV1Header(projectDir);

/** True when the version 1 comment is among the lock file's first five lines. */
const lockHasV1Header = (projectDir: string): boolean =>
  fileHead(join(projectDir, "yarn.lock"), LOCK_HEAD_BYTES)
    .split(/\r?\n/)
    .slice(0, 5)
    .includes(YARN_V1_LOCK);

/** The first `bytes` of a file, so a large lock file is never read whole. */
const fileHead = (file: string, bytes: number): string => {
  const fd = openSync(file, "r");
  try {
    const buffer = Buffer.alloc(bytes);
    return buffer.toString("utf8", 0, readSync(fd, buffer, 0, bytes, 0));
  } finally {
    closeSync(fd);
  }
};

const installArgs = (manager: PackageManager, projectDir: string): string[] => {
  switch (manager) {
    case "pnpm":
      return existsSync(join(projectDir, "pnpm-lock.yaml"))
        ? ["install", "--frozen-lockfile"]
        : ["install"];
    case "yarn":
      return ["install", "--frozen-lockfile"];
    case "bun":
      return ["install"];
    default:
      return existsSync(join(projectDir, "package-lock.json"))
        ? ["ci", "--no-audit", "--no-fund"]
        : ["install", "--no-audit", "--no-fund"];
  }
};
