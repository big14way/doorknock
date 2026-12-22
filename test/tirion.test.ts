import assert from "node:assert/strict";
import { test } from "node:test";
import { cacheEnv } from "../src/childenv.ts";
import { runTirion, summaryLine, type TirionSpawner } from "../src/tirion.ts";

const LAST_LINE =
  "tirion: completed in 8s · 1 tool call · 1 file · accounts/fireworks/models/glm · " +
  "18,939 input and 56 output tokens · $0.02 · session sess_x";

type SpawnRequest = { command: string; args: string[]; cwd: string; timeoutMs: number; env?: Record<string, string> };

const seen: SpawnRequest[] = [];

const fakeSpawner =
  (result: { exitCode: number | null; output: string; timedOut?: boolean; started?: boolean }): TirionSpawner =>
  async (request) => {
    seen.push(request);
    return {
      exitCode: result.exitCode,
      output: result.output,
      timedOut: result.timedOut ?? false,
      started: result.started ?? true
    };
  };

test("parses tokens, cost and success from the last tirion line", async () => {
  const result = await runTirion({
    cwd: "/tmp/checkout",
    prompt: "fix the failing test",
    model: "accounts/fireworks/models/glm",
    timeoutMs: 5_000,
    exec: fakeSpawner({ exitCode: 0, output: `working...\n${LAST_LINE}\n` })
  });

  assert.equal(result.ok, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.inputTokens, 18_939);
  assert.equal(result.outputTokens, 56);
  assert.equal(result.costUsd, 0.02);
  assert.ok(result.seconds >= 0);
  assert.equal(seen[0].command, "tirion", "the binary defaults to tirion");
  assert.equal(seen[0].cwd, "/tmp/checkout");
  assert.equal(seen[0].timeoutMs, 5_000);
  assert.deepEqual(seen[0].args, [
    "--prompt", "fix the failing test",
    "--build-base-model", "accounts/fireworks/models/glm",
    "--prompt-permission-mode", "auto-approve-ask",
    "--no-resume-picker"
  ]);
});

test("a configured model-request cap is passed to the CLI as --max-model-requests", async () => {
  await runTirion({
    cwd: "/tmp/checkout",
    prompt: "p",
    model: "glm",
    timeoutMs: 1_000,
    maxModelRequests: 25,
    exec: fakeSpawner({ exitCode: 0, output: LAST_LINE })
  });
  assert.deepEqual(seen.at(-1)?.args.slice(-2), ["--max-model-requests", "25"]);
});

test("a timeout is reported as not ok", async () => {
  const result = await runTirion({
    cwd: "/tmp/checkout",
    prompt: "fix the failing test",
    model: "glm",
    timeoutMs: 10,
    exec: fakeSpawner({ exitCode: null, output: "stuck halfway", timedOut: true })
  });

  assert.equal(result.ok, false);
  assert.equal(result.exitCode, null);
  assert.equal(result.inputTokens, null);
  assert.equal(result.outputTokens, null);
  assert.equal(result.costUsd, null);
});

test("the binary path comes from TIRION_BIN", async () => {
  process.env.TIRION_BIN = "/custom/path/tirion";
  try {
    await runTirion({
      cwd: "/tmp/checkout",
      prompt: "p",
      model: "glm",
      timeoutMs: 1_000,
      exec: fakeSpawner({ exitCode: 0, output: LAST_LINE })
    });
    assert.equal(seen.at(-1)?.command, "/custom/path/tirion");
  } finally {
    delete process.env.TIRION_BIN;
  }
});

test("the reason is null when the run succeeds", async () => {
  const result = await runTirion({
    cwd: "/tmp/checkout",
    prompt: "fix the failing test",
    model: "glm",
    timeoutMs: 1_000,
    exec: fakeSpawner({ exitCode: 0, output: LAST_LINE })
  });
  assert.equal(result.reason, null);
});

test("the reason is timeout when the run was killed", async () => {
  const result = await runTirion({
    cwd: "/tmp/checkout",
    prompt: "fix the failing test",
    model: "glm",
    timeoutMs: 10,
    exec: fakeSpawner({ exitCode: null, output: "stuck halfway", timedOut: true })
  });
  assert.equal(result.reason, "timeout");
});

test("the reason is limit when the output says the provider paused or rate-limited", async () => {
  const outputs = [
    "error: rate limit exceeded, retry later",
    "HTTP 429 too many requests",
    "usage limit reached for today",
    "the run was paused by the provider"
  ];
  for (const output of outputs) {
    const result = await runTirion({
      cwd: "/tmp/checkout",
      prompt: "fix the failing test",
      model: "glm",
      timeoutMs: 1_000,
      exec: fakeSpawner({ exitCode: 1, output })
    });
    assert.equal(result.reason, "limit", output);
  }
});

