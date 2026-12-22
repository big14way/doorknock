/** A fetch stand-in shaped like the parts of `fetch` this client uses. */
export type SonarFetch = (
  url: string,
  init: { method?: string; headers: Record<string, string>; body?: string }
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

/** Which project (and branch or pull request) to query. */
export type SonarTarget = {
  projectKey: string;
  branch?: string;
  pullRequest?: string;
};

export type SonarIssue = {
  key: string;
  rule: string;
  severity: string;
  status: string;
  component: string;
  /** The line the issue sits on, when SonarQube reports one. */
  line?: number;
  message: string;
};

export type SonarCondition = {
  status: string;
  metricKey: string;
  actualValue?: string;
  comparator?: string;
  errorThreshold?: string;
};

export type SonarQualityGate = { status: string; conditions: SonarCondition[] };

export type SonarClient = {
  openIssues: (target: SonarTarget) => Promise<SonarIssue[]>;
  qualityGate: (target: SonarTarget) => Promise<SonarQualityGate>;
  /** True when the server already knows the project. */
  hasProject: (organization: string, projectKey: string) => Promise<boolean>;
  /** Create the project, public, under the organization. */
  createProject: (request: { organization: string; projectKey: string; name: string }) => Promise<void>;
  /** True when the project has at least one analysis already. */
  hasAnalysis: (projectKey: string) => Promise<boolean>;
  /** One compute-engine task's status: PENDING, IN_PROGRESS, SUCCESS, FAILED or CANCELED. */
  taskStatus: (id: string) => Promise<string>;
  /** The quality gate's verdict for one pull request. */
  pullRequestStatus: (projectKey: string, pullRequest: string) => Promise<SonarQualityGate>;
  /** Up to ten unresolved issues on one pull request. */
  pullRequestIssues: (projectKey: string, pullRequest: string) => Promise<SonarIssue[]>;
};

const PAGE_SIZE = 500;
const DEFAULT_HOST = "https://sonarcloud.io";

const globalFetch: SonarFetch = (url, init) => fetch(url, init);

/**
 * Open a SonarQube Cloud client. The base URL comes from SONAR_HOST_URL and the
 * bearer token from SONAR_TOKEN; the token is never logged.
 */
export function openSonar(fetchImpl: SonarFetch = globalFetch): SonarClient {
  const getJson = async (path: string, params: Record<string, string>): Promise<unknown> =>
    responseJson(await fetchImpl(sonarUrl(path, params), { headers: authHeaders() }), path);
  const postJson = async (path: string, params: Record<string, string>): Promise<unknown> =>
    responseJson(
      await fetchImpl(sonarUrl(path, {}), {
        method: "POST",
        headers: { ...authHeaders(), "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(params).toString()
      }),
      path
    );

  return {
    openIssues: async (target) => openIssuesOf(getJson, target),
    qualityGate: async (target) =>
      toQualityGate(asGateBody(await getJson("/api/qualitygates/project_status", gateParams(target)))),

    hasProject: async (organization, projectKey) => {
      const body = asProjectsBody(await getJson("/api/projects/search", { organization, projects: projectKey }));
      return (body.components ?? []).length > 0;
    },

    createProject: async (request) => {
      await postJson("/api/projects/create", {
        organization: request.organization,
        project: request.projectKey,
        name: request.name,
        visibility: "public"
      });
    },

    hasAnalysis: async (projectKey) => {
      const body = asAnalysesBody(await getJson("/api/project_analyses/search", { project: projectKey, ps: "1" }));
      return (body.analyses ?? []).length > 0;
    },

    taskStatus: async (id) => {
      const body = asTaskBody(await getJson("/api/ce/task", { id }));
      return body.task?.status ?? "UNKNOWN";
    },

    pullRequestStatus: async (projectKey, pullRequest) =>
      toQualityGate(
        asGateBody(await getJson("/api/qualitygates/project_status", { projectKey, pullRequest }))
      ),

    pullRequestIssues: async (projectKey, pullRequest) => {
      const body = asIssuesBody(
        await getJson("/api/issues/search", { componentKeys: projectKey, pullRequest, resolved: "false", ps: "10" })
      );
      return body.issues ?? [];
    }
  };
}

const responseJson = async (
  response: { ok: boolean; status: number; json: () => Promise<unknown> },
  path: string
): Promise<unknown> => {
  if (!response.ok) {
    throw new Error(`SonarQube request to ${path} failed with HTTP ${response.status}`);
  }
  return response.json();
};

/** Every issue of one target, one page at a time. */
const openIssuesOf = async (
  getJson: (path: string, params: Record<string, string>) => Promise<unknown>,
  target: SonarTarget
): Promise<SonarIssue[]> => {
  const issues: SonarIssue[] = [];
  let page = 1;
  for (;;) {
    const body = asIssuesBody(await getJson("/api/issues/search", issueParams(target, page)));
    const found = body.issues ?? [];
    issues.push(...found);
    const total = body.total ?? issues.length;
    if (issues.length >= total || found.length === 0) break;
    page += 1;
  }
  return issues;
};

const authHeaders = (): Record<string, string> => {
  const token = process.env.SONAR_TOKEN;
  return token ? { Authorization: `Bearer ${token}` } : {};
};

/** The host every request, scanner argument and link uses: SONAR_HOST_URL, or SonarQube Cloud. */
export const sonarHost = (env: Record<string, string | undefined> = process.env): string =>
  withoutTrailingSlashes(env.SONAR_HOST_URL ?? DEFAULT_HOST);

const sonarUrl = (path: string, params: Record<string, string>): string => {
  const query = new URLSearchParams(params).toString();
  const base = `${sonarHost()}${path}`;
  return query === "" ? base : `${base}?${query}`;
};

/** The host as a URL base: "https://host///" keeps only "https://host". */
const withoutTrailingSlashes = (host: string): string => {
  let end = host.length;
  while (end > 0 && host.charAt(end - 1) === "/") end -= 1;
  return host.substring(0, end);
};

const targetParams = (target: SonarTarget): Record<string, string> => ({
  ...(target.branch === undefined ? {} : { branch: target.branch }),
  ...(target.pullRequest === undefined ? {} : { pullRequest: target.pullRequest })
});

const issueParams = (target: SonarTarget, page: number): Record<string, string> => ({
  componentKeys: target.projectKey,
  statuses: "OPEN,CONFIRMED",
  ps: String(PAGE_SIZE),
  p: String(page),
  ...targetParams(target)
});

const gateParams = (target: SonarTarget): Record<string, string> => ({
  projectKey: target.projectKey,
  ...targetParams(target)
});

const toCondition = (condition: {
  status: string;
  metricKey: string;
  actualValue?: string;
  comparator?: string;
  errorThreshold?: string;
}): SonarCondition => ({
  status: condition.status,
  metricKey: condition.metricKey,
  ...(condition.actualValue === undefined ? {} : { actualValue: condition.actualValue }),
  ...(condition.comparator === undefined ? {} : { comparator: condition.comparator }),
  ...(condition.errorThreshold === undefined ? {} : { errorThreshold: condition.errorThreshold })
});

type GateBody = { projectStatus?: { status?: string; conditions?: SonarCondition[] } };

const toQualityGate = (body: GateBody): SonarQualityGate => ({
  status: body.projectStatus?.status ?? "UNKNOWN",
  conditions: (body.projectStatus?.conditions ?? []).map(toCondition)
});

const asIssuesBody = (value: unknown): { total?: number; issues?: SonarIssue[] } =>
  value as { total?: number; issues?: SonarIssue[] };

const asGateBody = (value: unknown): GateBody => value as GateBody;

const asProjectsBody = (value: unknown): { components?: unknown[] } => value as { components?: unknown[] };

const asAnalysesBody = (value: unknown): { analyses?: unknown[] } => value as { analyses?: unknown[] };

const asTaskBody = (value: unknown): { task?: { status?: string } } => value as { task?: { status?: string } };
