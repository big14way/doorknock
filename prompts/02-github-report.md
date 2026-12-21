Add two modules and their tests to this repository. Read the existing src/ files first and follow their style. Plan first, then build, then run the tests until they pass.

1. src/github.ts: a thin wrapper over the `gh` and `git` command-line tools, with an injectable command runner so tests start no real process.
   - `cloneFresh({ repo, dir })`: shallow clone of `owner/name` into `dir` (remove `dir` first if it exists and is inside the work folder given by NIGHTSHIFT_WORK, default ".work"; refuse any other path).
   - `startBranch({ dir, branch })`: create and switch to a branch from the default branch.
   - `changedFiles({ dir })`: list of files changed in the working tree.
   - `commitAndPush({ dir, branch, message })`: add all, commit, push the branch. Returns the commit id. Never pushes to the default branch: throw if `branch` is "main" or "master".
   - `openPullRequest({ dir, repo, branch, title, body })`: returns `{ number, url }`. If a pull request for the branch already exists, return that one instead of creating a second (this makes a restarted step safe to repeat).
   - `pullRequestState({ repo, number })`: returns `{ state, merged }`.
   No function may merge a pull request or delete a branch.

2. src/report.ts: `morningReport(events)` takes the parsed lines of runs/<runId>/events.jsonl and returns markdown with these parts, in this order: a one-line greeting with the start and end time and total hours; "Done" (one bullet per finished fix with its repo, rule and pull request link); "Went wrong" (every event of kind "error", "restart" or "paused", with its time, in plain words); "Needs you" (pull requests waiting for approval, and anything skipped with the reason); "The bill" (number of Tirion runs, input and output tokens, cost in dollars, and cost per finished fix; say "no fixes finished" instead of dividing by zero). Short sentences, no emoji. `writeMorningReport(runId, dir = "runs")` reads the events file and writes runs/<runId>/morning-report.md.

3. In src/tirion.ts, add a `reason` field to the result: "timeout", "limit" when the output says the provider paused or rate-limited requests (match "rate limit", "429", "usage limit", "paused"), "failed" for any other non-zero exit, and null on success. Keep the existing fields and tests working.

Tests under test/: github (uses a fake runner; asserts the exact commands; asserts the refusal to push to main and to remove a path outside the work folder; asserts an existing pull request is reused), report (builds a report from a small fixed list of events and checks each part, including zero finished fixes), tirion (the new reason field).

Rules: no secrets in any file, do not read any .env file, no README yet, keep functions short (SonarQube will check the code). Use only packages already in node_modules; do not install anything. Finish with `npm test` and `npm run typecheck`, fix what fails, then commit with the message "Add GitHub helper and morning report" (no trailers). End your reply with the test summary line and the commit id.
