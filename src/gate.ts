import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand, type CommandRunner } from "./github.ts";
import { openSonar, sonarHost, type SonarClient, type SonarCondition, type SonarFetch, type SonarIssue } from "./sonar.ts";
import { inheritedEnv } from "./tirion.ts";

const SCAN_MS = 10 * 60_000;
const POLL_MS = 5_000;
/** 4 minutes of polling, one attempt every 5 seconds. */
const POLL_ATTEMPTS = 48;
const DONE_TASK = "SUCCESS";
const FAILED_TASKS = ["FAILED", "CANCELED"];
const EXCLUSIONS = "**/node_modules/**,**/dist/**,**/build/**,**/.next/**,**/coverage/**";
const TASK_ID = /api\/ce\/task\?id=([A-Za-z0-9._-]+)/;

/** What a gate is asked about: the repository, its clone, the branch, and the pull request key. */
export type GateInput = {
  repo: string;
  dir: string;
  branch: string;
  baseSha: string;
  defaultBranch: string;
  pullRequestKey: string;
};

/** One quality gate condition that failed: what it measured and what it needed. */
export type GateCondition = {
  metricKey: string;
  actualValue?: string;
  errorThreshold?: string;
};

/** One issue SonarQube reported on the pull request. */
export type GateIssue = { rule: string; file: string; line: number; message: string };

/** One gate run's verdict. */
export type GateResult = {
  ok: boolean;
  status: "passed" | "failed" | "unavailable" | "not-configured";
  detail: string;
  url: string;
  /** The API's verdict, which shows on every plan, unlike the analysis page. */
  verdictUrl: string;
  conditions: GateCondition[];
  issues: GateIssue[];
};

/** A quality gate run after a verified repair. */
export type Gate = (input: GateInput) => Promise<GateResult>;

/** The gate used when none is configured: everything passes. */
export const noGate: Gate = async () =>
  gateResult({ ok: true, status: "not-configured", detail: "no gate is configured for this run" });

/** The one line the report and the pull request end with: the verdict, and its links when there are any. */
export const gateLine = (gate: GateResult): string =>
  gate.url === "" ? `SonarQube: ${plainStatus(gate.status)}` : linkedGateLine(gate);

/** The status as a plain word: "not configured" for a gate that was never set up. */
const plainStatus = (status: GateResult["status"]): string =>
  status === "not-configured" ? "not configured" : status;

/** The line for a real verdict, with both links: the free plan's web page says "Not analyzed". */
const linkedGateLine = (gate: GateResult): string => {
  const verdict = gate.status === "failed" ? "refused" : gate.status;
  return `SonarQube quality gate: ${verdict} (verdict: ${gate.verdictUrl}, analysis: ${gate.url})`;
};

/** Runs the scanner binary; injectable so tests never spawn it. */
export type Scanner = (request: {
  command: string;
  cwd: string;
  args: string[];
  timeoutMs: number;
  env: Record<string, string>;
}) => Promise<{ exitCode: number | null; output: string; started: boolean; timedOut: boolean }>;

/** Everything sonarGate may have injected: the HTTP and process calls, the environment and the clock. */
export type SonarGateOptions = {
  organization?: string;
  fetchImpl?: SonarFetch;
  git?: CommandRunner;
  scan?: Scanner;
  scannerPath?: string;
  env?: () => Record<string, string | undefined>;
  sleep?: (ms: number) => Promise<void>;
};

/** What one gate run works with, after the options are filled in. */
type GateDeps = {
  client: SonarClient;
  git: CommandRunner;
  scan: Scanner;
  scannerPath: string;
  sleep: (ms: number) => Promise<void>;
  host: string;
  organization: string;
  name: string;
  projectKey: string;
  token: string;
};

/**
 * The SonarQube gate: create the project when the server does not know it, scan
 * the base commit when there is no analysis yet, scan the repair as a pull
 * request, then read the quality gate's verdict. Without an organization or a
 * SONAR_TOKEN it answers "not-configured"; anything that goes wrong — a missing
 * scanner, a timeout, an HTTP error — is "unavailable", never an exception. The
 * token travels only in the scanner's environment, never in its arguments.
 */
