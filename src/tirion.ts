import { spawn } from "node:child_process";
import { cacheEnv } from "./childenv.ts";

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

const INPUT_AND = " input and ";
const OUTPUT_TOKENS = " output tokens";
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

/** This project's tokens: never handed to a Tirion child, whose commands run inside a target repository. */
const SECRET_KEYS = ["SONAR_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"];

/** The environment for a Tirion child: the inherited environment without this project's tokens, plus the provider profile and the work folder's caches. Always explicit, so the tokens are left out on every path. */
const tirionEnv = (
  providerProfile: string | undefined,
  workDir: string | undefined
): Record<string, string> => ({
  ...inheritedEnv(),
  ...cacheEnvOf(workDir),
  ...profileEnv(providerProfile)
});

/** The inherited environment, without its undefined values and without this project's tokens, as one plain string record. */
export const inheritedEnv = (): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !SECRET_KEYS.includes(key)) env[key] = value;
  }
  return env;
};

const cacheEnvOf = (workDir: string | undefined): Record<string, string> =>
  workDir === undefined ? {} : cacheEnv(workDir);

const profileEnv = (providerProfile: string | undefined): Record<string, string> =>
  providerProfile === undefined ? {} : { TIRION_BUILD_PROVIDER_PROFILE: providerProfile };

/** Run the Tirion CLI headlessly in `cwd` and summarize the outcome. */
export async function runTirion(request: {
  cwd: string;
  prompt: string;
  model: string;
  timeoutMs: number;
  /** Passed to the child as TIRION_BUILD_PROVIDER_PROFILE; the rest of the environment is inherited. */
  providerProfile?: string;
  /** The work folder whose .cache holds this run's package caches for the child. */
  workDir?: string;
  /** The night's cap on Tirion's model requests; passed to the CLI as --max-model-requests. */
  maxModelRequests?: number;
  exec?: TirionSpawner;
}): Promise<TirionResult> {
  const exec = request.exec ?? spawnTirion;
  const startedAt = Date.now();
  const result = await exec({
    command: process.env.TIRION_BIN ?? "tirion",
    args: tirionArgs(request.prompt, request.model, request.maxModelRequests),
    cwd: request.cwd,
    timeoutMs: request.timeoutMs,
    env: tirionEnv(request.providerProfile, request.workDir)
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

const tirionArgs = (prompt: string, model: string, maxModelRequests?: number): string[] => [
  "--prompt", prompt,
  "--build-base-model", model,
  "--prompt-permission-mode", "auto-approve-ask",
  "--no-resume-picker",
  ...(maxModelRequests === undefined ? [] : ["--max-model-requests", String(maxModelRequests)])
];

/** Tirion's own last line, such as "tirion: completed in 8s · …". */
export const summaryLine = (output: string): string | null =>
  output.trim().split(/\r?\n/).findLast((line) => line.startsWith("tirion:")) ?? null;

const parseUsage = (output: string): Pick<TirionResult, "inputTokens" | "outputTokens" | "costUsd"> => {
  const line = summaryLine(output);
  const cost = line === null ? null : COST_PATTERN.exec(line);
  return {
    ...tokensOf(line),
    costUsd: cost === null ? null : toNumber(cost[1])
  };
};

const NO_TOKENS = { inputTokens: null, outputTokens: null };

/** The token counts of the summary line, read as plain text: no backtracking. */
const tokensOf = (line: string | null): { inputTokens: number | null; outputTokens: number | null } => {
  if (line === null) return NO_TOKENS;
  const at = line.indexOf(INPUT_AND);
  const end = at < 0 ? -1 : line.indexOf(OUTPUT_TOKENS, at + INPUT_AND.length);
  if (end < 0) return NO_TOKENS;
  const inputTokens = numberEndingAt(line, at);
  const outputTokens = numberText(line.slice(at + INPUT_AND.length, end));
  return inputTokens === null || outputTokens === null ? NO_TOKENS : { inputTokens, outputTokens };
};

/** The comma-separated number that ends at `end`, or null when there is none. */
const numberEndingAt = (text: string, end: number): number | null => {
  let start = end;
  while (start > 0 && isDigitOrComma(text.charAt(start - 1))) start -= 1;
  return numberText(text.slice(start, end));
};

/** One comma-separated number as a number: null unless it starts with a digit and holds nothing else. */
const numberText = (text: string): number | null =>
  text.length > 0 && isDigit(text.charAt(0)) && [...text].every(isDigitOrComma) ? toNumber(text) : null;

const isDigit = (ch: string): boolean => ch >= "0" && ch <= "9";
const isDigitOrComma = (ch: string): boolean => isDigit(ch) || ch === ",";

const toNumber = (text: string): number | null => {
  const value = Number(text.replaceAll(",", ""));
  return Number.isFinite(value) ? value : null;
};
