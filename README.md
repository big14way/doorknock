# Doorknock

Doorknock is a night shift for the repositories you or your team own: every night an Omega crew clones each one fresh and runs install, build and test (38 of the 118 it was first pointed at no longer worked); Tirion writes each repair, and a pull request opens only after the repair passes in a second fresh clone and through SonarQube. A morning report says what happened, including what went wrong.

- The unattended run: [`runs/night-2026-12-22/night-shift.log`](runs/night-2026-12-22/night-shift.log), 7 hours 12 minutes over all 118 repositories (04:10 to 11:22 UTC on 22 December 2026, every line timestamped), and its [morning report](runs/night-2026-12-22/morning-report.md).
- A repair that passed the SonarQube gate: https://sonarcloud.io/dashboard?id=big14way_reactpractice2&pullRequest=night-2026-12-22
- SonarQube Cloud, this repository: https://sonarcloud.io/project/overview?id=big14way_doorknock
- Demo video: TODO

## Why

I have 118 public repositories. Most were hackathon builds that worked on the day I pushed them and that nobody has run since. The first full night found that 38 of them no longer install, build or pass their tests from a fresh clone (51 still work, 29 have nothing to run), mostly for dull reasons: a lock file out of sync with `package.json`, a dependency that was never listed, a peer dependency that moved. Nobody does this chore by hand, and a repo that fails `npm ci` is the first thing a recruiter or a judge meets.

## What is different

- **It only believes a fresh clone.** Each repo is cloned into an empty folder and each run keeps its own package caches, so nothing already on the machine can make a broken repo pass. A failure counts only if it happens twice, two minutes apart.
- **A repair is not done until three things agree**: Tirion's change makes the failing command pass, a second fresh clone of the repaired branch passes install, build and test, and SonarQube's quality gate passes on the change. If the gate refuses, the issues go back to Tirion once; if it still refuses, nothing is pushed.
- **The morning report says what went wrong**, and what the night cost in tokens and dollars per repair.

## How a night goes

```
queue (every public repo of the owner)
  └─ per repository, one Omega workflow "night-shift-crew", checkpointed step by step:
       Scout      fresh clone → install → build → test (twice if it fails)
       Diagnoser  an Omega agent reads the failing output and names the cause and its kind
       Fixer      hands the brief to Tirion (headless), which edits and commits on a branch;
                  verify from a second fresh clone → write the patch → SonarQube gate
                  → pull request where allowed, else the patch stays in runs/
       Reporter   writes the result line and the morning report
```

- **Omega** runs the crew. Every step is a checkpoint with a durable tool journal under `.state/`, so a killed night resumes the same thread and finished steps are not run again. The watchdog (`npm run watch`) restarts the night process when it dies; the log then shows `watchdog` and `restart: picking up at <repo>` lines.
- **Tirion** makes every code change. Doorknock never edits a target repository itself; it writes the brief, starts `tirion --prompt … --max-model-requests 25`, and reads back the commit and the token bill.
- **SonarQube Cloud** is the gate. For a repaired repo Doorknock creates the project if needed, scans the base commit once, scans the repair as a pull-request analysis and reads `api/qualitygates/project_status`. No pull request is opened without a passed gate.
- Causes are sorted into kinds: code, dependency, lockfile, environment, secret-needed, network, checker. Only kinds a code change can fix go to Tirion; a missing API key, for example, is reported and left alone.
- Pull requests are opened only on repositories last pushed before a date set in `doorknock.config.json` (2026-09-01), so repos in active use or under judging elsewhere are checked but never touched.

## Try it

No keys or accounts needed:

```sh
git clone https://github.com/big14way/doorknock && cd doorknock
npm ci
npm test          # 178 tests, about 6 seconds, no network
npm run typecheck
npm run check -- big14way/flareshield
```

The last command knocks on one repository the way the Scout does, with no Tirion, no GitHub login and no token: a fresh clone into a temporary folder, then install, build and test. For that repository it prints

```
install failed (1 s)
big14way/flareshield: stopped working at install: package-lock.json is out of sync with package.json (npm error Invalid: lock file's @types/chai@5.2.3 does not satisfy @types/chai@4.3.20), so `npm ci` refuses to install.
```

Any public repository works: `npm run check -- <owner>/<repo>`.