test("the reason is failed for any other non-zero exit", async () => {
  const result = await runTirion({
    cwd: "/tmp/checkout",
    prompt: "fix the failing test",
    model: "glm",
    timeoutMs: 1_000,
    exec: fakeSpawner({ exitCode: 2, output: "the tool crashed" })
  });
  assert.equal(result.reason, "failed");
});

test("the reason is setup when no provider is configured", async () => {
  const result = await runTirion({
    cwd: "/tmp/checkout",
    prompt: "fix the failing test",
    model: "glm",
    timeoutMs: 1_000,
    exec: fakeSpawner({ exitCode: 1, output: "error: no provider is configured" })
  });
  assert.equal(result.reason, "setup");
  assert.equal(result.ok, false);
});

test("the reason is setup when the binary cannot be started", async () => {
  const result = await runTirion({
    cwd: "/tmp/checkout",
    prompt: "fix the failing test",
    model: "glm",
    timeoutMs: 1_000,
    exec: fakeSpawner({ exitCode: null, output: "Error: spawn tirion ENOENT", started: false })
  });
  assert.equal(result.reason, "setup");
});

test("a configured provider profile reaches the child as TIRION_BUILD_PROVIDER_PROFILE", async () => {
  await runTirion({
    cwd: "/tmp/checkout",
    prompt: "p",
    model: "glm",
    timeoutMs: 1_000,
    providerProfile: "fireworks",
    exec: fakeSpawner({ exitCode: 0, output: LAST_LINE })
  });
  const env = seen.at(-1)?.env;
  assert.equal(env?.TIRION_BUILD_PROVIDER_PROFILE, "fireworks");
  assert.equal(env?.PATH, process.env.PATH, "the rest of the environment is inherited");
});

test("the SonarQube and GitHub tokens never reach the Tirion child", async () => {
  process.env.SONAR_TOKEN = "not-for-the-child";
  process.env.GH_TOKEN = "not-for-the-child-either";
  process.env.GITHUB_TOKEN = "nor-this-one";
  try {
    await runTirion({
      cwd: "/tmp/checkout",
      prompt: "p",
      model: "glm",
      timeoutMs: 1_000,
      providerProfile: "fireworks",
      workDir: "/tmp/doorknock-night-work",
      exec: fakeSpawner({ exitCode: 0, output: LAST_LINE })
    });
    const env = seen.at(-1)?.env;
    assert.ok(env, "the environment is passed on explicitly");
    for (const key of ["SONAR_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"]) {
      assert.equal(key in env, false, `${key} is left out`);
    }
    assert.equal(env.PATH, process.env.PATH, "the rest of the environment is inherited");
  } finally {
    delete process.env.SONAR_TOKEN;
    delete process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;
  }
});

test("a workDir points every package cache at the work folder, over the inherited environment", async () => {
  const work = "/tmp/doorknock-night-work";
  await runTirion({
    cwd: "/tmp/checkout",
    prompt: "p",
    model: "glm",
    timeoutMs: 1_000,
    workDir: work,
    exec: fakeSpawner({ exitCode: 0, output: LAST_LINE })
  });
  const env = seen.at(-1)?.env;
  assert.ok(env, "the environment is passed on explicitly");
  for (const [key, value] of Object.entries(cacheEnv(work))) {
    assert.equal(env[key], value, key);
  }
  assert.equal(env.PATH, process.env.PATH, "the rest of the environment is inherited");
});

test("without a provider profile the environment is inherited, still without the tokens", async () => {
  process.env.SONAR_TOKEN = "not-for-the-child";
  try {
    await runTirion({
      cwd: "/tmp/checkout",
      prompt: "p",
      model: "glm",
      timeoutMs: 1_000,
      exec: fakeSpawner({ exitCode: 0, output: LAST_LINE })
    });
    const env = seen.at(-1)?.env;
    assert.ok(env, "the environment is always explicit");
    assert.equal(env.PATH, process.env.PATH, "the rest of the environment is inherited");
    assert.equal("SONAR_TOKEN" in env, false, "the token is left out");
  } finally {
    delete process.env.SONAR_TOKEN;
  }
});

test("the summary line is the last tirion line, and usage falls back to null without one", async () => {
  assert.equal(summaryLine(`noise\n${LAST_LINE}`), LAST_LINE);
  const result = await runTirion({
    cwd: "/tmp/checkout",
    prompt: "p",
    model: "glm",
    timeoutMs: 1_000,
    exec: fakeSpawner({ exitCode: 1, output: "tirion: failed without a summary" })
  });
  assert.equal(result.ok, false);
  assert.equal(result.inputTokens, null);
  assert.equal(result.costUsd, null);
});
