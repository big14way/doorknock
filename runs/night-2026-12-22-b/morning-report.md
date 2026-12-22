118 repositories knocked on: 49 still work, 38 stopped working, 29 have nothing to run, 2 could not be checked, 1 repaired, 0 refused by SonarQube.

## Repaired

- big14way/raise3personal: yarn.lock is out of sync with package.json, so Yarn refuses to install because the lockfile would have been modified by this install, which is explicitly forbidden. — [pull request](https://github.com/big14way/raise3personal/pull/1) · SonarQube: passed (https://sonarcloud.io/dashboard?id=big14way_raise3personal&pullRequest=night-2026-12-22-b)

## Refused by SonarQube

Nothing.

## Stopped working, needs you

- big14way/JSXReactPractice1: The build script invokes react-scripts, but react-scripts is not installed because it is missing from the package's dependencies, so npm run build fails with command not found. — the repair did not finish (no attempt produced a verified repair)
- big14way/reactpractice2: The build script runs react-scripts, but react-scripts is not installed (command not found) and is not listed among the project's dependencies. — the repair did not finish (no attempt produced a verified repair)
- big14way/reactpractice: The build runs an old webpack/react-scripts version that uses a removed OpenSSL hash algorithm, and it fails under Node.js v26 (OpenSSL 3) with ERR_OSSL_EVP_UNSUPPORTED. — the repair did not finish (no attempt produced a verified repair)
- big14way/deFAI_sentinel: The dev dependency @rainbow-me/rainbowkit@1.3.7 declares a peer of viem ~0.3.19 || ^1.0.0, which conflicts with the project's viem@^2.23.11, so npm cannot resolve the tree. — the repair did not finish (no attempt produced a verified repair)
- big14way/cairo-counter: The repo's .yarnrc.yml pins yarn to .yarn/releases/yarn-3.2.3.cjs, but that release file is absent from the checkout, so yarn aborts at startup. — the repair did not finish (no attempt produced a verified repair)
- big14way/stackstats: The project requires @metamask/sdk@^0.33.0, which conflicts with @cartridge/controller@0.7.13's peer dependency of @metamask/sdk@^0.32.1. — the repair did not finish (no attempt produced a verified repair)
- big14way/VeriLuxe: The Next.js build failed because ESLint flagged two uses of the `any` type in src/components/modules/dapp/VerifyForm.tsx (lines 13 and 19) during the type/lint check. — not repaired: the night's Tirion budget was used up
- big14way/guestbook: The Next.js build fails while prerendering the home page because the app requires a Reown AppKit project ID (NEXT_PUBLIC_PROJECT_ID) that is not set in the environment. — not repaired: the night's Tirion budget was used up
- big14way/Localoracle: package-lock.json is out of sync with package.json (npm error Missing: @img/sharp-darwin-arm64@0.34.4 from lock file), so `npm ci` refuses to install. — not repaired: the night's Tirion budget was used up
- big14way/earnx_f: The production build fails because ESLint runs with CI=true treating warnings as errors, flagging many unused imports/variables, missing React Hook dependencies, and an anonymous default export across several files. — not repaired: the night's Tirion budget was used up
- big14way/avax: The root project's wagmi@^2.15.6 resolves @wagmi/core to 2.17.3, but @reown/appkit-adapter-wagmi@1.8.12 declares a peer dependency of @wagmi/core >=2.21.2, so npm cannot resolve the tree. — not repaired: the night's Tirion budget was used up
- big14way/africaproof: pnpm-lock.yaml is out of sync with package.json, so pnpm's frozen install refuses to run. — not repaired: the night's Tirion budget was used up
- big14way/AB: Tests written for Mocha use the 'before' hook, but the test script runs them with Jest, which requires 'beforeAll'. — not repaired: the night's Tirion budget was used up
- big14way/nftdrop: The Next.js build fails during prerendering because the required NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID environment variable is not set, and the app throws when the WalletConnect project ID is missing. — not repaired: the night's Tirion budget was used up
- big14way/orbitlaunch-forge: The build fails because the code imports "@wagmi/core/tempo", a subpath that the installed @wagmi/core version does not export. — not repaired: the night's Tirion budget was used up
- big14way/minter: package-lock.json is out of sync with package.json (npm error Missing: fastestsmallesttextencoderdecoder@1.0.22 from lock file), so `npm ci` refuses to install. — not repaired: the night's Tirion budget was used up
- big14way/defitokenswapper: jest.config.js uses CommonJS require but the package is configured as an ES module ("type": "module"), so Node refuses to load the config. — not repaired: the night's Tirion budget was used up
- big14way/flareshield: package-lock.json is out of sync with package.json (npm error Invalid: lock file's @types/chai@5.2.3 does not satisfy @types/chai@4.3.20), so `npm ci` refuses to install. — not repaired: the night's Tirion budget was used up
- big14way/remittance-splitter: Two helper-function tests fail because the contract's staticcall to the ERC20 token (allowance/balanceOf inside hasApproved/hasSufficientBalance) reverts with no return data, so the view functions throw 'function returned an unexpected amount of data'. — not repaired: the night's Tirion budget was used up
- big14way/Bastion: The Next.js build fails because the frontend imports '@/lib/contracts/addresses' and '@/lib/contracts/abis', but those modules do not exist in the repository (likely generated files that were never committed). — not repaired: the night's Tirion budget was used up
- big14way/Eventstacks: The Clarity contract 'event' fails to deploy (runtime error while interpreting it), so every test that calls it reports the contract does not exist. — not repaired: the night's Tirion budget was used up
- big14way/streamclarity: The test setup fails at collection time because the Clarinet.toml declares an epoch that the installed clarinet/clarinet-sdk version does not support, so Vitest reports an unhandled error and runs no tests. — not repaired: the night's Tirion budget was used up
- big14way/celsnake: The npm install was run under Node v26.8.1 while key dependencies (@selfxyz/common, @selfxyz/contracts) require Node >=22 <23, and the process died with signal-level exit code -1 instead of completing. — not repaired: the night's Tirion budget was used up
- big14way/crosschain-bridge: The chainhooks package's npm test script runs `node test.js`, but no test.js file exists in the chainhooks directory. — not repaired: the night's Tirion budget was used up
- big14way/yield-rescheduler: The package's npm test script runs `node test.js`, but no test.js file exists in the chainhooks package, so Node fails with MODULE_NOT_FOUND. — not repaired: the night's Tirion budget was used up
- big14way/verified-nft-marketplace: The package's npm test script runs `node test.js`, but no test.js file exists in the chainhooks directory, so the module cannot be found. — not repaired: the night's Tirion budget was used up
- big14way/Safe-token-launchpad: The chainhooks package's npm test script runs `node test.js`, but no test.js file exists in that package directory. — not repaired: the night's Tirion budget was used up
- big14way/social-tipping-platform: The CI build treats ESLint warnings as errors and fails on hook dependency, unused-variable, and mixed-operator lint violations across several React components. — not repaired: the night's Tirion budget was used up
- big14way/decentralized-escrow: The production build fails because CI=true makes react-scripts treat ESLint warnings as errors, and the components have many react-hooks/exhaustive-deps, no-unused-vars, no-mixed-operators and no-useless-escape violations. — not repaired: the night's Tirion budget was used up
- big14way/nft-rental-protocol: The production build fails because CI=true makes react-scripts treat ESLint warnings as errors, and the source has real lint violations (missing hook dependencies, unused variables, mixed operators, useless escapes) across many components. — not repaired: the night's Tirion budget was used up
- big14way/staking-rewards-platform: The build fails because react-scripts treats ESLint warnings as errors under CI, and the source has many lint violations such as missing hook dependencies, unused variables, useless escapes, and mixed operators. — not repaired: the night's Tirion budget was used up
- big14way/securedT: yarn.lock is out of sync with package.json, so Yarn refuses to install because the lockfile would have been modified by this install, which is explicitly forbidden. — not repaired: the night's Tirion budget was used up
- big14way/Earnxhedera: The install fails because @nomicfoundation/hardhat-ignition@0.15.11 requires @nomicfoundation/hardhat-verify@^2.0.1 while the pinned @nomicfoundation/hardhat-toolbox@3.0.0 pulls in hardhat-verify@^1.x, creating an unresolvable peer dependency conflict. — not repaired: the night's Tirion budget was used up
- big14way/afriflow: The build ran without installing dependencies first, so the backend's node_modules is missing and TypeScript cannot resolve any packages. — not repaired: the night's Tirion budget was used up
- big14way/accrue: The contracts build was killed (exit code -1) while forge auto-installed the forge-std and openzeppelin-contracts git submodules, whose clone from GitHub was crawling along at only 30-60 KiB/s and never finished. — not repaired: the night's Tirion budget was used up
- big14way/koya-booking: The test script runs tsx with --env-file=.env, but no .env file exists in the checkout, so node aborts before running the contract tests. — not repaired: the night's Tirion budget was used up
- big14way/tripsplit: The @agentvault/playwright tarball currently served by app.agentvault.io no longer matches the sha512 integrity hash pinned in the lockfile, so npm aborts with EINTEGRITY. — not repaired: the night's Tirion budget was used up

## Went wrong tonight

- 13:50:51 — low disk (4.0 GB free): cleared this run's package caches
- 14:19:47 — big14way/cicleusdc: the crew workflow for big14way/cicleusdc ended failed at step scout: gh repo clone big14way/cicleusdc .work/cicleusdc -- --depth 1 failed with exit code 1
- 14:33:08 — low disk (3.8 GB free): cleared this run's package caches
- 15:07:47 — low disk (3.6 GB free): cleared this run's package caches
- 15:57:12 — big14way/baseverse: the crew workflow for big14way/baseverse ended failed at step scout: gh repo clone big14way/baseverse .work/baseverse -- --depth 1 failed with exit code 1
- 15:57:26 — low disk (3.9 GB free): cleared this run's package caches
- 16:58:35 — low disk (4.0 GB free): cleared this run's package caches
- 17:07:03 — low disk (2.8 GB free): cleared this run's package caches
- 17:07:39 — low disk (3.0 GB free): cleared this run's package caches
- 17:08:51 — low disk (2.2 GB free): cleared this run's package caches
- 17:09:51 — low disk (3.0 GB free): cleared this run's package caches
- 17:10:36 — low disk (3.0 GB free): cleared this run's package caches
- 17:11:40 — low disk (3.0 GB free): cleared this run's package caches
- 17:13:27 — low disk (2.9 GB free): cleared this run's package caches
- 17:13:36 — low disk (3.1 GB free): cleared this run's package caches
- 17:13:42 — low disk (3.1 GB free): cleared this run's package caches
- 17:15:41 — low disk (2.8 GB free): cleared this run's package caches
- 17:16:12 — low disk (3.0 GB free): cleared this run's package caches
- 17:18:56 — low disk (2.9 GB free): cleared this run's package caches
- 17:19:02 — low disk (3.1 GB free): cleared this run's package caches
- 17:19:51 — low disk (2.7 GB free): cleared this run's package caches
- 17:20:59 — low disk (3.0 GB free): cleared this run's package caches
- 17:35:50 — big14way/accrue paused 5 minutes: network
- 17:44:53 — low disk (4.0 GB free): cleared this run's package caches
- 18:01:34 — low disk (3.9 GB free): cleared this run's package caches
- 18:29:14 — low disk (3.7 GB free): cleared this run's package caches
- 18:48:38 — low disk (3.9 GB free): cleared this run's package caches
- 18:57:22 — big14way/accrue: the crew workflow for big14way/accrue ended failed at step scout: gh repo clone big14way/accrue .work/accrue -- --depth 1 failed with exit code 1

## The bill

- Tirion runs: 14
- Input tokens: 6137460
- Output tokens: 275709
- Cost: $3.23
- Cost per repair: $3.23
