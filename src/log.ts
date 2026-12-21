import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

/** One run's log: a JSON line per event, plus a human-readable line. */
export type RunLog = {
  event: (kind: string, message: string, data?: unknown) => void;
};

/**
 * Open the run log for `runId`. Every `event` appends to both files, and each
 * append opens the file in append mode, so events written before a restart are
 * never overwritten. Nothing written here ever contains the home folder.
 */
export function openRunLog(runId: string, dir = "runs"): RunLog {
  const runDir = join(dir, runId);
  mkdirSync(runDir, { recursive: true });
  return {
    event: (kind: string, message: string, data: unknown = null) => {
      const time = new Date().toISOString();
      appendFileSync(join(runDir, "events.jsonl"), redactPaths(`${JSON.stringify({ time, kind, message, data })}\n`));
      appendFileSync(join(runDir, "night-shift.log"), `${stampOf(time)}  ${kind}  ${redactPaths(message)}\n`);
    }
  };
}

/**
 * The one place every run-artifact writer funnels text through: the value of
 * HOME becomes "~", so no saved log or event data carries a private path. A
 * longer path that merely starts like HOME (another user's folder) is left as it is.
 */
export const redactPaths = (text: string): string => {
  const home = process.env.HOME;
  if (home === undefined || home === "") return text;
  return text.replaceAll(new RegExp(`${escapeForRegex(home)}(?=/|$)`, "g"), "~");
};

const escapeForRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The ISO moment without its milliseconds: 2026-12-21T19:30:46Z. */
const stampOf = (iso: string): string => `${iso.slice(0, 19)}Z`;
