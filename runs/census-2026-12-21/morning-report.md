44 repositories knocked on: 10 still work, 24 stopped working, 10 have nothing to run, 0 could not be checked.

## Repaired

- big14way/JSXReactPractice1: The build script invokes react-scripts, but the dependencies were never installed, so the react-scripts binary is missing from node_modules. — patch `runs/census-2026-12-21/repos/JSXReactPractice1/fix.patch`

## Stopped working, needs you

- big14way/reactpractice2: The build script runs react-scripts, but node_modules was never installed, so the react-scripts binary is missing. — not repaired: the night's Tirion budget was used up
- big14way/reactpractice: The build ran under Node.js 26, whose OpenSSL 3 disabled the legacy MD4 hash that this react-scripts/webpack version uses, causing ERR_OSSL_EVP_UNSUPPORTED. — not repaired: the night's Tirion budget was used up
- big14way/deFAI_sentinel: npm cannot install because @rainbow-me/rainbowkit@1.3.7 requires viem 0.3.x or 1.x while the project pins viem@^2.23.11, producing an unresolvable peer dependency conflict. — not repaired: the night's Tirion budget was used up
- big14way/cairo-counter: The repo's .yarnrc.yml sets yarn-path to .yarn/releases/yarn-3.2.3.cjs, but that bundled Yarn release file is missing from the checkout. — not repaired: the night's Tirion budget was used up
- big14way/stackstats: The root project requires @metamask/sdk@^0.33.0 but @cartridge/controller@0.7.13 declares a peer dependency of @metamask/sdk@^0.32.1, so npm cannot resolve the tree. — not repaired: the night's Tirion budget was used up
- big14way/raise3personal: The frozen/immutable install failed because yarn.lock is out of sync with package.json, so the resolution step wanted to rewrite the lockfile. — not repaired: the night's Tirion budget was used up
- big14way/cicleusdc: The install ran in immutable mode but the lockfile is out of sync with package.json, so Yarn refused because the lockfile would have been modified (it also auto-migrated the project to Yarn 4.18.1). — not repaired: the night's Tirion budget was used up
- big14way/VeriLuxe: The Next.js build failed during lint/type checking because VerifyForm.tsx uses the `any` type in two places, violating the @typescript-eslint/no-explicit-any rule. — not repaired: the night's Tirion budget was used up
- big14way/guestbook: The Next.js build fails while prerendering because the wallet (Reown/AppKit) project ID environment variable NEXT_PUBLIC_PROJECT_ID is not set. — not repaired: the night's Tirion budget was used up
- big14way/Localoracle: The step ran `npm ci` with an option npm does not recognize, so npm printed its usage help and exited 1 instead of installing anything. — not repaired: the night's Tirion budget was used up
- big14way/earnx_f: The lint step fails because the code contains many unused imports/variables, missing React hook dependency arrays, and an anonymous default export. — not repaired: the night's Tirion budget was used up
- big14way/avax: npm cannot resolve the dependency tree because @reown/appkit-adapter-wagmi@1.8.12 requires @wagmi/core >=2.21.2 while the project's wagmi@2.15.6 pins @wagmi/core@2.17.3. — not repaired: the night's Tirion budget was used up
- big14way/africaproof: pnpm-lock.yaml is out of sync with package.json because 70 dependencies were added to package.json without updating the lockfile, and CI's frozen-lockfile mode refuses to install. — not repaired: the night's Tirion budget was used up
- big14way/AB: The test files use Mocha-style lifecycle hooks (`before`) which Jest does not define, so both suites fail before any test runs. — not repaired: the night's Tirion budget was used up
- big14way/nftdrop: The Next.js build fails during prerendering because the WalletConnect project ID environment variable NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID is not set. — not repaired: the night's Tirion budget was used up
- big14way/orbitlaunch-forge: The build fails because the code imports "@wagmi/core/tempo", but the installed @wagmi/core version does not export that subpath, so Vite/Rollup cannot resolve it. — not repaired: the night's Tirion budget was used up
- big14way/minter: The npm ci command was invoked with an option it does not accept, so npm printed its usage help and exited 1. — not repaired: the night's Tirion budget was used up
- big14way/defitokenswapper: jest.config.js uses CommonJS require but package.json declares "type": "module", so Node treats the config as an ES module and the require call fails. — not repaired: the night's Tirion budget was used up
- big14way/flareshield: The step ran `npm ci`, which fails with a usage error because the repository has no package-lock.json (or an incompatible one) for npm to install from. — not repaired: the night's Tirion budget was used up
- big14way/remittance-splitter: Two helper view functions hasApproved and hasSufficientBalance revert with 'function returned an unexpected amount of data', indicating their return data does not match the ABI the tests call. — not repaired: the night's Tirion budget was used up
- big14way/Bastion: The Next.js build fails because frontend code imports '@/lib/contracts/addresses' and '@/lib/contracts/abis', but those modules do not exist in the repository. — not repaired: the night's Tirion budget was used up
- big14way/Eventstacks: All tests fail because the tests call a contract named 'event' that was never deployed to the simulated chain, so every contract call reports 'Contract ST1PQHQKV0RJXZFY1DGX8MNSNYVE3VGZJSRTPGZGM.event does not exist'. — not repaired: the night's Tirion budget was used up
- big14way/celsnake: The npm install failed because the machine's disk was full (ENOSPC) while extracting packages into node_modules. — not repaired: the night's Tirion budget was used up

## Went wrong tonight

- 20:29:11 — picking up at DataTrained-practiced-project (0 of 118 done)
- 21:53:22 — big14way/baseverse: the crew workflow for big14way/baseverse ended failed
- 22:07:28 — big14way/streamclarity: the crew workflow for big14way/streamclarity ended failed

## The bill

- Tirion runs: 1
- Input tokens: 2243370
- Output tokens: 31031
- Cost: $0.79
- Cost per repair: $0.79
