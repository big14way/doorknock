import assert from "node:assert/strict";
import { test } from "node:test";
import { openSonar, type SonarFetch, type SonarIssue } from "../src/sonar.ts";

process.env.SONAR_TOKEN = "test-token";
process.env.SONAR_HOST_URL = "https://sonar.example.test";

type Request = { url: string; headers: Record<string, string> };

const issue = (key: string): SonarIssue => ({
  key,
  rule: "typescript:S123",
  severity: "MAJOR",
  status: "OPEN",
  component: `nightshift:src/${key}.ts`,
  message: `issue ${key}`
});

const page = (body: unknown, status = 200): SonarFetch => async () => ({
  ok: status < 400,
  status,
  json: async () => body
});

test("openIssues sends the bearer token and pages through every issue", async () => {
  const requests: Request[] = [];
  const bodies = [
    { total: 3, issues: [issue("a"), issue("b")] },
    { total: 3, issues: [issue("c")] }
  ];
  const fetchImpl: SonarFetch = async (url, init) => {
    requests.push({ url, headers: init.headers });
    const pageNumber = Number(new URL(url).searchParams.get("p"));
    return page(bodies[pageNumber - 1])(url, init);
  };

  const issues = await openSonar(fetchImpl).openIssues({ projectKey: "nightshift", branch: "main" });

  assert.equal(issues.length, 3);
  assert.deepEqual(issues.map((item) => item.key), ["a", "b", "c"]);
  assert.equal(requests.length, 2, "two pages were fetched");
  for (const request of requests) {
    assert.equal(request.headers.Authorization, "Bearer test-token");
    assert.match(request.url, /^https:\/\/sonar\.example\.test\/api\/issues\/search\?/);
    assert.match(request.url, /componentKeys=nightshift/);
    assert.match(request.url, /statuses=OPEN%2CCONFIRMED/);
    assert.match(request.url, /branch=main/);
  }
  assert.match(requests[0].url, /p=1/);
  assert.match(requests[1].url, /p=2/);
});

test("qualityGate maps the project status and its conditions", async () => {
  const fetchImpl: SonarFetch = page({
    projectStatus: {
      status: "ERROR",
      conditions: [
        { status: "ERROR", metricKey: "coverage", actualValue: "12.5", comparator: "LT" },
        { status: "OK", metricKey: "new_security_rating" }
      ]
    }
  });

  const gate = await openSonar(fetchImpl).qualityGate({ projectKey: "nightshift", pullRequest: "42" });

  assert.equal(gate.status, "ERROR");
  assert.deepEqual(gate.conditions, [
    { status: "ERROR", metricKey: "coverage", actualValue: "12.5", comparator: "LT" },
    { status: "OK", metricKey: "new_security_rating" }
  ]);
});

test("hasProject searches the organization, and createProject posts the project public", async () => {
  const requests: { url: string; method?: string; body?: string }[] = [];
  const fetchImpl: SonarFetch = async (url, init) => {
    requests.push({ url, method: init.method, body: init.body });
    const path = new URL(url).pathname;
    return page(path === "/api/projects/search" ? { components: [] } : {})(url, init);
  };
  const client = openSonar(fetchImpl);

  assert.equal(await client.hasProject("big14way", "big14way_name"), false);
  await client.createProject({ organization: "big14way", projectKey: "big14way_name", name: "name" });

  assert.match(requests[0].url, /\/api\/projects\/search\?organization=big14way&projects=big14way_name/);
  assert.equal(requests[1].method, "POST");
  assert.match(requests[1].url, /\/api\/projects\/create$/);
  assert.equal(requests[1].body, "organization=big14way&project=big14way_name&name=name&visibility=public");
});

test("a failed request throws without leaking the token", async () => {
  const fetchImpl: SonarFetch = page({ message: "forbidden" }, 403);
  await assert.rejects(
    openSonar(fetchImpl).openIssues({ projectKey: "nightshift" }),
    /SonarQube request to \/api\/issues\/search failed with HTTP 403/
  );
});

test("a host URL with trailing slashes keeps only its base", async () => {
  const prior = process.env.SONAR_HOST_URL;
  process.env.SONAR_HOST_URL = "https://sonar.example.test///";
  try {
    const fetchImpl: SonarFetch = async (url, init) => {
      assert.match(url, /^https:\/\/sonar\.example\.test\/api\//, "the slashes are trimmed");
      return page({ total: 0, issues: [] })(url, init);
    };
    assert.deepEqual(await openSonar(fetchImpl).openIssues({ projectKey: "nightshift" }), []);
  } finally {
    process.env.SONAR_HOST_URL = prior;
  }
});
