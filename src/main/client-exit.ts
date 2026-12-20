/**
 * How a client the app started ended, from its exit and its own output: the state its status shows, and why. Apart
 * from the supervisor, and without Electron, so that it can be checked on its own.
 *
 * Exit code 78 (EX_CONFIG) means "stopped for good: don't start it again". The worker and the browser exit with it when
 * the server refuses their sign-in, when a setting of their start needs changing, and when their settings on the server
 * (or otti) shut them down or remove them from the account. Their own last lines say which, as the worker's life vest
 * says too. A shutdown or a removal is what the person asked for: the client is stopped, not failed. Every other 78 is
 * a failure, which the client's last lines explain.
 */
import type { LocalClientState, StoppedFromAccount } from "../shared/bridge";

/** The exit code of a client that stopped for good (see above). */
export const STOPPED_FOR_GOOD_EXIT_CODE = 78;

/**
 * The lines that say a client stops because its account's settings shut it down or removed it. Each client writes
 * them after its tag (`[otti-worker]`, `[otti-browser]`, or the `r5d-` names of earlier releases), which the time may
 * precede:
 * - the worker: "Shut down from your account's settings: this worker stops; …" when it begins to stop, and
 *   "Shut down: …" once it stopped; "Removed from your account: …" and "Removed: …" for a removal; and "This worker
 *   was removed from your account, …" (or remote) when a start finishes a removal that its last run left unfinished;
 * - the browser: "Shut down from your account's settings: …" and "Shut down: …", also when it is removed.
 * The worker's life vest names every reason in one line of its own ("… or it was shut down or removed from your
 * account: its own last lines say which"), which matches none of them.
 */
const FROM_ACCOUNT: ReadonlyArray<{ stop: StoppedFromAccount; pattern: RegExp }> = [
  { stop: "shutdown", pattern: /\[[\w.-]+\] Shut down(?: from your account(?:['’]s settings)?)?: / },
  { stop: "removal", pattern: /\[[\w.-]+\] Removed(?: from your account(?:['’]s settings)?)?: / },
  { stop: "removal", pattern: /\[[\w.-]+\] (?:removal: t|T)his (?:worker|remote) was removed from your account\b/ },
];

/** Whether a line of a client's output says that its account's settings shut it down or removed it, and which. */
export function stoppedFromAccountIn(line: string): StoppedFromAccount | null {
  return FROM_ACCOUNT.find(({ pattern }) => pattern.test(line))?.stop ?? null;
}

/** The time a client writes before each line (2026-12-20T14:33:52.591Z ). */
const LINE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z /;

/** Lines of the worker's helpers about their own stop, which say nothing of why the worker stopped: its life vest's
 * line after an exit with 78, which names every reason and leaves it to the worker's own lines ("its own last lines say
 * which"), and its keeper's "stopping: …". */
const HELPER_STOP = [/\[[\w.-]*life-vest\] the (?:worker|remote) stopped for good\b/, /\[[\w.-]*keeper(?: \d+)?\] stopping: /];

/** The words of a failure: the client's last lines that say why it stopped, without their times. Indented lines
 * (commands it suggests, stack frames) and its helpers' lines about their own stop are left out. */
export function failureWords(lines: readonly string[], count = 3): string {
  return lines
    .map((line) => line.replace(LINE_TIME, ""))
    .filter((line) => line.trim() !== "" && !/^\s/.test(line) && !HELPER_STOP.some((pattern) => pattern.test(line)))
    .slice(-count)
    .join(" ")
    .trim();
}

/** What the supervisor knows when a client it started exits. */
export interface ClientExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** The process couldn't be started or watched. */
  error?: Error;
  /** The app stopped it: Stop, a sign-out, the app quitting. */
  stopRequested: boolean;
  /** Its line that says another copy runs with the same state, if it said so. */
  external: string | null;
  /** Its line that says this computer can't run it, if it said so. */
  unavailable: string | null;
  /** Whether its account's settings shut it down or removed it, as its output said since it last connected. */
  fromAccount: StoppedFromAccount | null;
  /** Its words for a failure (`failureWords` of its last lines). */
  last: string;
}

/** The status a client ends with: its state, why it failed (null when it didn't), and whether its account's settings
 * stopped it. */
export interface ClientEnd {
  state: LocalClientState;
  lastError: string | null;
  stoppedFromAccount: StoppedFromAccount | null;
}

export function clientEnd(exit: ClientExit): ClientEnd {
  const end = (state: LocalClientState, lastError: string | null = null): ClientEnd => ({ state, lastError, stoppedFromAccount: null });
  // Shut down or removed from the account's settings, as it said, and stopped for good as it does then: as asked.
  if (exit.code === STOPPED_FOR_GOOD_EXIT_CODE && exit.fromAccount) return { state: "stopped", lastError: null, stoppedFromAccount: exit.fromAccount };
  if (exit.stopRequested) return end("stopped");
  if (exit.external) return end("external", exit.external);
  if (exit.unavailable) return end("unavailable", exit.unavailable);
  // Any other 78: a refused sign-in, or a setup the client can't start with; its own words say which.
  if (exit.code === STOPPED_FOR_GOOD_EXIT_CODE) return end("failed", exit.last || "The client stopped: its sign-in or its setup was refused (exit code 78). Its log says more.");
  if (exit.code === 127) return end("failed", exit.last || "No Bun was found to run the client.");
  if (exit.code === 0) return end("stopped");
  return end("failed", exit.last || `It exited (${exit.error ? exit.error.message : (exit.signal ?? exit.code)}).`);
}
