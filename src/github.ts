import { spawn } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

/** One `git` or `gh` command, and the folder it runs in. */
export type CommandRequest = {
  command: "git" | "gh";
  args: string[];
  cwd: string;
};

/** Runs one command and resolves its trimmed stdout; throws on a non-zero exit. */
export type CommandRunner = (request: CommandRequest) => Promise<string>;

/** A pull request's number and web url. */
export type PullRequestRef = { number: number; url: string };

/** A pull request's state on GitHub, such as OPEN, CLOSED or MERGED. */
export type PullRequestState = { state: string; merged: boolean };

const DEFAULT_WORK = ".work";
const DEFAULT_BRANCHES = ["main", "master"];
const GITHUB_PREFIX = "https://github.com/";
const PR_NUMBER = /\/pull\/(\d+)/;

/** The real runner: spawn the command and collect its output. */
export const runCommand: CommandRunner = ({ command, args, cwd }) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd });
    let output = "";
    const collect = (chunk: Buffer): void => {
      output += chunk.toString();
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    child.once("error", (error) => reject(error));
    child.once("exit", (code) => {
      if (code === 0) resolve(output.trim());
      else reject(new Error(`${command} ${args.join(" ")} failed with exit code ${code}`));
    });
  });

/**
 * Shallow clone `owner/name` into `dir`. A folder already at `dir` is removed
 * first, and only inside the work folder from NIGHTSHIFT_WORK (default
 * ".work"); any path outside it is refused.
 */
export async function cloneFresh(
  request: { repo: string; dir: string },
  run: CommandRunner = runCommand
): Promise<void> {
  await cloneInto(request, { command: "gh", args: ["repo", "clone", request.repo, request.dir, "--", "--depth", "1"] }, run);
}

/**
 * Shallow clone `owner/name` into `dir` with plain git over https — the same
 * clone `npm run check` makes, so no login and no token — under the same guard
 * as cloneFresh: the destination is cleared first and must sit inside the work
 * folder.
 */
export async function cloneAnonymously(
  request: { repo: string; dir: string },
  run: CommandRunner = runCommand
): Promise<void> {
  await cloneInto(request, { command: "git", args: anonymousCloneArgs(request) }, run);
}

/** The `git clone` arguments that need no account: shallow, straight from GitHub over https. */
const anonymousCloneArgs = (request: { repo: string; dir: string }): string[] => [
  "clone", "--depth", "1", `${GITHUB_PREFIX}${request.repo}.git`, request.dir
];

/** Guard the destination, clear it, then run the clone command. */
const cloneInto = async (
  request: { repo: string; dir: string },
  clone: { command: "git" | "gh"; args: string[] },
  run: CommandRunner
): Promise<void> => {
  if (!insideWork(request.dir)) {
    throw new Error(`refusing to clone into ${request.dir}: outside the work folder ${workFolder()}`);
  }
  if (existsSync(request.dir)) rmSync(request.dir, { recursive: true, force: true });
  await run({ ...clone, cwd: "." });
};

/**
 * Create `branch` at the default branch's tip and switch to it. A fresh clone
 * leaves HEAD on the default branch, and -B resets an existing branch, so a
 * restarted step is safe to repeat.
 */
export async function startBranch(
  request: { dir: string; branch: string },
  run: CommandRunner = runCommand
): Promise<void> {
  await run({ command: "git", args: ["checkout", "-B", request.branch], cwd: request.dir });
}

/** The files changed in the working tree of `dir`, new names for renames. */
export async function changedFiles(
  request: { dir: string },
  run: CommandRunner = runCommand
): Promise<string[]> {
  const status = await run({ command: "git", args: ["status", "--porcelain", "-z"], cwd: request.dir });
  return filesOf(status);
}

