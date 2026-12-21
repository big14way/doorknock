Build the foundation of a small overnight agent crew in this empty repository. Plan first, then build, then run the tests until they pass.

Context
- This is an entry for the WeMakeDevs "Night Shift" hackathon: Omega agents (Future AGI) do a developer chore overnight, and every code change is handed to the Tirion CLI and only kept if SonarQube Cloud passes it.
- Reference material is on this machine, read it before writing Omega code:
  - ~/Developer/_ref/omega/docs/public-docs/how-to/workflows/resume-after-a-crash.md
  - ~/Developer/_ref/omega/docs/public-docs/how-to/multi-agent/supervise-cli-coding-agents.md
  - ~/Developer/_ref/omega/examples/cookbook/39-crash-safe-workflow/
  - ~/Developer/_ref/omega/examples/cookbook/52-supervise-cli-subagents/
- The docs import from "@omega/core". The real npm packages are @future-agi/omega-core, @future-agi/omega-sdk and @future-agi/omega-memory. Never install anything from the @omega scope.

Stack
- Node 22.18 or later, ES modules, TypeScript run directly by Node (no build step), `node --test` for tests. npm, not pnpm. No other runtime dependencies unless Omega needs them.
- package.json scripts: `test` (node --test), `typecheck` (tsc --noEmit, typescript as a dev dependency).

Files to write (keep each small and plain)
1. src/log.ts: a run log. `openRunLog(runId, dir = "runs")` returns `{ event(kind, message, data?) }` that appends one JSON line to runs/<runId>/events.jsonl (fields: time as ISO string, kind, message, data) and one human line to runs/<runId>/night-shift.log ("HH:MM:SS  kind  message"). Appends must survive a restart (open in append mode every time).
2. src/tirion.ts: `runTirion({ cwd, prompt, model, timeoutMs, exec? })` runs the Tirion CLI headlessly: `tirion --prompt <prompt> --build-base-model <model> --prompt-permission-mode auto-approve-ask --no-resume-picker` in `cwd`, with a timeout, and returns `{ ok, exitCode, output, seconds, inputTokens, outputTokens, costUsd }`. Tirion prints a last line like "tirion: completed in 8s · 1 tool call · 1 file · <model> · 18,939 input and 56 output tokens · $0.02 · session sess_x"; parse tokens and cost from it (null when absent). The process spawner is injectable so tests never start the real CLI. The binary path comes from the TIRION_BIN environment variable, default "tirion".
3. src/sonar.ts: a small SonarQube Cloud client over fetch (injectable): `openIssues({ projectKey, branch?, pullRequest? })` calling /api/issues/search (statuses OPEN, CONFIRMED; page through results) and `qualityGate({ projectKey, branch?, pullRequest? })` calling /api/qualitygates/project_status, returning `{ status, conditions }`. Base URL from SONAR_HOST_URL (default https://sonarcloud.io), bearer token from SONAR_TOKEN. Never log the token.
4. src/state.ts: sets up Omega's FileWorkflowRunStore under .state/ so a workflow started with a run id can be resumed with the same id after the process is killed.
5. src/demo-workflow.ts: a tiny Omega workflow with three tool steps that each append a line to the run log and sleep one second, used only to prove resume: running it, killing the process during step 2, and running it again with the same run id must not repeat step 1.
6. Tests under test/: log (two opens append, no overwrite), tirion (parses the last line; timeout reported as not ok; uses a fake spawner), sonar (paging; token sent as bearer; gate status mapped; uses a fake fetch), and one test that starts src/demo-workflow.ts in a child process, kills it with SIGKILL during step 2, restarts it and asserts step 1 ran exactly once.
7. .gitignore (node_modules, .env, .state, runs/*/tmp), .env.example listing FIREWORKS_API_KEY, SONAR_TOKEN, SONAR_HOST_URL, TIRION_BIN with no values, and an MIT LICENSE for "Godswill Idolor", 2026.

Rules
- No secrets in any file. Do not read any .env file.
- Do not write a README yet.
- Keep functions short and names plain; code quality will be checked by SonarQube (no unused variables, no duplicated blocks, cognitive complexity low).
- Finish by running `npm test` and `npm run typecheck`; fix what fails. Then commit everything with the message "Add run log, Tirion runner, SonarQube client and resumable workflow" (no trailers, no co-author lines). End your reply with the test summary line and the commit id.
