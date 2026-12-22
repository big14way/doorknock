import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig, parseConfig, type DoorknockConfig } from "../src/config.ts";

const VALID = JSON.stringify({
  owner: "big14way",
  model: "accounts/fireworks/models/glm-5p3",
  skip: [],
  pullRequestsOnlyIfPushedBefore: "2026-09-01",
  alsoAllowPullRequests: ["simpatico"],
  neverPullRequest: [],
  maxRepairAttempts: 2
});

const EXPECTED: DoorknockConfig = {
  owner: "big14way",
  model: "accounts/fireworks/models/glm-5p3",
  skip: [],
  pullRequestsOnlyIfPushedBefore: "2026-09-01",
  alsoAllowPullRequests: ["simpatico"],
  neverPullRequest: [],
  maxRepairAttempts: 2
};

const FIELDS = [
  "owner",
  "model",
  "skip",
  "pullRequestsOnlyIfPushedBefore",
  "alsoAllowPullRequests",
  "neverPullRequest",
  "maxRepairAttempts"
] as const;

const rawWithout = (field: string): string => {
  const value = JSON.parse(VALID) as Record<string, unknown>;
  delete value[field];
  return JSON.stringify(value);
};

const rawWith = (field: string, bad: unknown): string => {
  const value = JSON.parse(VALID) as Record<string, unknown>;
  value[field] = bad;
  return JSON.stringify(value);
};

test("parseConfig returns every field of a valid config", () => {
  assert.deepEqual(parseConfig(VALID), EXPECTED);
});

test("a missing field is an error that names the field", () => {
  for (const field of FIELDS) {
    assert.throws(() => parseConfig(rawWithout(field)), new RegExp(`"${field}"`), field);
  }
});

test("a malformed field is an error that names the field", () => {
  const bad: Record<string, unknown> = {
    owner: 5,
    model: "",
    skip: "boring",
    pullRequestsOnlyIfPushedBefore: "September",
    alsoAllowPullRequests: [1],
    neverPullRequest: {},
    maxRepairAttempts: 0
  };
  for (const [field, value] of Object.entries(bad)) {
    assert.throws(() => parseConfig(rawWith(field, value)), new RegExp(`"${field}"`), field);
  }
  assert.throws(() => parseConfig(rawWith("maxRepairAttempts", 1.5)), /"maxRepairAttempts"/);
  assert.throws(() => parseConfig(rawWith("pullRequestsOnlyIfPushedBefore", "2026-9-1")), /"pullRequestsOnlyIfPushedBefore"/);
});

test("tirionProviderProfile is optional, with no default, but present it must be text", () => {
  assert.equal(parseConfig(VALID).tirionProviderProfile, undefined, "absent means undefined");
  assert.equal(
    parseConfig(rawWith("tirionProviderProfile", "fireworks")).tirionProviderProfile,
    "fireworks"
  );
  assert.throws(() => parseConfig(rawWith("tirionProviderProfile", "")), /"tirionProviderProfile"/);
  assert.throws(() => parseConfig(rawWith("tirionProviderProfile", 5)), /"tirionProviderProfile"/);
});

test("maxTirionInputTokensPerNight is optional, but present it must be a positive whole number", () => {
  assert.equal(parseConfig(VALID).maxTirionInputTokensPerNight, undefined, "absent means no limit");
  assert.equal(
    parseConfig(rawWith("maxTirionInputTokensPerNight", 12_000_000)).maxTirionInputTokensPerNight,
    12_000_000
  );
  for (const bad of [0, -1, 1.5, "12000000"]) {
    assert.throws(
      () => parseConfig(rawWith("maxTirionInputTokensPerNight", bad)),
      /"maxTirionInputTokensPerNight"/,
      String(bad)
    );
  }
});

test("sonarOrganization is optional, but present it must be text", () => {
  assert.equal(parseConfig(VALID).sonarOrganization, undefined, "absent means no SonarQube gate");
  assert.equal(parseConfig(rawWith("sonarOrganization", "big14way")).sonarOrganization, "big14way");
  assert.throws(() => parseConfig(rawWith("sonarOrganization", "")), /"sonarOrganization"/);
  assert.throws(() => parseConfig(rawWith("sonarOrganization", 5)), /"sonarOrganization"/);
});

test("tirionMaxModelRequests is optional, but present it must be a positive whole number", () => {
  assert.equal(parseConfig(VALID).tirionMaxModelRequests, undefined, "absent means no cap");
  assert.equal(parseConfig(rawWith("tirionMaxModelRequests", 25)).tirionMaxModelRequests, 25);
  for (const bad of [0, -1, 2.5, "25"]) {
    assert.throws(
      () => parseConfig(rawWith("tirionMaxModelRequests", bad)),
      /"tirionMaxModelRequests"/,
      String(bad)
    );
  }
});

test("text that is not one JSON object is an error", () => {
  assert.throws(() => parseConfig("not json"), /not valid JSON/);
  assert.throws(() => parseConfig("[]"), /one JSON object/);
});

test("loadConfig reads and validates the file, and says when it cannot", () => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-config-"));
  try {
    const file = join(dir, "doorknock.config.json");
    writeFileSync(file, VALID);
    assert.deepEqual(loadConfig(file), EXPECTED);
    assert.throws(() => loadConfig(join(dir, "missing.json")), /could not read/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
