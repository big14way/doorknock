# Doorknock

Doorknock is a night shift for the repositories you or your team own: every night an Omega crew clones each one fresh and runs install, build and test (38 of the 118 it was first pointed at no longer worked); Tirion writes each repair, and a pull request opens only after the repair passes in a second fresh clone and through SonarQube. A morning report says what happened, including what went wrong.

- Demo video (2:50): https://youtu.be/h6gZ-9BJk90 shows Tirion building it, a real night, a repair becoming a pull request, pull the plug and the morning report. What is said and shown, line by line: [`docs/video/NARRATION.md`](docs/video/NARRATION.md).
- Two unattended nights over all 118 repositories, every line timestamped: [`runs/night-2026-12-22`](runs/night-2026-12-22/night-shift.log) (7 h 12 min, patches only) and [`runs/night-2026-12-22-b`](runs/night-2026-12-22-b/night-shift.log) (6 h 4 min, pull requests on), with their morning reports ([first](runs/night-2026-12-22/morning-report.md), [second](runs/night-2026-12-22-b/morning-report.md)).
- A pull request Doorknock opened by itself: https://github.com/big14way/flareshield/pull/1 (three lines of a lock file, after a second fresh clone and SonarQube passed). I read it and merged it by hand on 22 December at 23:03 UTC; Doorknock never merges. The first one it ever opened, https://github.com/big14way/raise3personal/pull/1, I closed without merging; "Not done / limits" says why.
- Pull the plug: [`runs/plug-2026-12-22-b`](runs/plug-2026-12-22-b/night-shift.log), killed twice with `kill -9`, once in the middle of a repair. You can do it yourself in ten minutes with no keys: see "Pull the plug yourself".
- SonarQube Cloud, this repository: https://sonarcloud.io/project/overview?id=big14way_doorknock (quality gate passed, 0 open issues).

## Why

I have 118 public repositories. Most were hackathon builds that worked on the day I pushed them and that nobody has run since. Two full nights each found that 38 of them no longer install, build or pass their tests from a fresh clone, mostly for dull reasons: a lock file out of sync with `package.json`, a dependency that was never listed, a peer dependency that moved, a build that needs an environment variable nobody wrote down. Nobody does this chore by hand, and a repository that fails `npm ci` is the first thing a new teammate, a recruiter or a judge meets.

## What is different

- **It runs the code, it does not read about it.** Each repository is cloned into an empty folder and goes through install, build and test with its own package manager. Each run keeps its own package caches, so nothing already on the machine can make a broken repository pass. A failure counts only if it happens twice, two minutes apart.
- **Tirion writes every repair, and a repair is not done until three things agree**: the failing command passes, a second fresh clone of the repaired branch passes every step, and SonarQube's quality gate passes on the change. Repairs that commit build output, loosen package manager settings or weaken the tests are thrown away. If the gate refuses, the findings go back to Tirion once; if it still refuses, nothing is pushed.
- **It is not a dependency bot or a CI fixer.** Dependabot and Renovate propose version bumps, and CI-fix agents react to a pipeline that just went red. Doorknock is for the repositories that have no pipeline running and nobody looking: it finds out by itself that they stopped working, and proves a repair on a clean copy before anyone is asked to read it.
- **Most repairs are thrown away, and the report says so.** Of 15 repairs Tirion attempted over two nights and one short run, 4 survived the checks, and only the last of those is one I would merge (and did, by hand). The morning report lists the rejected ones, what went wrong during the night, and what the night cost in tokens and dollars per repair.

## How a night goes

```
queue (every public repo of the owner)
  └─ per repository, one Omega workflow "night-shift-crew", checkpointed step by step:
       Scout      fresh clone → install → build → test (twice if it fails)
       Diagnoser  fixed rules first (lock file, network); otherwise an Omega agent reads
                  the failing output and names the cause and its kind
       Fixer      hands the brief to Tirion (headless), which edits and commits on a branch;
                  verify from a second fresh clone → write the patch → SonarQube gate
                  → pull request where allowed, else the patch stays in runs/
       Reporter   writes the result line and the morning report
```

