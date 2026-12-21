import { spawn } from "node:child_process";

/** What a spawned Tirion process reports back. */
export type TirionSpawnResult = {
  exitCode: number | null;
  output: string;
  timedOut: boolean;
  /** False when the binary could not be started at all. */
  started: boolean;
};

/** Starts the Tirion process; injectable so tests never run the real CLI. */
export type TirionSpawner = (request: {
  command: string;
  args: string[];
  cwd: string;
  timeoutMs: number;
  env?: Record<string, string>;
}) => Promise<TirionSpawnResult>;

/** Why a run went badly: killed by the timeout, never started or was not set up, stopped by a provider limit, or failed. */
export type TirionReason = "timeout" | "setup" | "limit" | "failed";

/** What `runTirion` reports about one headless Tirion run. */
export type TirionResult = {
  ok: boolean;
  exitCode: number | null;
  reason: TirionReason | null;
  output: string;
  seconds: number;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
};

const TOKENS_PATTERN = /(\d[\d,]*) input and ([\d,]+) output tokens/;
const COST_PATTERN = /\$([0-9]+(?:\.[0-9]+)?)/;
const LIMIT_PATTERN = /rate limit|429|usage limit|paused/i;
const SETUP_PATTERN = /no provider is configured/i;

/** Why the run ended the way it did: null when it succeeded. */
const reasonOf = (result: {
  exitCode: number | null;
  output: string;
  timedOut: boolean;
  started: boolean;
}): TirionReason | null => {
  if (result.timedOut) return "timeout";
  if (!result.started || SETUP_PATTERN.test(result.output)) return "setup";
  if (result.exitCode === 0) return null;
  return LIMIT_PATTERN.test(result.output) ? "limit" : "failed";
};

/** Spawn the Tirion CLI, collect its output and kill it on timeout. */
export const spawnTirion: TirionSpawner = ({ command, args, cwd, timeoutMs, env }) =>
  new Promise((resolve) => {
    const child = env === undefined ? spawn(command, args, { cwd }) : spawn(command, args, { cwd, env });
    let output = "";
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    const collect = (chunk: Buffer): void => {
      output += chunk.toString();
    };
    const finish = (exitCode: number | null, started: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode, output, timedOut, started });
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    child.once("error", (error) => {
      output += String(error);
      finish(null, false);
    });
    child.once("exit", () => finish(child.exitCode, true));
  });

/** The environment for a Tirion child: inherited, plus the provider profile when one is set. */
const tirionEnv = (providerProfile: string | undefined): Record<string, string> | undefined =>
  providerProfile === undefined
    ? undefined
    : { ...process.env, TIRION_BUILD_PROVIDER_PROFILE: providerProfile };

/** Run the Tirion CLI headlessly in `cwd` and summarize the outcome. */
export async function runTirion(request: {
  cwd: string;
  prompt: string;
  model: string;
  timeoutMs: number;
  /** Passed to the child as TIRION_BUILD_PROVIDER_PROFILE; the rest of the environment is inherited. */
  providerProfile?: string;
  exec?: TirionSpawner;
}): Promise<TirionResult> {
  const exec = request.exec ?? spawnTirion;
  const startedAt = Date.now();
  const result = await exec({
    command: process.env.TIRION_BIN ?? "tirion",
    args: tirionArgs(request.prompt, request.model),
    cwd: request.cwd,
    timeoutMs: request.timeoutMs,
    env: tirionEnv(request.providerProfile)
  });
  return {
    ok: !result.timedOut && result.exitCode === 0,
    exitCode: result.exitCode,
    reason: reasonOf(result),
    output: result.output,
    seconds: (Date.now() - startedAt) / 1_000,
    ...parseUsage(result.output)
  };
}

const tirionArgs = (prompt: string, model: string): string[] => [
  "--prompt", prompt,
  "--build-base-model", model,
  "--prompt-permission-mode", "auto-approve-ask",
  "--no-resume-picker"
];

/** Tirion's own last line, such as "tirion: completed in 8s · …". */
export const summaryLine = (output: string): string | null =>
  output.trim().split(/\r?\n/).findLast((line) => line.startsWith("tirion:")) ?? null;

const parseUsage = (output: string): Pick<TirionResult, "inputTokens" | "outputTokens" | "costUsd"> => {
  const line = summaryLine(output);
  const tokens = line === null ? null : TOKENS_PATTERN.exec(line);
  const cost = line === null ? null : COST_PATTERN.exec(line);
  return {
    inputTokens: tokens === null ? null : toNumber(tokens[1]),
    outputTokens: tokens === null ? null : toNumber(tokens[2]),
    costUsd: cost === null ? null : toNumber(cost[1])
  };
};

const toNumber = (text: string): number | null => {
  const value = Number(text.replaceAll(",", ""));
  return Number.isFinite(value) ? value : null;
};
