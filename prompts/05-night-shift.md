Doorknock can now list repositories (src/targets.ts), check one from a fresh clone (src/scout.ts), diagnose a failure (src/diagnose.ts) and repair it (src/repair.ts). This task adds the night shift itself: the Omega crew that works through the whole list unattended, survives being killed, and writes the morning report. Read the existing src/ files first, and re-read these before writing Omega code:
- ~/Developer/_ref/omega/docs/public-docs/how-to/workflows/resume-after-a-crash.md
- ~/Developer/_ref/omega/docs/public-docs/how-to/multi-agent/supervise-cli-coding-agents.md
- ~/Developer/_ref/omega/examples/cookbook/45-triage-handoff-desk/ and 52-supervise-cli-subagents/
Plan first, then build, then run the tests until they pass.

1. src/crew.ts: one Omega workflow per repository, with the thread id `<runId>/<name>`, saved through src/state.ts so a killed process resumes it. Steps, each a separate checkpointed step with a named role:
   - scout: checkRepo. If the status is "broken", wait two minutes and check once more; only a failure that happens twice counts as broken (log "failed once, passed on the second try" otherwise).
   - diagnoser: diagnose (only when broken).
   - fixer: repairRepo (only when the diagnosis says repairable). The fixer hands every code change to Tirion; no other step edits the checked repository.
   - reporter: writes one "result" event for the repository to the run log with: status, cause, kind, outcome, pull request link or patch path, gate result, seconds, and the Tirion token and cost numbers.
   A finished step must not run again after a restart. The step that was running when the process died may run again, so every step must be safe to repeat (the pull request helper already reuses an open pull request; cloneFresh already replaces the folder).

2. src/night.ts: the command `node src/night.ts --run <runId> [--min-hours 6] [--only a,b,c] [--limit N]`.
   - Loads .env with process.loadEnvFile when the file exists, loads the config, lists the targets once and saves the list to runs/<runId>/queue.json (on a restart the saved list is reused, not fetched again).
   - Works through the queue one repository at a time. A repository whose result event is already in the log is skipped. On start it logs "start" or, when the run already has events, "restart: picking up at <name> (<done> of <total> done)".
   - A result of kind "network" or a repair that ended with reason "limit" is put back at the end of the queue (at most twice each), after a pause of 5 minutes for network and 20 minutes for limit, logged as "paused" with the reason.
   - When the queue is finished before `--min-hours` have passed since the first event of the run, it starts a follow-up round every 30 minutes until the time is up: re-check the repositories that were broken and not repaired, and read the state of the pull requests it opened. Log each round plainly ("round 2: re-checking 3 repositories").
   - Writes the morning report (writeMorningReport) after every finished repository and at the end, and logs "finished" with the totals.
   - A heartbeat line every 10 minutes while a long step runs.
   - Handles SIGINT and SIGTERM by logging "stopped by signal" and exiting; a SIGKILL leaves no line, which is the pull-the-plug case.

3. Update src/report.ts for this chore. The report opens with the count line: "<N> repositories knocked on: <a> still work, <b> stopped working, <c> have nothing to run, <d> could not be checked." Then, in this order: "Repaired" (one bullet each: repository, what broke in plain words, pull request link or patch path, gate result), "Stopped working, needs you" (cause and why it was not repaired), "Went wrong tonight" (restarts, pauses, errors, anything that failed once and passed the second time), "The bill" (as before). Keep the existing tests passing or update them to the new wording.

4. Tests under test/: crew (works; broken twice then repaired; failed once then passed; not repairable; steps not repeated when the workflow is resumed, using the same kill-and-restart approach as test/resume.test.ts but with fake scout, diagnoser and fixer), night (queue saved and reused on restart; finished repositories skipped; requeue with pause for network and for limit, with an injectable sleep so the test does not wait; follow-up rounds until min hours with an injectable clock), report (the new wording, zero repaired).

Rules: no secrets in any file, do not read any .env file in this session, no README yet, keep functions short and names plain (SonarQube will check this code; keep cognitive complexity low by splitting functions), use only packages already in node_modules and install nothing. Finish with `npm test` and `npm run typecheck`, fix what fails, then commit with the message "Add the night shift: the crew, the queue and the report" (no trailers). End your reply with the test summary line and the commit id.