- **Omega** runs the crew. Every step is a checkpoint with a durable tool journal under `.state/`, so a killed night resumes the same thread and finished steps are not run again. The watchdog (`npm run watch`) restarts the night process when it dies; the log then shows `watchdog` and `restart: picking up at <repo>` lines.
- **Tirion** makes every code change. Doorknock never edits a target repository itself; it writes the brief, starts `tirion --prompt … --max-model-requests 25`, and reads back the commit and the token bill.
- **SonarQube Cloud** is the gate. For a repaired repository Doorknock creates the project if needed, scans the base commit once, scans the repair as a pull-request analysis and reads `api/qualitygates/project_status`. No pull request is opened without a passed gate: when SonarQube is not configured or cannot be reached, the repair stays a patch file.
- Causes are sorted into kinds: code, dependency, lockfile, environment, secret-needed, network, checker. Only kinds a code change can fix go to Tirion; a missing API key, for example, is reported and left alone.
- Pull requests are opened only on repositories last pushed before a date set in `doorknock.config.json` (2026-09-01), so repositories in active use are checked but never touched. Doorknock never merges.
- A nightly token budget stops repairs, not checks, when it is used up.

## Try it

No keys or accounts needed, only Node 22.18 or newer and git:

```sh
git clone https://github.com/big14way/doorknock && cd doorknock
npm ci
npm test          # 206 tests, about 7 seconds, no network
npm run typecheck
npm run check -- big14way/minter
```

The last command knocks on one repository the way the Scout does: a fresh clone into a temporary folder, then install, build and test. For that repository it prints

```
install failed (3 s)
big14way/minter: stopped working at install: package-lock.json is out of sync with package.json (npm error Missing: fastestsmallesttextencoderdecoder@1.0.22 from lock file), so `npm ci` refuses to install.
```

`big14way/flareshield` printed the same kind of line (`lock file's @types/chai@5.2.3 does not satisfy @types/chai@4.3.20`) until the repair Doorknock proposed was merged. Checked the same way after the merge, it prints

```
install passed (34 s)
test passed (12 s)
big14way/flareshield: works
```

Any public repository can be checked this way: `npm run check -- <owner>/<repo>`. A repository that uses pnpm, Yarn or Bun needs that tool on the machine; without it the answer is "could not be checked", not "broken".

### Pull the plug yourself

A checks-only night needs no GitHub login, no Tirion and no model key. It is the same Omega workflow, checkpoints and journal as a full night, without the repairs. Start it under the watchdog:

```sh
npm run watch -- --run plug-test --checks-only --only reactpractice2,bigjar,deltaedu --min-hours 0
```

In a second terminal, kill the night process whenever you like, as often as you like:

```sh
pkill -9 -f "src/night.ts --run plug-test"
tail -f runs/plug-test/night-shift.log
```

After each kill the log shows a `watchdog` line, then about 30 seconds later `restart: picking up at <repo> (<n> of 3 done)`. Finished repositories are not checked again. A check that was cut off half-way starts again from its own fresh clone, because a half-finished install proves nothing; in a full night the same holds for a repair, while the check and the diagnosis before it are not repeated. The three repositories need only npm, so Node and git are enough; expect `reactpractice2` broken (it is checked twice, two minutes apart) and the other two working. The whole thing takes six to ten minutes. My own run of exactly this, with an empty environment, only node, npm and git on the PATH, and two kills, is in [`runs/plug-2026-12-22-d`](runs/plug-2026-12-22-d/night-shift.log) (kills in [`operator.log`](runs/plug-2026-12-22-d/operator.log)). An earlier one with other repositories is [`runs/plug-2026-12-22-c`](runs/plug-2026-12-22-c/night-shift.log).

To run a full night yourself you also need the GitHub CLI signed in, Tirion installed with a model provider, and optionally a SonarQube Cloud token:

```sh
# in doorknock.config.json set "owner" to your GitHub login and "sonarOrganization" to yours (or remove it)
export SONAR_TOKEN=…   # optional: without it there is no gate, so repairs stay patches and no pull request opens
npm run watch -- --run my-first-night --limit 5 --no-pull-requests
```

