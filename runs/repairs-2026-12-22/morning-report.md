3 repositories knocked on: 0 still work, 3 stopped working, 0 have nothing to run, 0 could not be checked, 1 repaired, 0 refused by SonarQube.

## Repaired

- big14way/flareshield: package-lock.json is out of sync with package.json (npm error Invalid: lock file's @types/chai@5.2.3 does not satisfy @types/chai@4.3.20), so `npm ci` refuses to install. — [pull request](https://github.com/big14way/flareshield/pull/1) · SonarQube quality gate: passed (verdict: https://sonarcloud.io/api/qualitygates/project_status?projectKey=big14way_flareshield&pullRequest=repairs-2026-12-22, analysis: https://sonarcloud.io/dashboard?id=big14way_flareshield&pullRequest=repairs-2026-12-22)

## Refused by SonarQube

Nothing.

## Stopped working, needs you

- big14way/Localoracle: package-lock.json is out of sync with package.json (npm error Missing: @img/sharp-darwin-arm64@0.34.4 from lock file), so `npm ci` refuses to install. — the repair did not finish (no attempt produced a verified repair)
- big14way/AB: The tests use the Mocha lifecycle hook `before`, which is not defined when run under Jest (the configured test runner). — the repair did not pass the fresh-clone check (test failed)

## Went wrong tonight

- 19:43:11 — low disk (4.0 GB free): cleared this run's package caches

## The bill

- Tirion runs: 5
- Input tokens: 2737723
- Output tokens: 98004
- Cost: $1.35
- Cost per repair: $1.35
