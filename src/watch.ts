import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { openRunLog, type RunLog } from "./log.ts";
import { parseArgs } from "./night.ts";

const RESTART_MS = 30_000;
const MAX_RESTARTS = 20;
const NIGHT = "src/night.ts";

/** Starts the night process with the given arguments and resolves when it ends; injectable so tests spawn nothing. */
export type StartNight = (args: string[]) => Promise<{ exitCode: number | null; signal: string | null }>;

/**
 * Watch the night: start `node src/night.ts` with the same arguments, and when
 * it exits with an error or is killed, log a watchdog event and start it again
 * after 30 seconds, at most 20 times. A clean exit ends the watch.
 */
export async function watchNight(options: {
  argv: string[];
  start?: StartNight;
  sleep?: (ms: number) => Promise<void>;
  log?: RunLog;
}): Promise<void> {
  const start = options.start ?? startNight;
  const sleep = options.sleep ?? sleepMs;
  const log = options.log ?? watchLog(options.argv);
  let restarts = 0;
  for (;;) {
    const ended = await start(options.argv);
    if (isClean(ended)) return;
    if (restarts >= MAX_RESTARTS) return;
    restarts += 1;
    log.event("watchdog", `the night process ended (${endOf(ended)}); starting it again in 30 seconds`);
    await sleep(RESTART_MS);
  }
}

/** A clean exit: no signal, and exit code zero. */
const isClean = (ended: { exitCode: number | null; signal: string | null }): boolean =>
  ended.exitCode === 0 && ended.signal === null;

/** How the night ended, as the watchdog line says it: "signal SIGKILL" or "exit 1". */
const endOf = (ended: { exitCode: number | null; signal: string | null }): string =>
  ended.signal !== null ? `signal ${ended.signal}` : `exit ${ended.exitCode ?? "unknown"}`;

/** The night's own run log, so the watchdog event reaches the morning report. */
const watchLog = (argv: string[]): RunLog => {
  const args = parseArgs(argv);
  return args === null ? silentLog : openRunLog(args.runId);
};

/** A log for arguments without a run id: nothing to write anywhere. */
const silentLog: RunLog = { event: (): void => {} };

/** The real night process: node src/night.ts with the same arguments, its output inherited. */
const startNight: StartNight = (args) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [NIGHT, ...args], { stdio: "inherit" });
    child.once("exit", (code, signal) => resolve({ exitCode: code, signal }));
    // a night that could not even start counts as a failed exit
    child.once("error", () => resolve({ exitCode: 1, signal: null }));
  });

const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

/** The command-line entry point. */
const main = async (): Promise<void> => {
  const argv = process.argv.slice(2);
  if (parseArgs(argv) === null) {
    console.error(
      "usage: node src/watch.ts --run <runId> [--min-hours 6] [--only a,b,c] [--limit N] [--no-pull-requests]"
    );
    process.exitCode = 1;
    return;
  }
  await watchNight({ argv });
};

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) await main();
