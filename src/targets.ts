import { runCommand, type CommandRunner } from "./github.ts";
import type { DoorknockConfig } from "./config.ts";

/** One repository to check tonight. */
export type Target = {
  repo: string;
  pushedAt: string;
  pullRequestAllowed: boolean;
};

/** One repository as `gh repo list` reports it. */
type ListedRepo = {
  name: string;
  pushedAt: string;
  isFork: boolean;
  isArchived: boolean;
  visibility: string;
};

const THIS_REPO = "doorknock";

/**
 * List the owner's repositories worth checking: public, non-fork,
 * non-archived, not skipped and not this repository itself, oldest push first.
 */
export async function listTargets(
  config: DoorknockConfig,
  run: CommandRunner = runCommand
): Promise<Target[]> {
  const listed = await run({
    command: "gh",
    args: [
      "repo", "list", config.owner,
      "--limit", "300",
      "--json", "name,pushedAt,isFork,isArchived,visibility,primaryLanguage"
    ],
    cwd: "."
  });
  const repos = JSON.parse(listed) as ListedRepo[];
  return repos
    .filter((repo) => worthChecking(repo, config))
    .sort(byPushedAt)
    .map((repo) => toTarget(repo, config));
}

const worthChecking = (repo: ListedRepo, config: DoorknockConfig): boolean =>
  repo.visibility === "PUBLIC"
  && !repo.isFork
  && !repo.isArchived
  && !config.skip.includes(repo.name)
  && repo.name !== THIS_REPO;

const byPushedAt = (a: ListedRepo, b: ListedRepo): number => a.pushedAt.localeCompare(b.pushedAt);

const toTarget = (repo: ListedRepo, config: DoorknockConfig): Target => ({
  repo: `${config.owner}/${repo.name}`,
  pushedAt: repo.pushedAt,
  pullRequestAllowed: pullRequestAllowed(repo, config)
});

/** Pull requests need an old push or an allow-listed name, and never a barred one. */
const pullRequestAllowed = (repo: ListedRepo, config: DoorknockConfig): boolean => {
  if (config.neverPullRequest.includes(repo.name)) return false;
  return pushDay(repo.pushedAt) < config.pullRequestsOnlyIfPushedBefore
    || config.alsoAllowPullRequests.includes(repo.name);
};

const pushDay = (pushedAt: string): string => pushedAt.slice(0, 10);
