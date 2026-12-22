Task 11. Before the first night that opens pull requests, make what Doorknock writes into another repository fit to be read there. Read only src/repair.ts, src/log.ts, src/night.ts and their tests.

Part A. No private paths leave the machine. Files: src/repair.ts, src/log.ts.
  The pull request body quotes the failing step's output, which can hold absolute paths of this machine (a webpack stack trace does). Everything Doorknock sends to GitHub (pull request title, pull request body, commit message) goes through `redactPaths` from src/log.ts first, and in the body the clone's own absolute folder is replaced by "." before that, so a line reads `./node_modules/webpack/...` and not the work folder's path. Add tests with a tail that contains the clone folder and the home folder.

Part B. Wording. File: src/repair.ts.
  - Commit message: "Fix <step> from a fresh clone" (step is install, build or test), then an empty line, then the diagnosis cause as the body. No "(attempt N)" and no tool name in it.
  - Pull request title: "Fix <step> from a fresh clone". The body keeps its sections; its closing line becomes "Opened by Doorknock, an overnight check that clones this repository fresh and runs install, build and test: https://github.com/big14way/doorknock".

Part C. File: src/night.ts.
  `--min-hours 0` is refused as a bad argument today. Accept 0 for --min-hours (it means no follow-up rounds); --limit still needs a positive number.

Rules: no secrets in any file or log, do not read any .env file, no README, keep functions short and cognitive complexity low (SonarQube checks this repository too), no regular expression that can backtrack badly, install nothing, do not change anything under runs/. Finish with `npm test` and `npm run typecheck`, fix what fails, then commit with the message "Keep private paths out of pull requests and reword what a repair says" (no trailers). End your reply with the test summary line and the commit id.
