import assert from "node:assert/strict";
import { test } from "node:test";
import { diagnose, type Ask, type DiagnoseInput } from "../src/diagnose.ts";

const INPUT: DiagnoseInput = {
  repo: "owner/name",
  command: "npm run test",
  exitCode: 1,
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
    "getaddrinfo EAI_AGAIN registry.npmjs.org",
    "network error while fetching",
    "socket hang up",
    "fetch failed"
  ];
  for (const tail of tails) {
    const { ask, prompts } = fakeAsk(ANSWER);
    const diagnosis = await diagnose({ ...INPUT, tail }, ask);
    assert.equal(diagnosis.kind, "network", tail);
    assert.equal(diagnosis.repairable, false, tail);
    assert.deepEqual(prompts, [], "the model is never asked");
  }
});

test("the prompt carries the repository, the command, the exit code, the tail and package.json", async () => {
  const { ask, prompts } = fakeAsk(ANSWER);
  await diagnose(INPUT, ask);
  const prompt = prompts[0];
  for (const part of [INPUT.repo, INPUT.command, "exit code 1", INPUT.tail, "build, test", "typescript, vitest"]) {
    assert.ok(prompt.includes(part), part);
  }
});
