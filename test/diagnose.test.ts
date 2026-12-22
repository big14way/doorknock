import assert from "node:assert/strict";
import { test } from "node:test";
import { diagnose, type Ask, type DiagnoseInput } from "../src/diagnose.ts";

const INPUT: DiagnoseInput = {
  repo: "owner/name",
  command: "npm run test",
  exitCode: 1,
  head: "npm error code EUSAGE",
  tail: "AssertionError: expected 3 to equal 4",
  scripts: ["build", "test"],
  dependencies: ["typescript", "vitest"],
  model: "accounts/fireworks/models/glm-5p3"
};

const ANSWER = JSON.stringify({
  cause: "the test expects a value the code no longer returns",
  kind: "code",
  repairable: true,
  brief: "update the expected value in src/calc.test.ts"
});

const UNDIAGNOSED = { cause: "could not diagnose", kind: "checker", repairable: false, brief: "" };

const fakeAsk = (answer: string): { ask: Ask; prompts: string[] } => {
  const prompts: string[] = [];
  const ask: Ask = async (prompt) => {
    prompts.push(prompt);
    return answer;
  };
  return { ask, prompts };
};

test("a strict JSON answer is parsed into the diagnosis", async () => {
  const { ask } = fakeAsk(ANSWER);
  assert.deepEqual(await diagnose(INPUT, ask), JSON.parse(ANSWER));
});

test("a fenced JSON answer is tolerated", async () => {
  const { ask } = fakeAsk(`\`\`\`json\n${ANSWER}\n\`\`\``);
  assert.deepEqual(await diagnose(INPUT, ask), JSON.parse(ANSWER));
});

test("an answer that is not the one JSON object falls back to could not diagnose", async () => {
  const answers = [
    "The repository is broken.",
    `Sure! Here it is: ${ANSWER}`,
    `Text before \`\`\`json\n${ANSWER}\n\`\`\` and after`,
    JSON.stringify({ cause: "x", kind: "syntax", repairable: true, brief: "" }),
    JSON.stringify({ cause: "x", kind: "code", repairable: "true", brief: "" }),
    JSON.stringify({ cause: "x", kind: "code", repairable: true }),
    JSON.stringify({ cause: "x", kind: "code", repairable: true, brief: "", extra: 1 }),
    "[]",
    ""
  ];
  for (const answer of answers) {
    const { ask } = fakeAsk(answer);
    assert.deepEqual(await diagnose(INPUT, ask), UNDIAGNOSED, answer);
  }
});

test("a tail that shows the network is unreachable is diagnosed without the model", async () => {
  const tails = [
    "getaddrinfo ENOTFOUND registry.npmjs.org",
    "request timed out: ETIMEDOUT",
    "read ECONNRESET",
    "connect ECONNREFUSED 127.0.0.1:443",
    "getaddrinfo EAI_AGAIN registry.npmjs.org",
    "connect ENETUNREACH 10.0.0.1:443",
    "network timeout while fetching",
    "network is unreachable",
    "request to https://registry.npmjs.org/typescript failed, reason: connect ECONNREFUSED",
    "socket hang up",
    "fetch failed",
    "getaddrinfo registry.npmjs.org"
  ];
  for (const tail of tails) {
    const { ask, prompts } = fakeAsk(ANSWER);
    const diagnosis = await diagnose({ ...INPUT, tail }, ask);
    assert.equal(diagnosis.kind, "network", tail);
    assert.equal(diagnosis.repairable, false, tail);
    assert.deepEqual(prompts, [], "the model is never asked");
  }
});

test("an npm ci lockfile mismatch is diagnosed without the model, with the first Missing or Invalid line", async () => {
  const cases: [string, string][] = [
    [
      [
        "npm error code EUSAGE",
        "npm error `npm ci` can only install packages when your package.json and package-lock.json or npm-shrinkwrap.json are in sync. Please update your lock file with `npm install` before continuing.",
        "npm error Missing: left-pad@1.3.0 from lock file"
      ].join("\n"),
      "package-lock.json is out of sync with package.json (npm error Missing: left-pad@1.3.0 from lock file), so `npm ci` refuses to install."
    ],
    [
      [
        "npm error code EUSAGE",
        "npm error `npm ci` can only install packages when your package.json and package-lock.json or npm-shrinkwrap.json are in sync.",
        "npm error Invalid: lock file's @types/chai@5.2.3 does not satisfy @types/chai@4.3.20",
        "npm error Usage:",
        "npm error npm ci"
      ].join("\n"),
      "package-lock.json is out of sync with package.json (npm error Invalid: lock file's @types/chai@5.2.3 does not satisfy @types/chai@4.3.20), so `npm ci` refuses to install."
    ]
  ];
  for (const [tail, cause] of cases) {
    const { ask, prompts } = fakeAsk(ANSWER);
    const diagnosis = await diagnose({ ...INPUT, tail }, ask);
    assert.equal(diagnosis.kind, "lockfile", tail);
    assert.equal(diagnosis.cause, cause, tail);
    assert.equal(diagnosis.repairable, true, tail);
    assert.deepEqual(prompts, [], "the model is never asked");
  }
});

