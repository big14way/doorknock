118 repositories knocked on: 51 still work, 18 stopped working, 29 have nothing to run, 20 could not be checked, 2 repaired, 0 refused by SonarQube.

## Repaired

- big14way/reactpractice2: The build step ran `npm run build` without installing dependencies first, so `react-scripts` is missing from node_modules. — patch `runs/night-2026-12-22/repos/reactpractice2/fix.patch` · SonarQube: passed (https://sonarcloud.io/dashboard?id=big14way_reactpractice2&pullRequest=night-2026-12-22)
- big14way/reactpractice: The build uses an old webpack/react-scripts that calls OpenSSL's MD4 hash, which the OpenSSL 3 in Node.js v26 no longer supports, causing ERR_OSSL_EVP_UNSUPPORTED. — patch `runs/night-2026-12-22/repos/reactpractice/fix.patch` · SonarQube: passed (https://sonarcloud.io/dashboard?id=big14way_reactpractice&pullRequest=night-2026-12-22)

## Refused by SonarQube

Nothing.

## Stopped working, needs you

- big14way/JSXReactPractice1: The build script runs react-scripts, but react-scripts is not listed among the dependencies and was never installed, so the command is missing at build time. — the repair did not finish (no attempt produced a verified repair)
- big14way/deFAI_sentinel: The dev dependency @rainbow-me/rainbowkit@1.3.7 requires viem ^1.0.0 while the root project and @reown/appkit-adapter-wagmi require viem 2.23.11, so npm cannot resolve the peer dependency tree. — the repair did not finish (no attempt produced a verified repair)
- big14way/cairo-counter: The repo's .yarnrc.yml pins Yarn via yarn-path to .yarn/releases/yarn-3.2.3.cjs, but that release file was not present in the checkout, so Yarn aborts before installing anything. — the repair did not finish (no attempt produced a verified repair)
- big14way/stackstats: The root project requires @metamask/sdk@^0.33.0 but @cartridge/controller@0.7.13 (pulled in via @cartridge/connector) has a peer dependency of @metamask/sdk@^0.32.1, which npm cannot resolve. — not repaired: the night's Tirion budget was used up
- big14way/raise3personal: yarn.lock is out of sync with package.json, so Yarn refuses to install because the lockfile would have been modified by this install, which is explicitly forbidden. — not repaired: the night's Tirion budget was used up
- big14way/cicleusdc: yarn.lock is out of sync with package.json, so Yarn refuses to install because the lockfile would have been modified by this install, which is explicitly forbidden. — not repaired: the night's Tirion budget was used up
- big14way/VeriLuxe: The Next.js build fails its ESLint check because src/components/modules/dapp/VerifyForm.tsx uses the `any` type at lines 13 and 19, violating @typescript-eslint/no-explicit-any. — not repaired: the night's Tirion budget was used up
- big14way/guestbook: The Next.js build fails while prerendering the root page because the required NEXT_PUBLIC_PROJECT_ID environment variable is not set. — not repaired: the night's Tirion budget was used up
- big14way/Localoracle: The npm ci invocation used an unsupported option, so npm rejected the command and printed its usage help instead of installing. — not repaired: the night's Tirion budget was used up
- big14way/avax: npm cannot resolve peer dependencies because @reown/appkit-adapter-wagmi@1.8.12 requires @wagmi/core >=2.21.2 while the installed wagmi 2.15.6 chain provides @wagmi/core 2.17.3. — not repaired: the night's Tirion budget was used up
- big14way/africaproof: pnpm-lock.yaml is out of sync with package.json, so pnpm's frozen install refuses to run. — not repaired: the night's Tirion budget was used up
- big14way/AB: The test files use Mocha-style hooks (before/after) but the repository's test script runs Jest, where those globals do not exist. — not repaired: the night's Tirion budget was used up
- big14way/orbitlaunch-forge: The build fails because the code imports a non-existent subpath "@wagmi/core/tempo", which is not an exported specifier in the installed @wagmi/core package. — not repaired: the night's Tirion budget was used up
- big14way/minter: npm ci was invoked but package-lock.json is missing or out of sync with package.json, so npm printed the ci usage/help error and exited 1. — not repaired: the night's Tirion budget was used up
- big14way/flareshield: The overnight check invoked npm ci with invalid or misused options, so npm rejected the invocation and printed the command's usage help instead of installing anything. — not repaired: the night's Tirion budget was used up
- big14way/remittance-splitter: The contract's hasApproved/hasSufficientBalance helper functions revert because a low-level token call returns no data (likely a missing return statement or unchecked staticcall result in RemittanceSplitter.sol around lines 131-140), causing two tests to fail. — not repaired: the night's Tirion budget was used up

## Went wrong tonight

- 05:48:20 — low disk (2.6 GB free): cleared this run's package caches
- 06:45:56 — low disk (3.3 GB free): cleared this run's package caches
- 06:55:01 — low disk (3.6 GB free): cleared this run's package caches
- 07:09:34 — low disk (3.9 GB free): cleared this run's package caches
- 10:25:20 — big14way/earnx_f: ENOSPC: no space left on device, mkdir '~/Developer/doorknock-run/.state/workflow-runs.json.lock.28993.827217f0-5867-476d-b5ab-c61edf7856a1.stage'
- 10:54:11 — big14way/defitokenswapper: ENOSPC: no space left on device, mkdir '~/Developer/doorknock-run/.state/workflow-runs.json.lock.28993.5724cf79-6900-4cf2-9266-c40355c429f5.stage'
- 11:06:03 — big14way/baseverse: the crew workflow for big14way/baseverse ended failed at step scout: gh repo clone big14way/baseverse .work/baseverse -- --depth 1 failed with exit code 1
- 11:15:16 — big14way/Bastion: the crew workflow for big14way/Bastion ended failed at step scout: gh repo clone big14way/Bastion .work/Bastion -- --depth 1 failed with exit code 1
- 11:15:46 — big14way/Eventstacks: the crew workflow for big14way/Eventstacks ended failed at step scout: gh repo clone big14way/Eventstacks .work/Eventstacks -- --depth 1 failed with exit code 1
- 11:16:16 — big14way/streamclarity: the crew workflow for big14way/streamclarity ended failed at step scout: gh repo clone big14way/streamclarity .work/streamclarity -- --depth 1 failed with exit code 1
- 11:16:47 — big14way/crosschain-bridge: the crew workflow for big14way/crosschain-bridge ended failed at step scout: gh repo clone big14way/crosschain-bridge .work/crosschain-bridge -- --depth 1 failed with exit code 1
- 11:17:17 — big14way/yield-rescheduler: the crew workflow for big14way/yield-rescheduler ended failed at step scout: gh repo clone big14way/yield-rescheduler .work/yield-rescheduler -- --depth 1 failed with exit code 1
- 11:17:47 — big14way/verified-nft-marketplace: the crew workflow for big14way/verified-nft-marketplace ended failed at step scout: gh repo clone big14way/verified-nft-marketplace .work/verified-nft-marketplace -- --depth 1 failed with exit code 1
- 11:18:17 — big14way/Safe-token-launchpad: the crew workflow for big14way/Safe-token-launchpad ended failed at step scout: gh repo clone big14way/Safe-token-launchpad .work/Safe-token-launchpad -- --depth 1 failed with exit code 1
- 11:18:48 — big14way/social-tipping-platform: the crew workflow for big14way/social-tipping-platform ended failed at step scout: gh repo clone big14way/social-tipping-platform .work/social-tipping-platform -- --depth 1 failed with exit code 1
- 11:19:18 — big14way/decentralized-escrow: the crew workflow for big14way/decentralized-escrow ended failed at step scout: gh repo clone big14way/decentralized-escrow .work/decentralized-escrow -- --depth 1 failed with exit code 1
- 11:19:48 — big14way/nft-rental-protocol: the crew workflow for big14way/nft-rental-protocol ended failed at step scout: gh repo clone big14way/nft-rental-protocol .work/nft-rental-protocol -- --depth 1 failed with exit code 1
- 11:20:18 — big14way/staking-rewards-platform: the crew workflow for big14way/staking-rewards-platform ended failed at step scout: gh repo clone big14way/staking-rewards-platform .work/staking-rewards-platform -- --depth 1 failed with exit code 1
- 11:20:49 — big14way/securedT: the crew workflow for big14way/securedT ended failed at step scout: gh repo clone big14way/securedT .work/securedT -- --depth 1 failed with exit code 1
- 11:21:19 — big14way/Earnxhedera: the crew workflow for big14way/Earnxhedera ended failed at step scout: gh repo clone big14way/Earnxhedera .work/Earnxhedera -- --depth 1 failed with exit code 1
- 11:21:49 — big14way/afriflow: the crew workflow for big14way/afriflow ended failed at step scout: gh repo clone big14way/afriflow .work/afriflow -- --depth 1 failed with exit code 1
- 11:22:20 — big14way/koya-booking: the crew workflow for big14way/koya-booking ended failed at step scout: gh repo clone big14way/koya-booking .work/koya-booking -- --depth 1 failed with exit code 1
- 11:22:50 — big14way/tripsplit: the crew workflow for big14way/tripsplit ended failed at step scout: gh repo clone big14way/tripsplit .work/tripsplit -- --depth 1 failed with exit code 1

## The bill

- Tirion runs: 9
- Input tokens: 4332560
- Output tokens: 137895
- Cost: $1.91
- Cost per repair: $0.96
