import { runAgent, type DefineAgentOptions } from "@future-agi/omega-core";

/** What kind of thing broke. */
export type DiagnosisKind =
  | "code"
  | "dependency"
  | "lockfile"
  | "environment"
  | "secret-needed"
  | "network"
  | "checker";

/** One diagnosis of one failing step. */
export type Diagnosis = {
  cause: string;
  kind: DiagnosisKind;
  repairable: boolean;
  brief: string;
};

/** What the Diagnoser is asked about: one failing step of one repository. */
export type DiagnoseInput = {
  repo: string;
  command: string;
  exitCode: number;
  tail: string;
  scripts: string[];
  dependencies: string[];
  model: string;
};

/** Asks the Diagnoser; injectable so tests call no model. */
export type Ask = (prompt: string) => Promise<string>;

const KINDS: readonly DiagnosisKind[] = [
  "code", "dependency", "lockfile", "environment", "secret-needed", "network", "checker"
];
const ANSWER_KEYS = ["brief", "cause", "kind", "repairable"].join();
const NETWORK_PATTERN = /ENOTFOUND|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENETUNREACH|getaddrinfo|socket hang up|fetch failed|network timeout|network is unreachable|request to \S+ failed/i;
const LOCKFILE_NPM = "can only install packages when your package.json and package-lock.json";
const LOCKFILE_PNPM = "ERR_PNPM_OUTDATED_LOCKFILE";
const LOCKFILE_YARN = "YN0028";
const DETAIL_MARKS = ["Missing:", "Invalid:"];
const UNDIAGNOSED: Diagnosis = { cause: "could not diagnose", kind: "checker", repairable: false, brief: "" };

const DIAGNOSER_INSTRUCTIONS = [
  "You diagnose why one step of a repository's overnight check failed.",
  "Answer with one JSON object and nothing else, of this shape:",
  '{ "cause": "<one plain sentence>", "kind": "code" | "dependency" | "lockfile" | "environment" | "secret-needed" | "network" | "checker", "repairable": true | false, "brief": "<what to change, for a coding agent, or empty>" }',
  "Rules:",
  '- Answer "network" when the output shows the registry or host could not be reached.',
  '- Answer "secret-needed" or "environment" when the step needs a key, a database, a wallet or a service that a stranger would not have; those are not repairable.',
  '- Answer "checker" when the commands chosen were wrong for this repository.',
  "Never propose deleting or skipping tests, lowering a check, or adding secrets."
].join("\n");

/**
 * Diagnose one failing step. Cheap rules run first and answer without the
 * model — the network, then an out-of-sync lockfile; otherwise the Diagnoser
 * is asked, and its answer is parsed strictly, tolerating a ```json fence.
 */
export async function diagnose(input: DiagnoseInput, ask?: Ask): Promise<Diagnosis> {
  const cheap = cheapDiagnosis(input.tail);
  if (cheap !== null) return cheap;
  const answer = await (ask ?? askDiagnoser(input.model))(diagnosePrompt(input));
  return parseDiagnosis(answer);
}

/** The rules that answer without the model: the network first, then an out-of-sync lockfile. */
const cheapDiagnosis = (tail: string): Diagnosis | null =>
  NETWORK_PATTERN.test(tail) ? networkDiagnosis() : lockfileDiagnosis(tail);

const networkDiagnosis = (): Diagnosis => ({
  cause: "the step could not reach the registry or host it needed",
  kind: "network",
  repairable: false,
  brief: ""
});

/** A lockfile that no longer matches package.json, which a frozen install refuses to touch. */
const lockfileDiagnosis = (tail: string): Diagnosis | null => {
  if (tail.includes(LOCKFILE_YARN)) return yarnLockfileDiagnosis();
  if (tail.includes(LOCKFILE_PNPM)) return pnpmLockfileDiagnosis();
  return tail.includes(LOCKFILE_NPM) ? npmLockfileDiagnosis(tail) : null;
};

const npmLockfileDiagnosis = (tail: string): Diagnosis => ({
  cause: `package-lock.json is out of sync with package.json (${lockfileDetail(tail)}), so \`npm ci\` refuses to install.`,
  kind: "lockfile",
  repairable: true,
  brief: "run `npm install` once to regenerate package-lock.json so it matches package.json"
});

const pnpmLockfileDiagnosis = (): Diagnosis => ({
  cause: "pnpm-lock.yaml is out of sync with package.json, so pnpm's frozen install refuses to run.",
  kind: "lockfile",
  repairable: true,
  brief: "run `pnpm install` once without --frozen-lockfile to regenerate pnpm-lock.yaml"
});

const yarnLockfileDiagnosis = (): Diagnosis => ({
  cause: "yarn.lock is out of sync with package.json, so Yarn refuses to install because the lockfile would have been modified by this install, which is explicitly forbidden.",
  kind: "lockfile",
  repairable: true,
  brief: "run `yarn install` once to regenerate yarn.lock"
});

/** The first "Missing:" or "Invalid:" line of the tail, trimmed to 120 characters. */
const lockfileDetail = (tail: string): string => {
  const line = tail.split(/\r?\n/).find((line) => DETAIL_MARKS.some((mark) => line.includes(mark)));
  return (line ?? "no Missing or Invalid line").trim().slice(0, 120);
};

/** The Diagnoser: an Omega agent with no tools, on the configured model. */
const diagnoser = (model: string): DefineAgentOptions => ({
  name: "Diagnoser",
  instructions: DIAGNOSER_INSTRUCTIONS,
  model: `fireworks-ai:${model}`,
  tools: []
});

const askDiagnoser = (model: string): Ask =>
  async (prompt) => {
    const output = await runAgent(diagnoser(model), prompt);
    return typeof output.content === "string" ? output.content : "";
  };

const diagnosePrompt = (input: DiagnoseInput): string => [
  `Repository: ${input.repo}`,
  `Failing command: ${input.command} (exit code ${input.exitCode})`,
  "The last 60 lines of its output:",
  input.tail,
  `package.json scripts: ${input.scripts.join(", ")}`,
  `dependency names: ${input.dependencies.join(", ")}`
].join("\n");

/** Parse the answer strictly; anything else means the step could not be diagnosed. */
export const parseDiagnosis = (answer: string): Diagnosis => {
  const value = parseJsonAnswer(answer);
  return value !== null && isDiagnosis(value) ? value : UNDIAGNOSED;
};

const parseJsonAnswer = (answer: string): unknown => {
  try {
    return JSON.parse(unfenced(answer));
  } catch {
    return null;
  }
};

/** Tolerate one ```json fence around the object, and nothing else: plain text, no backtracking. */
const unfenced = (answer: string): string => {
  const text = answer.trim();
  if (!text.startsWith("```") || !text.endsWith("```")) return text;
  return withoutLanguageTag(text.slice(3, -3)).trim();
};

/** The fence body without its "json" language tag. */
const withoutLanguageTag = (inside: string): string =>
  inside.startsWith("json") ? inside.slice(4) : inside;

const isDiagnosis = (value: unknown): value is Diagnosis => {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort((a, b) => a.localeCompare(b)).join() !== ANSWER_KEYS) return false;
  return typeof record.cause === "string"
    && typeof record.brief === "string"
    && typeof record.repairable === "boolean"
    && typeof record.kind === "string"
    && KINDS.includes(record.kind as DiagnosisKind);
};