export const sonarGate = (options: SonarGateOptions = {}): Gate => async (input) => {
  try {
    return await runSonarGate(options, input);
  } catch (error) {
    return gateResult({ detail: errorText(error) });
  }
};

const runSonarGate = async (options: SonarGateOptions, input: GateInput): Promise<GateResult> => {
  const env = options.env ?? readEnv;
  const organization = options.organization ?? "";
  if (organization === "" || (env().SONAR_TOKEN ?? "") === "") return notConfigured();
  const deps = gateDeps(options, env(), input, organization);
  await ensureProject(deps);
  await ensureBaseline(deps, input);
  return scanPullRequest(deps, input);
};

/** The environment as a plain record, so tests inject it. */
const readEnv = (): Record<string, string | undefined> => process.env;

const gateDeps = (
  options: SonarGateOptions,
  env: Record<string, string | undefined>,
  input: GateInput,
  organization: string
): GateDeps => {
  const name = input.repo.split("/").at(-1) ?? input.repo;
  return {
    client: openSonar(options.fetchImpl),
    git: options.git ?? runCommand,
    scan: options.scan ?? spawnScanner,
    scannerPath: options.scannerPath ?? scannerBin(),
    sleep: options.sleep ?? sleepMs,
    host: sonarHost(env),
    organization,
    name,
    projectKey: `${organization}_${name}`,
    token: env.SONAR_TOKEN ?? ""
  };
};

/** The project exists on the server, or is created public under the organization. */
const ensureProject = async (deps: GateDeps): Promise<void> => {
  if (await deps.client.hasProject(deps.organization, deps.projectKey)) return;
  await deps.client.createProject({ organization: deps.organization, projectKey: deps.projectKey, name: deps.name });
};

/** The project has an analysis to measure against, or the base commit is scanned first. */
const ensureBaseline = async (deps: GateDeps, input: GateInput): Promise<void> => {
  if (await deps.client.hasAnalysis(deps.projectKey)) return;
  const worktree = join(dirname(input.dir), `${deps.name}-sonar-baseline-${input.pullRequestKey}`);
  await deps.git({ command: "git", args: ["worktree", "add", "--detach", worktree, input.baseSha], cwd: input.dir });
  try {
    const scan = await runScan(deps, worktree, []);
    await waitForTask(deps, taskIdOf(scan.output));
  } finally {
    await deps.git({ command: "git", args: ["worktree", "remove", "--force", worktree], cwd: input.dir });
  }
};

/** Scan the repair as a pull request, wait for the server, then read the verdict. */
const scanPullRequest = async (deps: GateDeps, input: GateInput): Promise<GateResult> => {
  const scan = await runScan(deps, input.dir, [
    `-Dsonar.pullrequest.key=${input.pullRequestKey}`,
    `-Dsonar.pullrequest.branch=${input.branch}`,
    `-Dsonar.pullrequest.base=${input.defaultBranch}`
  ]);
  await waitForTask(deps, taskIdOf(scan.output));
  return verdict(deps, input);
};

/** One scan of `folder`: the locked scanner binary, with the token only in its environment. */
const runScan = async (
  deps: GateDeps,
  folder: string,
  pullRequestArgs: string[]
): Promise<{ output: string }> => {
  if (!existsSync(deps.scannerPath)) {
    throw new Error(`the scanner ${deps.scannerPath} is not installed`);
  }
  const outcome = await deps.scan({
    command: deps.scannerPath,
    cwd: folder,
    args: scanArgs(deps, pullRequestArgs),
    timeoutMs: SCAN_MS,
    env: { ...inheritedEnv(), SONAR_TOKEN: deps.token }
  });
  if (!outcome.started) throw new Error("the scanner could not be started");
  if (outcome.timedOut) throw new Error("the scanner timed out");
  if (outcome.exitCode !== 0) throw new Error(`the scanner exited with code ${outcome.exitCode}`);
  return outcome;
};