`--no-pull-requests` keeps every repair as a patch file under `runs/<run>/repos/<name>/fix.patch`.

To read a real night: `runs/night-2026-12-22-b/night-shift.log` (the timeline), `morning-report.md` (what a person reads at breakfast) and `repos/<name>/` (the failing step's output, the diagnosis and, where repaired, `fix.patch`).

## What ran where

| Claim | Where it ran | Proof |
|---|---|---|
| Fresh-clone check of all 118 public repositories, twice | The author's Mac, against github.com/big14way | `runs/night-2026-12-22/night-shift.log`: first pass 51 work, 38 broken, 29 have nothing to run. `runs/night-2026-12-22-b`: 49 work, 38 broken, 29 nothing to run, 2 could not be cloned |
| More than 6 hours unattended | Same Mac, nobody at the keyboard | First night: `start` 04:10:30Z, `finished` 11:22:50Z. Second night: `start` 12:52:59Z, `finished` 18:57:22Z. Neither log has a `watchdog` or `restart` line |
| Tirion repairs a broken repository and the repair is verified from a second clone | Same | First night: `repos/reactpractice2/fix.patch` (two lines of `package.json`) and `repos/reactpractice/fix.patch`; 5 repairs attempted, 2 kept. Second night: 7 attempted, 1 kept. Repair run: 3 attempted, 1 kept (`repos/flareshield/fix.patch`) |
| SonarQube gate on a repair | SonarQube Cloud | `gate passed` lines in the logs. SonarQube's own verdicts: [reactpractice2](https://sonarcloud.io/api/qualitygates/project_status?projectKey=big14way_reactpractice2&pullRequest=night-2026-12-22), [reactpractice](https://sonarcloud.io/api/qualitygates/project_status?projectKey=big14way_reactpractice&pullRequest=night-2026-12-22), [raise3personal](https://sonarcloud.io/api/qualitygates/project_status?projectKey=big14way_raise3personal&pullRequest=night-2026-12-22-b) |
| The gate refuses a bad change | SonarQube Cloud, checked by hand | [`runs/gate-check-2026-12-22`](runs/gate-check-2026-12-22/README.md): three planted bugs, status `failed`, five issues. [SonarQube's verdict](https://sonarcloud.io/api/qualitygates/project_status?projectKey=big14way_raise3personal&pullRequest=gate-check-bad-1) |
| A pull request opened by Doorknock after both checks | GitHub | https://github.com/big14way/flareshield/pull/1 from [`runs/repairs-2026-12-22`](runs/repairs-2026-12-22/night-shift.log) (a 29-minute run on three repositories the second night had no budget left for): lines `verification passed`, `gate passed`, `pushed`, `pull-request`. [SonarQube's verdict](https://sonarcloud.io/api/qualitygates/project_status?projectKey=big14way_flareshield&pullRequest=repairs-2026-12-22). The earlier one: https://github.com/big14way/raise3personal/pull/1 in the second night's log |
| Repairs that fail the fresh-clone check are thrown away | Same Mac | Same run: `Localoracle` (lock file fixed, build then failed in the second clone) and `AB` (tests still failed, twice) end `broken, not repaired`; their `verify-*.log` files are in the run folder |
| Restart after `kill -9` without repeating finished work | Same Mac | [`runs/plug-2026-12-22-b`](runs/plug-2026-12-22-b/night-shift.log) with the kills in [`operator.log`](runs/plug-2026-12-22-b/operator.log): killed 25 seconds into Tirion's repair, the watchdog restarts the night and it goes straight back to the repair (no second install or build check, no second diagnosis); killed again between repositories, it picks up at the next one (`1 of 3 done`) |
| The same restart with no keys, no GitHub login and no Tirion | Same Mac, environment emptied with `env -i`, only node, npm and git on the PATH | [`runs/plug-2026-12-22-d`](runs/plug-2026-12-22-d/night-shift.log): a checks-only night over three repositories, killed during the first repository's check and again after its result; `restart: picking up at reactpractice2 (0 of 3 done)`, then `restart: picking up at bigjar (1 of 3 done)`, and the night finishes in six and a half minutes. Its report also shows task 15's wording at work |
| Quality gate passing on this repository's main branch | SonarQube Cloud automatic analysis | https://sonarcloud.io/project/overview?id=big14way_doorknock, 0 open issues |
| SonarQube issues found and fixed | This repository | The first analysis found 8 open issues; commit [`356543b`](https://github.com/big14way/doorknock/commit/356543b) (Tirion, task 07) fixed seven of them and an earlier commit the eighth. Later tasks carry the rule "keep cognitive complexity low" in their prompts |

**Not done / limits**

- **Of the four repairs that were kept, only the last is clean.** `flareshield` (repair run) is three lines of a lock file; it is the only one that was merged, by hand, and the repository passes the check again since. `reactpractice2` (first night) adds the missing dependency but also adds `--passWithNoTests` to the test script, which makes a repository with no tests pass by flag. `reactpractice` (first night) carries build output next to its real fix. `raise3personal` is the next point. Each of these became a rule afterwards: build output (task 10), package manager settings (task 12), weakened tests (task 15). Those rules were added after the runs that showed the problem, so they are covered by tests, not yet by a night.
- **The first pull request, on `raise3personal`, was not fit to merge, and I closed it unmerged.** Its real fix is small (the build no longer throws when an environment variable is missing), but Tirion also added a `.yarnrc.yml` that switches off two of Yarn's safety checks and rewrote the lock file for Yarn 4, and the repository's own Vercel preview then failed. The body also lists `rc/lib/pinta.ts` for `src/lib/pinta.ts`. Tirion tasks 12 and 13 stop all three from happening again: such a change is now refused, a Yarn 1 lock file is installed with Yarn 1, and the file list is read correctly.
- **Two or three "broken" results in each night were the checker's fault**: repositories with a Yarn 1 lock file (`raise3personal`, `securedT`, `cicleusdc`) were installed with the machine's Yarn 4. Fixed in tasks 12 and 13, after the runs.
- **On SonarQube Cloud's free plan the web page of a pull-request analysis made by the scanner says "Not analyzed"**, although the verdict and the measures are in the public API. So the links above go to the API, and newer runs print both links. Run records under `runs/` are excluded from this repository's own analysis (they are logs, and the three issues SonarQube found in them were in my test scripts).
- `flareshield`'s own Vercel deployment fails on the pull request. It was already failing on its main branch in December 2025, so the repair did not cause it, and Doorknock does not look at it. That pull request's "What broke" block also shows npm's usage help where the telling line should be (fixed in task 15, after it was opened).
- The first night's Diagnoser misread npm's usage help as "npm ci invoked with invalid options" for `flareshield` and `Localoracle`; the real cause was a lock file out of sync. A fixed rule for that case came in task 09 and still missed these two that night; task 10 corrected it, and the later runs name the cause correctly.
- Until task 15 a repair made with no SonarQube token configured could still open a pull request. No run did this (every run had the token), a stranger's review found it in the code, and it now stays a patch.
- Checks run on the author's Mac with a minimal environment and private caches, not in a container. A repository that needs a different operating system or Node version can be called broken when it is not.
- JavaScript and TypeScript projects (npm, pnpm, Yarn, Bun) get a full check. Other stacks are checked only when a `package.json` script drives them.
- Repairs are not deterministic: Tirion fixed `reactpractice2` in the first night and in a plug test, and failed on the same repository in the second night. About one attempt in four ends in a kept repair.
- Both nights ran out of their repair budget early (4 and 6 million input tokens), so most broken repositories were diagnosed but not attempted. Once the budget is gone the report gives "the night's Tirion budget was used up" as the reason for every later broken repository, including at least seven in the second night (kinds secret-needed, checker and network) that would never have been sent to Tirion. The log's result lines carry the kind; the report's reason is too coarse there.
- The first night's first pass over all 118 repositories took about three and a half hours. The rest of its 7 hours 12 minutes are re-check rounds of the broken ones, every 30 minutes, until the minimum hours are up. The second night's first pass, with repairs and a nearly full disk, took the whole 6 hours.
- The morning reports are kept as the nights wrote them, so the second night's report still lists `raise3personal` under "Repaired" with no warning. The warning is here.
- `flareshield`'s kept repair came out of a Tirion run that exited with an error (the log line reads `tirion failed`: a network fetch it wanted was denied). Doorknock judges the change, not the exit code: what Tirion had left on the branch was committed, passed the second fresh clone and SonarQube, and became the pull request. The disk on this Mac is nearly full, and the second night had to clear its package cache 24 times.
- The first attempt at a long run ([`runs/census-2026-12-21`](runs/census-2026-12-21/morning-report.md)) stopped after 44 of 118 repositories because the disk filled. The first night's last re-check round hit a full disk and then a network drop, so its final count line reads "18 stopped working, 20 could not be checked" where its first pass had found 38 broken, and its `reactpractice` patch contains build output next to the real fix. The first pull-the-plug test ([`runs/plug-2026-12-22`](runs/plug-2026-12-22/night-shift.log)) got only one of its two kills in and was stopped by hand. All logs are kept as they happened; the fixes are Tirion tasks 09 to 11.
- The gate's "send the findings back to Tirion" round has not happened in a real night yet, because no verified repair has been refused by SonarQube. It is covered by tests and by the hand check above.
- In the first recorded checks-only night (`plug-2026-12-22-c`) the report line for a broken repository ends "the diagnosis said it was not repairable overnight", and the second night's report lists 24 separate low-disk lines. Both are fixed in task 15 ("checks only: no repair was attempted", and one folded line); the recorded reports are left as they were written.
- Coverage is not measured by SonarQube here (automatic analysis does not take coverage reports).
- A repair that needs a secret, a paid service or a product decision is reported, not attempted.

## How this meets the Night Shift brief

| Requirement | Where |
|---|---|
| Built with Tirion | Every file under `src/` and `test/` was written by Tirion from the task texts in [`prompts/`](prompts/), one commit per task (fifteen), with Tirion's own output for each session in [`prompts/sessions/`](prompts/sessions/) (tool calls, test results, token bill); Tirion also writes every repair at run time |
| Agents run on Omega | `src/crew.ts` (workflow, checkpoints, tool journal), `src/diagnose.ts` (the Diagnoser agent) |
| SonarQube Cloud quality gate passing on main | https://sonarcloud.io/project/overview?id=big14way_doorknock |
| At least 6 hours unattended, timestamped log in `runs/` | [`runs/night-2026-12-22`](runs/night-2026-12-22/night-shift.log): 7 h 12 min. [`runs/night-2026-12-22-b`](runs/night-2026-12-22-b/night-shift.log): 6 h 4 min |
| Pull-the-plug test | [`runs/plug-2026-12-22-b`](runs/plug-2026-12-22-b/night-shift.log): two `kill -9`, two `watchdog` lines, two `restart: picking up at …` lines, and the repair still ends verified and passed by SonarQube. To do it yourself, see "Pull the plug yourself" above |
| Omega agents hand every code change to Tirion, and nothing gets merged until SonarQube passes it | `src/repair.ts`: the only way a target repository changes is a Tirion run started by the workflow; `src/gate.ts` decides whether a pull request may open; Doorknock has no merge code at all |
| Morning report | [`runs/night-2026-12-22-b/morning-report.md`](runs/night-2026-12-22-b/morning-report.md) |
| Demo video of 3 minutes or less showing Tirion building, the agents at work and the pull-the-plug test | https://youtu.be/h6gZ-9BJk90 (2:50): Tirion from 0:53, the agents from 1:16, pull the plug from 2:00 |
| Public repo, licence, README | MIT, this file |

## Tools and who did what

- **Tirion 0.5** (model `glm-5p3` on Fireworks): wrote all the code and tests, and performs the repairs.
- **Omega** (`@future-agi/omega-core` 1.9): the crew workflow, its checkpoints and the Diagnoser agent.
- **SonarQube Cloud**: automatic analysis of this repository, and the gate on each repair through `@sonar/scan`.
- **Claude Code**: wrote the task prompts in `prompts/`, the configuration and this README, started the Tirion sessions and the runs, and reviewed the results. It did not write code under `src/` or `test/`.

## Licence

MIT. See [LICENSE](LICENSE).
