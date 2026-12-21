A rehearsal of the night shift on three repositories (`node src/night.ts --run rehearsal-1 --only accrue,afriflow,simpatico`) showed the problems below. Read src/night.ts, src/crew.ts, src/repair.ts, src/tirion.ts, src/report.ts, src/log.ts, src/scout.ts and src/config.ts first. Plan, then fix each one with a test that would have caught it, and run the tests until they pass.

1. Tirion never started inside the loop. In the cloned repository `tirion --prompt` ended in 3 seconds with "error: no provider is configured", because the provider profile was not set, and the run log only said "tirion failed" with no data.
   - Add `"tirionProviderProfile": "fireworks"` to doorknock.config.json and the config type (optional, no default). When it is set, runTirion passes it to the child as the environment variable TIRION_BUILD_PROVIDER_PROFILE (the rest of the environment is inherited as now).
   - Every "tirion" event carries data: ok, exitCode, reason, seconds, inputTokens, outputTokens, costUsd and, when it failed, the last 15 lines of output.
   - A new reason "setup" when the output contains "no provider is configured" or the binary cannot be started. A setup failure is not a failed repair attempt: the repair stops at once with outcome "not-repaired" and reason "setup", and the night logs an "error" event that says Tirion is not set up and stops taking repairs for the rest of the run (checks go on, broken repositories are reported with "not repaired: Tirion was not set up").
   - Preflight in night.ts before the queue starts: `gh auth status` succeeds, and Tirion answers a one-line prompt ("Reply with the single word ready.") from an empty temporary folder. Log "preflight" with what passed. If Tirion fails the preflight, log it and run the night as checks only. Injectable for tests.

2. The morning report crashed with "Cannot read properties of null (reading 'costUsd')" on a "tirion" event without data, and the crash was logged as an error for every repository. The report must never throw on an event it does not understand: skip it. The bill is computed from the "result" events' `tirion` numbers.

3. Timestamps. Lines in night-shift.log start with the full UTC time in ISO form (2026-12-21T19:30:46Z), not the bare clock time.

4. Private paths. Saved step logs (runs/<runId>/repos/<name>/*.log), event data and night-shift.log must not contain the home folder: replace the value of HOME with "~" before writing. Keep it in one small function used by every writer.

5. Omega prints "OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT: tool calls re-run on resume: no durable tool journal". Read ~/Developer/_ref/omega/docs for the tool journal (search for "tool journal" and "workflows-execution") and set up a durable, file-backed tool journal under .state/ for the crew workflow, so a tool step that finished is not run again after a restart. Extend test/crew.test.ts kill-and-restart test to prove a finished step's tool is not called a second time and the warning is gone.

6. Follow-up rounds must not repair again. In a follow-up round the crew only re-checks: add `checkOnly` to CrewRequest; with it the Fixer step returns null and the result keeps the earlier repair's fields. A repository gets at most one repair per night (the requeue after a provider limit is the one exception).

7. A restart forgets requeues: a repository that was paused for "network" or "limit" has a result event, so a restarted night skips it. On restart, treat a repository whose latest result was requeued and not run again as still pending.

8. `--no-pull-requests` flag for night.ts: every repair ends as a saved patch (fix.patch in runs/<runId>/repos/<name>/), no branch is pushed and no pull request is opened, whatever the config says. The start event records the mode.

9. Low disk. Before each repository, read the free space of the work folder with fs.statfsSync. Below 2 GB: log "stopped: low disk (<n> GB free)", stop taking new repositories, still write the report and the "finished" event. Injectable for tests.

10. Remove "simpatico" from alsoAllowPullRequests in doorknock.config.json (the rehearsal showed it works).

Rules: no secrets in any file, do not read any .env file in this session, no README yet, keep functions short and cognitive complexity low (SonarQube will check this code), use only packages already in node_modules and install nothing. Do not delete or edit anything under runs/. Finish with `npm test` and `npm run typecheck`, fix what fails, then commit with the message "Fix what the first rehearsal showed" (no trailers). End your reply with the test summary line and the commit id.
