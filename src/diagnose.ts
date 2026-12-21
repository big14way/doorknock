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
 * Diagnose one failing step. A cheap network rule runs first and answers
 * without the model; otherwise the Diagnoser is asked, and its answer is
 * parsed strictly, tolerating a ```json fence.
 */
export async function diagnose(input: DiagnoseInput, ask?: Ask): Promise<Diagnosis> {
  if (NETWORK_PATTERN.test(input.tail)) return networkDiagnosis();
  const answer = await (ask ?? askDiagnoser(input.model))(diagnosePrompt(input));
  return parseDiagnosis(answer);
}

const networkDiagnosis = (): Diagnosis => ({
  cause: "the step could not reach the registry or host it needed",
  kind: "network",
  repairable: false,
  brief: ""
});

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
