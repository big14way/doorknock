/** What a gate is asked about: the repository, its clone, the branch, and the pull request when one is open. */
export type GateInput = {
  repo: string;
  dir: string;
  branch: string;
  pullRequest?: number;
};

/** One gate run's verdict. */
export type GateResult = { ok: boolean; status: string; detail: string };

/** A quality gate run after a verified repair. The SonarQube gate comes later. */
export type Gate = (input: GateInput) => Promise<GateResult>;

/** The gate used when none is configured: everything passes. */
export const noGate: Gate = async () => ({
  ok: true,
  status: "not-configured",
  detail: "no gate is configured for this run"
});
