/** A fetch stand-in shaped like the parts of `fetch` this client uses. */
export type SonarFetch = (
  url: string,
  init: { headers: Record<string, string> }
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
  message: string;
};

export type SonarCondition = {
  status: string;
  metricKey: string;
  actualValue?: string;
  comparator?: string;
};

export type SonarQualityGate = { status: string; conditions: SonarCondition[] };

export type SonarClient = {
  openIssues: (target: SonarTarget) => Promise<SonarIssue[]>;
  qualityGate: (target: SonarTarget) => Promise<SonarQualityGate>;
};

const PAGE_SIZE = 500;
const DEFAULT_HOST = "https://sonarcloud.io";

const globalFetch: SonarFetch = (url, init) => fetch(url, init);

/**
 * Open a SonarQube Cloud client. The base URL comes from SONAR_HOST_URL and the
 * bearer token from SONAR_TOKEN; the token is never logged.
 */
export function openSonar(fetchImpl: SonarFetch = globalFetch): SonarClient {
  const getJson = async (path: string, params: Record<string, string>): Promise<unknown> => {
    const response = await fetchImpl(sonarUrl(path, params), { headers: authHeaders() });
    if (!response.ok) {
      throw new Error(`SonarQube request to ${path} failed with HTTP ${response.status}`);
    }
    return response.json();
  };

  return {
    openIssues: async (target) => {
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
    },

    qualityGate: async (target) => {
      const body = asGateBody(await getJson("/api/qualitygates/project_status", gateParams(target)));
      const projectStatus = body.projectStatus;
      return {
        status: projectStatus?.status ?? "UNKNOWN",
        conditions: (projectStatus?.conditions ?? []).map(toCondition)
      };
    }
  };
}

const authHeaders = (): Record<string, string> => {
  const token = process.env.SONAR_TOKEN;
  return token ? { Authorization: `Bearer ${token}` } : {};
};

const sonarUrl = (path: string, params: Record<string, string>): string => {
  const host = withoutTrailingSlashes(process.env.SONAR_HOST_URL ?? DEFAULT_HOST);
  return `${host}${path}?${new URLSearchParams(params)}`;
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
  project: target.projectKey,
  ...targetParams(target)
});

const toCondition = (condition: {
  status: string;
  metricKey: string;
  actualValue?: string;
  comparator?: string;
}): SonarCondition => ({
  status: condition.status,
  metricKey: condition.metricKey,
  ...(condition.actualValue === undefined ? {} : { actualValue: condition.actualValue }),
  ...(condition.comparator === undefined ? {} : { comparator: condition.comparator })
});

type GateBody = { projectStatus?: { status?: string; conditions?: SonarCondition[] } };

const asIssuesBody = (value: unknown): { total?: number; issues?: SonarIssue[] } =>
  value as { total?: number; issues?: SonarIssue[] };

const asGateBody = (value: unknown): GateBody => value as GateBody;