/** The changed files: each record's path, with a rename's old path skipped. */
const filesOf = (status: string): string[] => {
  const files: string[] = [];
  let oldPathNext = false;
  for (const record of recordsOf(status)) {
    if (oldPathNext) {
      oldPathNext = false;
      continue;
    }
    files.push(pathOf(record));
    oldPathNext = isRenamed(record);
  }
  return files;
};

/** The NUL-separated records of `git status --porcelain -z`, empty ones dropped. */
const recordsOf = (status: string): string[] => status.split("\0").filter((record) => record !== "");

/** True for a record whose status letters show a rename: the record after it is the old path. */
const isRenamed = (record: string): boolean =>
  record.charAt(0) === "R" || record.charAt(1) === "R";

/**
 * The path in one porcelain record. A record reads "XY PATH", but the command
 * runner trims the output, so a first record whose index status is a space can
 * lose that space and arrive as "Y PATH": the path starts after the space that
 * follows the status letters, whichever of the two wrote them.
 */
const pathOf = (record: string): string =>
  record.charAt(2) === " " ? record.slice(3) : record.slice(2);

/**
 * Commit every change in `dir` and push `branch`; returns the commit id. The
 * default branch is never pushed.
 */
export async function commitAndPush(
  request: { dir: string; branch: string; message: string },
  run: CommandRunner = runCommand
): Promise<string> {
  if (DEFAULT_BRANCHES.includes(request.branch)) {
    throw new Error(`refusing to push to the default branch ${request.branch}`);
  }
  await run({ command: "git", args: ["add", "--all"], cwd: request.dir });
  await run({ command: "git", args: ["commit", "-m", request.message], cwd: request.dir });
  await run({ command: "git", args: ["push", "-u", "origin", request.branch], cwd: request.dir });
  return run({ command: "git", args: ["rev-parse", "HEAD"], cwd: request.dir });
}

/**
 * Open a pull request for `branch` — a draft when `draft` is true — or return
 * the one already open for it, so a restarted step never opens a second.
 */
export async function openPullRequest(
  request: { dir: string; repo: string; branch: string; title: string; body: string; draft?: boolean },
  run: CommandRunner = runCommand
): Promise<PullRequestRef> {
  const existing = await existingPullRequest(request, run);
  if (existing !== null) return existing;
  const url = await run({
    command: "gh",
    args: [
      "pr", "create",
      ...(request.draft === true ? ["--draft"] : []),
      "--repo", request.repo,
      "--head", request.branch,
      "--title", request.title,
      "--body", request.body
    ],
    cwd: request.dir
  });
  return { number: pullRequestNumber(url), url };
}

const existingPullRequest = async (
  request: { dir: string; repo: string; branch: string },
  run: CommandRunner
): Promise<PullRequestRef | null> => {
  const listed = await run({
    command: "gh",
    args: [
      "pr", "list",
      "--repo", request.repo,
      "--head", request.branch,
      "--state", "open",
      "--json", "number,url",
      "--limit", "1"
    ],
    cwd: request.dir
  });
  const found = JSON.parse(listed) as PullRequestRef[];
  return found[0] ?? null;
};

const pullRequestNumber = (url: string): number => {
  const number = PR_NUMBER.exec(url)?.[1];
  if (number === undefined) throw new Error(`no pull request number in ${url}`);
  return Number(number);
};

/** The state of pull request `number` in `repo`. */
export async function pullRequestState(
  request: { repo: string; number: number },
  run: CommandRunner = runCommand
): Promise<PullRequestState> {
  const view = await run({
    command: "gh",
    args: ["pr", "view", String(request.number), "--repo", request.repo, "--json", "state,merged"],
    cwd: "."
  });
  return JSON.parse(view) as PullRequestState;
}

/** Where clones land: NIGHTSHIFT_WORK (default ".work"). */
export const workFolder = (): string => process.env.NIGHTSHIFT_WORK ?? DEFAULT_WORK;

const insideWork = (dir: string): boolean => {
  const rel = relative(resolve(workFolder()), resolve(dir));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};