test("the npm lockfile detail is trimmed to 120 characters", async () => {
  const missing = `npm error Missing: ${"left-pad@".repeat(20)} from lock file`;
  const tail = "`npm ci` can only install packages when your package.json and package-lock.json are in sync\n" + missing;
  const { ask } = fakeAsk(ANSWER);
  const diagnosis = await diagnose({ ...INPUT, tail }, ask);

  assert.equal(
    diagnosis.cause,
    `package-lock.json is out of sync with package.json (${missing.trim().slice(0, 120)}), so \`npm ci\` refuses to install.`
  );
});

test("pnpm's and Yarn's frozen-lockfile refusals are diagnosed without the model too", async () => {
  const cases: [string, string][] = [
    [
      "ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with \"frozen-lockfile\" because pnpm-lock.yaml is not in sync with package.json",
      "pnpm-lock.yaml is out of sync with package.json, so pnpm's frozen install refuses to run."
    ],
    [
      "YN0028: The lockfile would have been modified by this install, which is explicitly forbidden",
      "yarn.lock is out of sync with package.json, so Yarn refuses to install because the lockfile would have been modified by this install, which is explicitly forbidden."
    ]
  ];
  for (const [tail, cause] of cases) {
    const { ask, prompts } = fakeAsk(ANSWER);
    const diagnosis = await diagnose({ ...INPUT, tail }, ask);
    assert.equal(diagnosis.kind, "lockfile", tail);
    assert.equal(diagnosis.cause, cause, tail);
    assert.equal(diagnosis.repairable, true, tail);
    assert.deepEqual(prompts, [], "the model is never asked");
  }
});

test("a Hardhat stack line that mentions hardhat-network is not a connection failure", async () => {
  const tail = [
    "1) src/chain.test.ts",
    "     Error: VM Exception while processing transaction",
    "     at HardhatNode.runTx (node_modules/hardhat/src/internal/hardhat-network/provider/provider.ts:18:5)"
  ].join("\n");
  const { ask, prompts } = fakeAsk(ANSWER);
  assert.deepEqual(await diagnose({ ...INPUT, tail }, ask), JSON.parse(ANSWER));
  assert.equal(prompts.length, 1, "the model is asked");
});

test("the bare word network alone is not a connection failure", async () => {
  const { ask, prompts } = fakeAsk(ANSWER);
  const diagnosis = await diagnose({ ...INPUT, tail: "network error while fetching" }, ask);
  assert.equal(prompts.length, 1, "the model is asked");
  assert.equal(diagnosis.kind, "code", "the model's answer is used");
});

test("the lockfile rule reads the head too, where npm prints the telling line first", async () => {
  const output = [
    "npm error code EUSAGE",
    "npm error `npm ci` can only install packages when your package.json and package-lock.json or npm-shrinkwrap.json are in sync.",
    "npm error Missing: left-pad@1.3.0 from lock file",
    ...[...Array(80).keys()].map((n) => `usage line ${n + 1}`)
  ].join("\n");
  const head = output.split("\n").slice(0, 20).join("\n");
  const tail = output.split("\n").slice(-60).join("\n");
  const { ask, prompts } = fakeAsk(ANSWER);

  const diagnosis = await diagnose({ ...INPUT, head, tail }, ask);

  assert.equal(diagnosis.kind, "lockfile");
  assert.equal(
    diagnosis.cause,
    "package-lock.json is out of sync with package.json (npm error Missing: left-pad@1.3.0 from lock file), so `npm ci` refuses to install."
  );
  assert.deepEqual(prompts, [], "the model is never asked, even though the tail holds only usage help");
});

test("a network mark in the head is diagnosed without the model too", async () => {
  const { ask, prompts } = fakeAsk(ANSWER);
  const diagnosis = await diagnose({ ...INPUT, head: "getaddrinfo ENOTFOUND registry.npmjs.org", tail: "usage help" }, ask);
  assert.equal(diagnosis.kind, "network");
  assert.deepEqual(prompts, [], "the model is never asked");
});

test("the model's prompt carries the head under its own heading", async () => {
  const { ask, prompts } = fakeAsk(ANSWER);
  await diagnose({ ...INPUT, head: "first line of the output" }, ask);
  const prompt = prompts[0];
  assert.ok(prompt.includes("The first 20 lines of its output:\nfirst line of the output"), "the head comes first");
  assert.ok(prompt.includes("The last 60 lines of its output:"), "the tail still follows");
});

test("the prompt carries the repository, the command, the exit code, the tail and package.json", async () => {
  const { ask, prompts } = fakeAsk(ANSWER);
  await diagnose(INPUT, ask);
  const prompt = prompts[0];
  for (const part of [INPUT.repo, INPUT.command, "exit code 1", INPUT.tail, "build, test", "typescript, vitest"]) {
    assert.ok(prompt.includes(part), part);
  }
});