const scanArgs = (deps: GateDeps, pullRequestArgs: string[]): string[] => [
  `-Dsonar.organization=${deps.organization}`,
  `-Dsonar.projectKey=${deps.projectKey}`,
  `-Dsonar.host.url=${deps.host}`,
  "-Dsonar.sources=.",
  `-Dsonar.exclusions=${EXCLUSIONS}`,
  ...pullRequestArgs
];

/** The task id from the scanner's last line that names one. */
const taskIdOf = (output: string): string => {
  const line = output.split(/\r?\n/).findLast((candidate) => TASK_ID.test(candidate));
  const id = line === undefined ? undefined : TASK_ID.exec(line)?.[1];
  if (id === undefined) throw new Error("the scanner reported no task id");
  return id;
};

/** Poll the server until the task succeeds; FAILED, CANCELED or a timeout is an error. */
const waitForTask = async (deps: GateDeps, id: string): Promise<void> => {
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    const status = await deps.client.taskStatus(id);
    if (status === DONE_TASK) return;
    if (FAILED_TASKS.includes(status)) throw new Error(`the SonarQube task ended ${status}`);
    await deps.sleep(POLL_MS);
  }
  throw new Error("the SonarQube task did not finish in time");
};

/** Read the quality gate's verdict for the pull request. */
const verdict = async (deps: GateDeps, input: GateInput): Promise<GateResult> => {
  const gate = await deps.client.pullRequestStatus(deps.projectKey, input.pullRequestKey);
  const urls = gateUrls(deps, input);
  if (gate.status === "OK") {
    return gateResult({ ok: true, status: "passed", detail: "every quality gate condition passed", ...urls });
  }
  if (gate.status !== "ERROR") {
    throw new Error(`the quality gate status ${gate.status} is not a verdict`);
  }
  const issues = await deps.client.pullRequestIssues(deps.projectKey, input.pullRequestKey);
  return gateResult({
    ok: false,
    status: "failed",
    detail: "the quality gate refused this change",
    ...urls,
    conditions: gate.conditions.filter((condition) => condition.status === "ERROR").map(toGateCondition),
    issues: issues.map(toGateIssue)
  });
};

const toGateCondition = (condition: SonarCondition): GateCondition => ({
  metricKey: condition.metricKey,
  ...(condition.actualValue === undefined ? {} : { actualValue: condition.actualValue }),
  ...(condition.errorThreshold === undefined ? {} : { errorThreshold: condition.errorThreshold })
});

/** The file out of the issue's component: "project:src/a.ts" becomes "src/a.ts". */
const toGateIssue = (issue: SonarIssue): GateIssue => ({
  rule: issue.rule,
  file: issue.component.split(":").at(-1) ?? issue.component,
  line: issue.line ?? 0,
  message: issue.message
});

/** The gate's two links: the API verdict, which works on every plan, and the analysis page. */
const gateUrls = (deps: GateDeps, input: GateInput): { url: string; verdictUrl: string } => ({
  url: `${deps.host}/dashboard?id=${deps.projectKey}&pullRequest=${input.pullRequestKey}`,
  verdictUrl: `${deps.host}/api/qualitygates/project_status?projectKey=${deps.projectKey}&pullRequest=${input.pullRequestKey}`
});

const notConfigured = (): GateResult =>
  gateResult({ ok: true, status: "not-configured", detail: "no SonarQube organization or token is configured" });

/** Every field present on every result; the caller overrides what it knows. */
const gateResult = (fields: Partial<GateResult>): GateResult => ({
  ok: false,
  status: "unavailable",
  detail: "",
  url: "",
  verdictUrl: "",
  conditions: [],
  issues: [],
  ...fields
});

/** The locked dev dependency's binary, resolved from Doorknock's own folder, never the clone. */
const scannerBin = (): string =>
  join(dirname(fileURLToPath(import.meta.url)), "..", "node_modules", ".bin", "sonar-scanner-npm");

/** The real scanner: spawn the binary, collect its output, kill it on timeout. */
export const spawnScanner: Scanner = ({ command, args, cwd, timeoutMs, env }) =>
  new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env });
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
      resolve({ exitCode, output, started, timedOut });
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    child.once("error", (error) => {
      output += String(error);
      finish(null, false);
    });
    child.once("exit", () => finish(child.exitCode, true));
  });

const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);
