import { appendFileSync, mkdirSync } from "node:fs";
import { join, resolve, sep } from "node:path";

/** One run's log: a JSON line per event, plus a human-readable line. */
export type RunLog = {
  event: (kind: string, message: string, data?: unknown) => void;
};

/**
 * Open the run log for `runId`. Every `event` appends to both files, and each
 * append opens the file in append mode, so events written before a restart are
 * never overwritten. Nothing written here ever contains the home folder.
 */
const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** True for a run id that is one plain name: a slash or a leading dot could escape the runs folder. */
export const isRunId = (runId: string): boolean => RUN_ID_PATTERN.test(runId);

export function openRunLog(runId: string, dir = "runs"): RunLog {
  const runDir = runDirOf(runId, dir);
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
 * The run's folder for a validated run id: the id is one plain name (no slash,
 * no leading dot, at most 64 characters), and the resolved folder stays inside
 * the runs folder, so a command-line id can never point the log somewhere else.
 */
const runDirOf = (runId: string, dir: string): string => {
  if (!isRunId(runId)) {
    throw new Error(`run id "${runId}" is not one plain name of letters, digits, ".", "_" and "-"`);
  }
  const runsDir = resolve(dir);
  const runDir = join(runsDir, runId);
  if (!runDir.startsWith(`${runsDir}${sep}`)) {
    throw new Error(`run id "${runId}" would leave the runs folder`);
  }
  return runDir;
};

/**
 * Replaces one absolute folder wherever it appears at a folder boundary —
 * followed by a separator or the end of the text — so a longer path that
 * merely starts the same way is left as it is. An empty folder changes nothing.
 */
export const replaceFolder = (text: string, folder: string, withText: string): string =>
  folder === "" ? text : text.replaceAll(new RegExp(`${escapeForRegex(folder)}(?=/|$)`, "g"), withText);

/**
 * The one place every run-artifact writer funnels text through: the value of
 * HOME becomes "~", so no saved log or event data carries a private path. A
 * longer path that merely starts like HOME (another user's folder) is left as it is.
 */
export const redactPaths = (text: string): string => {
  const home = process.env.HOME;
  if (home === undefined || home === "") return text;
  return replaceFolder(text, home, "~");
};

const escapeForRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The ISO moment without its milliseconds: 2026-12-21T19:30:46Z. */
const stampOf = (iso: string): string => `${iso.slice(0, 19)}Z`;
