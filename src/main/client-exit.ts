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
import { CONNECT_NAME } from "../shared/app-name";
import type { LocalClientState, StoppedFromAccount } from "../shared/bridge";

/** The exit code of a client that stopped for good (see above). */
export const STOPPED_FOR_GOOD_EXIT_CODE = 78;

/**
 * The lines that say a client stops because its account's settings shut it down or removed it. Each client writes
 * them after its tag (`[otti-worker]`, `[otti-browser]`, or the `r5d-` names of earlier releases), which the time may
 * precede:
 * - the worker: "Shut down from your account: this worker stops; …" (or remote) when it begins to stop, and
 *   "Shut down: …" once it stopped; "Removed from your account: …" and "Removed: …" for a removal; and "This worker
 *   was removed from your account, …" (or remote) when a start finishes a removal that its last run left unfinished;
 * - the browser: "Shut down from your account: …" and "Shut down: …", also when it is removed.
 * Earlier releases wrote "Shut down from your account's settings: …", which matches too. The worker's life vest names
 * every reason in one line of its own ("… or it was shut down or removed from your account: its own last lines say
 * which"), which matches none of them.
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

/** Lines that say nothing of why a client stopped: the worker's life vest's, that it is on, and its line after an exit
 * with 78, which names every reason and leaves it to the worker's own lines ("its own last lines say which"); its
 * keeper's "stopping: …"; and the worker's about its shell. */
const NO_REASON = [/\[[\w.-]*life-vest\] (?:life vest on for|the (?:worker|remote) stopped for good)\b/, /\[[\w.-]*keeper(?: \d+)?\] stopping: /, /\[[\w.-]+\] Agent commands and terminals run in /];

/** The words of a failure: the client's last lines that say why it stopped, without their times. Indented lines
 * (commands it suggests, stack frames) and lines that name no reason are left out. */
export function failureWords(lines: readonly string[], count = 3): string {
  return lines
    .map((line) => line.replace(LINE_TIME, ""))
    .filter((line) => line.trim() !== "" && !/^\s/.test(line) && !NO_REASON.some((pattern) => pattern.test(line)))
    .slice(-count)
    .join(" ")
    .trim();
}

/**
 * The app's words for the failures whose own words say what only someone starting the client by hand can change, by
 * a pattern of the client's words: the app chooses the client's options itself.
 * - The worker on Windows, when Git for Windows can't work in its folder because the path is too long, with a user
 *   folder of a very long name. Its words ask for a shorter `--root`.
 * - The worker on Windows, when its keeper's socket fits nowhere: AF_UNIX takes a path of 107 bytes at most there,
 *   and the socket's path is too long both beside the worker's state, in the app's folder in the user's profile, and
 *   in the account's folder in %ProgramData%, which the worker uses when the first is too long. Its words name both
 *   paths and a shorter `--root`.
 * - A worker of an earlier release on Windows, which knew only the first place, when the user's profile has a long
 *   path (a folder name of 19 bytes or more): its words ask for a shorter `--root`. The app installs the worker release
 *   the server names, so a later one comes with the server's next release.
 * - Octomerge Connect, when one that somebody started in a terminal runs with the same sign-in, as people on Windows did
 *   until 0.1.18: its words offer a `--config-dir` as another way.
 */
const APP_WORDS: ReadonlyArray<{ pattern: RegExp; words: (match: RegExpExecArray) => string }> = [
  {
    pattern: /Git for Windows takes no checkout whose Git folder has so long a path: the worker's folder (.+?) makes it (\d+) characters too long/,
    words: (match) => `The worker can't run on this computer: its folder ${match[1]} has a path that is ${match[2]} characters too long for Git for Windows, because your user folder has a long name.`,
  },
  {
    pattern: /Windows takes at most (\d+) bytes for the path of the keeper's socket, and neither place for it is that short/,
    words: (match) =>
      `The remote can't run on this computer: Windows takes at most ${match[1]} bytes for the path of its socket, and both places for one have longer paths here, in your user folder and in %ProgramData% (its log names them). With %ProgramData% at its usual C:\\ProgramData it would fit.`,
  },
  {
    pattern: /The keeper's socket .+ is \d+ bytes long, and Windows takes at most (\d+): start the remote with a shorter --root/,
    words: (match) =>
      `The remote can't start on this computer yet: Windows takes at most ${match[1]} bytes for the path of its socket, and its path in your user folder is longer. Later releases of the remote keep the socket elsewhere: it starts once your server offers one.`,
  },
  {
    pattern: /Octomerge Connect already runs with the sign-in in .+ \(process (\d+)\)/,
    words: (match) => `${CONNECT_NAME} already runs on this computer, started outside the app (process ${match[1]}). Stop it there, then start it here.`,
  },
];

/** A failure as the app shows it: the client's own words (`failureWords`, or a line that says its start failed), or the
 * app's where those name what only someone starting it by hand can change (`APP_WORDS`). */
export function failureText(words: string): string {
  for (const { pattern, words: appWords } of APP_WORDS) {
    const match = pattern.exec(words);
    if (match) return appWords(match);
  }
  return words;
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
  if (exit.code === STOPPED_FOR_GOOD_EXIT_CODE)
    return end("failed", exit.last ? failureText(exit.last) : "The client stopped: its sign-in or its setup was refused (exit code 78). Its log says more.");
  if (exit.code === 127) return end("failed", exit.last || "No Bun was found to run the client.");
  if (exit.code === 0) return end("stopped");
  // Ended from outside, such as by a system short of memory, or crashed: its last lines tell of its work, not of that.
  if (exit.signal) return end("failed", `It stopped unexpectedly (${exit.signal}).`);
  return end("failed", failureText(exit.last) || `It exited (${exit.error ? exit.error.message : exit.code}).`);
}
