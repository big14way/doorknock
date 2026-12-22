import { readFileSync } from "node:fs";

/** doorknock.config.json: whose repositories to check, and how to repair them. */
export type DoorknockConfig = {
  owner: string;
  model: string;
  skip: string[];
  pullRequestsOnlyIfPushedBefore: string;
  alsoAllowPullRequests: string[];
  neverPullRequest: string[];
  maxRepairAttempts: number;
  /** Which provider profile Tirion runs under; optional, no default. */
  tirionProviderProfile?: string;
  /** The night's Tirion input-token budget; optional, no limit. */
  maxTirionInputTokensPerNight?: number;
  /** The SonarQube Cloud organization whose gate every repair must pass; optional. */
  sonarOrganization?: string;
  /** The night's cap on Tirion's model requests; optional, no cap. */
  tirionMaxModelRequests?: number;
};

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Read and validate the config file. A missing or malformed field is an error
 * that names the field.
 */
export function loadConfig(file = "doorknock.config.json"): DoorknockConfig {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    throw new Error(`could not read the config file ${file}`);
  }
  return parseConfig(raw, file);
}

/** Validate config text; every field must be present and well formed. */
export function parseConfig(raw: string, file = "doorknock.config.json"): DoorknockConfig {
  const object = asObject(parseJson(raw, file), file);
  return {
    owner: requiredText(object, "owner", file),
    model: requiredText(object, "model", file),
    skip: requiredTexts(object, "skip", file),
    pullRequestsOnlyIfPushedBefore: requiredDate(object, "pullRequestsOnlyIfPushedBefore", file),
    alsoAllowPullRequests: requiredTexts(object, "alsoAllowPullRequests", file),
    neverPullRequest: requiredTexts(object, "neverPullRequest", file),
    maxRepairAttempts: requiredAttempts(object, "maxRepairAttempts", file),
    ...optionalText(object, "tirionProviderProfile", file),
    ...optionalText(object, "sonarOrganization", file),
    ...optionalWholeNumber(object, "maxTirionInputTokensPerNight", file),
    ...optionalWholeNumber(object, "tirionMaxModelRequests", file)
  };
}

const parseJson = (raw: string, file: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`${file} is not valid JSON`);
  }
};

const asObject = (value: unknown, file: string): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${file} must hold one JSON object`);
  }
  return value as Record<string, unknown>;
};

const requiredText = (object: Record<string, unknown>, field: string, file: string): string => {
  const value = object[field];
  if (typeof value !== "string" || value === "") throw malformedError(field, file);
  return value;
};

const requiredTexts = (object: Record<string, unknown>, field: string, file: string): string[] => {
  const value = object[field];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw malformedError(field, file);
  return value as string[];
};

const requiredDate = (object: Record<string, unknown>, field: string, file: string): string => {
  const value = requiredText(object, field, file);
  if (!DATE_PATTERN.test(value) || Number.isNaN(Date.parse(value))) throw malformedError(field, file);
  return value;
};

/** An optional text field as a spread: absent adds nothing, present but malformed is an error. */
const optionalText = <K extends string>(
  object: Record<string, unknown>,
  field: K,
  file: string
): Partial<Record<K, string>> => {
  const value = object[field];
  if (value === undefined) return {};
  if (typeof value !== "string" || value === "") throw malformedError(field, file);
  return { [field]: value } as Partial<Record<K, string>>;
};

/** An optional positive whole-number field as a spread: absent adds nothing, present but malformed is an error. */
const optionalWholeNumber = <K extends string>(
  object: Record<string, unknown>,
  field: K,
  file: string
): Partial<Record<K, number>> => {
  const value = object[field];
  if (value === undefined) return {};
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) throw malformedError(field, file);
  return { [field]: value } as Partial<Record<K, number>>;
};

const requiredAttempts = (object: Record<string, unknown>, field: string, file: string): number => {
  const value = object[field];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) throw malformedError(field, file);
  return value;
};

const malformedError = (field: string, file: string): Error =>
  new Error(`field "${field}" in ${file} is missing or malformed`);
