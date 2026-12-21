import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

/** One run's log: a JSON line per event, plus a human-readable line. */
export type RunLog = {
  event: (kind: string, message: string, data?: unknown) => void;
};

/**
 * Open the run log for `runId`. Every `event` appends to both files, and each
 * append opens the file in append mode, so events written before a restart are
 * never overwritten.
 */
export function openRunLog(runId: string, dir = "runs"): RunLog {
  const runDir = join(dir, runId);
  mkdirSync(runDir, { recursive: true });
  return {
    event: (kind: string, message: string, data: unknown = null) => {
      const time = new Date().toISOString();
      appendFileSync(join(runDir, "events.jsonl"), `${JSON.stringify({ time, kind, message, data })}\n`);
      appendFileSync(join(runDir, "night-shift.log"), `${clockOf(time)}  ${kind}  ${message}\n`);
    }
  };
}

/** The "HH:MM:SS" part of an ISO timestamp. */
const clockOf = (iso: string): string => iso.slice(11, 19);