Then read a real night: `runs/census-2026-12-21/night-shift.log` (the timeline), `morning-report.md` (what a person reads at breakfast) and `repos/<name>/` (the failing step's output, the diagnosis and, where repaired, `fix.patch`).

To run a night yourself you need Node 22.18 or newer, the GitHub CLI signed in, Tirion installed with a model provider, and optionally a SonarQube Cloud token:

```sh
# in doorknock.config.json set "owner" to your GitHub login and "sonarOrganization" to yours (or remove it)
export SONAR_TOKEN=…   # optional: without it the gate reports "not configured"
npm run watch -- --run my-first-night --limit 5 --no-pull-requests
```

`--no-pull-requests` keeps every repair as a patch file under `runs/<run>/repos/<name>/fix.patch`.

## What ran where

| Claim | Where it ran | Proof |
|---|---|---|
| Fresh-clone check of all 118 public repositories | The author's Mac, against github.com/big14way | `runs/night-2026-12-22/night-shift.log`: first pass 51 work, 38 broken, 29 have nothing to run |
| Tirion repairs a broken repo and the repair is verified from a second clone | Same | `runs/night-2026-12-22/repos/reactpractice2/fix.patch` (two lines of `package.json`) and `repos/reactpractice/fix.patch`; 9 Tirion runs, 2 repairs kept, 3 thrown away because the second clone still failed |
| SonarQube gate on a repair | SonarQube Cloud | `gate passed` lines in the log; [reactpractice2](https://sonarcloud.io/dashboard?id=big14way_reactpractice2&pullRequest=night-2026-12-22), [reactpractice](https://sonarcloud.io/dashboard?id=big14way_reactpractice&pullRequest=night-2026-12-22) |
| Quality gate passing on this repository's main branch | SonarQube Cloud automatic analysis | link above; 0 open issues |
| More than 6 hours unattended | Same Mac, nobody at the keyboard | `runs/night-2026-12-22/night-shift.log`: `start` at 04:10:30Z, `finished` at 11:22:50Z, no `watchdog` or `restart` line |
| Restart after `kill -9` without repeating finished work | Same Mac | [`runs/plug-2026-12-22-b`](runs/plug-2026-12-22-b/night-shift.log) with the kills in [`operator.log`](runs/plug-2026-12-22-b/operator.log): killed 25 seconds into Tirion's repair, the watchdog restarts the night and it goes straight back to the repair (no second install or build check, no second diagnosis); killed again between repositories, it picks up at the next one (`1 of 3 done`) |

**Not done / limits**

- JavaScript and TypeScript projects (npm, pnpm, Yarn, Bun) get a full check. Other stacks are checked only when a `package.json` script drives them.
- The first attempt at a long run ([`runs/census-2026-12-21`](runs/census-2026-12-21/morning-report.md)) stopped after 44 of 118 repositories because the disk filled. It also called one repository broken when the disk was the cause and lost two repositories from its count. The log is kept as it happened; the fixes are Tirion task 09.
- The 7-hour run's last re-check round hit a full disk and then a network drop, so its final count line reads "18 stopped working, 20 could not be checked" where the first pass had found 38 broken. Its `reactpractice` patch also contains the build output next to the real two-line fix. Both are fixed in Tirion task 10 and the log is kept as it happened.
- The first pull-the-plug test ([`runs/plug-2026-12-22`](runs/plug-2026-12-22/night-shift.log)) got only one of its two kills in, and I stopped it by hand at the end (`stopped by signal`) because it was waiting out the default six hours. The second test is the complete one.
- Repairs are not deterministic: Tirion fixed `reactpractice2` in the morning run, failed the fresh-clone check on the same repository in the first plug test, and fixed it again in the second.
- Of five repairs attempted that night, three were thrown away because the repaired branch still failed from a fresh clone. The token budget for the night (4 million input tokens) ran out after those five, so 31 broken repositories were diagnosed but not attempted.
- Coverage is not measured by SonarQube here (automatic analysis does not take coverage reports).
- A repair that needs a secret, a paid service or a product decision is reported, not attempted.

## How this meets the Night Shift brief

| Requirement | Where |
|---|---|
| Built with Tirion | Every file under `src/` and `test/` was written by Tirion from the task texts in [`prompts/`](prompts/), one commit per task (eleven so far); Tirion also makes every repair at run time |
| Agents run on Omega | `src/crew.ts` (workflow, checkpoints, tool journal), `src/diagnose.ts` (the Diagnoser agent) |
| SonarQube Cloud quality gate passing on main | https://sonarcloud.io/project/overview?id=big14way_doorknock |
| At least 6 hours unattended, timestamped log in `runs/` | [`runs/night-2026-12-22`](runs/night-2026-12-22/night-shift.log): 7 h 12 min |
| Pull-the-plug test | [`runs/plug-2026-12-22-b`](runs/plug-2026-12-22-b/night-shift.log): two `kill -9`, two `watchdog` lines, two `restart: picking up at …` lines, and the repair still ends verified and passed by SonarQube. The script that pulled the plug is [`pull-the-plug.sh`](runs/plug-2026-12-22-b/pull-the-plug.sh) |
| Public repo, licence, README | MIT, this file |

## Tools and who did what

- **Tirion 0.5** (model `glm-5p3` on Fireworks): wrote all the code and tests, and performs the repairs.
- **Omega** (`@future-agi/omega-core` 1.9): the crew workflow, its checkpoints and the Diagnoser agent.
- **SonarQube Cloud**: automatic analysis of this repository, and the gate on each repair through `@sonar/scan`.
- **Claude Code**: wrote the task prompts in `prompts/`, the configuration and this README, started the Tirion sessions and the runs, and reviewed the results. It did not write code under `src/` or `test/`.

## Licence

MIT. See [LICENSE](LICENSE).
