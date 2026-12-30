import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { app } from "electron";
import { CONNECT_NAME } from "../shared/app-name";
import type { ClientStartOptions, LocalClientKind, LocalClientState, LocalClientStatus, StoppedFromAccount } from "../shared/bridge";
import { appPath } from "./build-info";
import { clientEnd, failureText, failureWords, stoppedFromAccountIn } from "./client-exit";
import { describeError, requestJson } from "./http";
import { log, RotatingLog } from "./log";
import { binIn, clientEnvironment, installedVersionIn, installVerifiedPackages } from "./install";
import { ensureGit, ensureNodeRuntime, ensureRuntime, hasGitBash, ownGitDirectory, type BunRuntime, type NodeRuntime } from "./runtime";
import type { ClientRelease } from "./server-info";
import { consentCovers, rememberConsent, settings, updateSettings } from "./settings";
import { ASKS_WORKER_FOLDER, folderIn, folderProblem, otherFolderFrom, rememberWorkerFolder, workerFolder, workerFolderAsked } from "./worker-folder";
import {
  appStateFolder,
  appWorkerRoot,
  browserResourceId,
  computerLabel,
  findWorkersOnThisComputer,
  isWorkerKind,
  readAgentsAtWork,
  readListedBrowsers,
  readListedWorkers,
  thisComputersBrowserLabel,
  WORKER_KINDS,
  workerRunningIn,
  workerStateDirectory,
  workspaceIn,
  type ListedWorker,
  type ThisComputersWorker,
  type WorkerKind,
} from "./this-computer";

const KINDS: readonly LocalClientKind[] = [...WORKER_KINDS, "browser", "connect"];
/** What `startTogether` starts: the person's coding agents, what runs their commands, and their browser. */
const TOGETHER: readonly LocalClientKind[] = ["connect", "worker", "browser"];
/** The clients of `startTogether` in the one question about them: what each does for the agents. */
const TOGETHER_FOR: Partial<Record<LocalClientKind, string>> = {
  connect: `${CONNECT_NAME}, which runs the coding agents you have on this computer`,
  worker: "a worker, which runs their commands and keeps your projects",
  browser: "a browser client, which opens a Chrome of their own when they need one",
};
/** How long a stop waits after SIGINT before SIGTERM, and after SIGTERM before SIGKILL. The worker and the browser on
 * Windows, which get Ctrl+C, have as long altogether before the end by force. */
const STOP_GRACE_MS = 10_000;
/** How often a starting worker is looked up in the server's list of workers. */
const SERVER_CHECK_MS = 10_000;
/** How often the app looks for the account's workers on this computer. */
const THIS_COMPUTER_CHECK_MS = 30_000;
/** How old the server's list of workers may be for a check the person asked for (a start, a menu). */
const FRESH_LIST_MS = 5_000;
/** How long after the app's own worker stopped its state folder's locks still count as the app's (its processes
 * release them a moment after the one the app started exits). */
const OWN_WORKER_GRACE_MS = 30_000;
/** How long the app keeps what it found of its worker's workspace (the folder only appears at its first start). */
const OWN_WORKSPACE_READ_MS = 5_000;
/** How often a running browser whose label the server hasn't told yet is looked up again (when a menu asks). */
const BROWSER_LOOKUP_MS = 10_000;
/** How often, and at most how long, the app looks whether the worker an earlier run of the app started has released
 * its state folder (its processes release their locks a moment after the one the app watched exits), before it
 * starts its own worker there. */
const EARLIER_RUN_RELEASE_CHECK_MS = 1_000;
const EARLIER_RUN_RELEASE_MS = 30_000;

/** Why a client is stopped that an earlier run of the app started and this run took over: it stopped by itself, as
 * such a client does once it can't write its output to the run that started it, and the app doesn't start it again
 * because it isn't set to start with the app. */
const EARLIER_RUN_ENDED =
  "It stopped: an earlier run of the app started it and ended without stopping it, so it lost its connection to the app. Start it to run it again.";

/** A process, started outside the app, that holds the state folder of the app's own worker (or of its remote): an
 * earlier run's the app couldn't take back (Windows can't tell its processes apart), or one started by hand with the
 * app's root. */
interface HeldWorker {
  label: string;
  pid: number;
}
type HeldWorkers = Record<WorkerKind, HeldWorker | null>;

/** Why the app doesn't start its worker (or remote) while another process holds its state; `waiting`: the app starts its
 * own once that process stops (it is set to start with the app). */
function heldReason(kind: WorkerKind, held: HeldWorker, waiting = false): string {
  return `Another process (PID ${held.pid}) runs the app's ${kind} with its state folder, so the app doesn't start a second copy. ${waiting ? `The app starts the ${kind} once that process stops.` : `Start ${kind} comes back once that process stops.`}`;
}

/** Why `kind` can't run on this computer, whatever release the server offers; null for a client that can. Octomerge Connect
 * refuses to start on Windows. */
function unsupportedHere(kind: LocalClientKind): string | null {
  return kind === "connect" && process.platform === "win32" ? `${CONNECT_NAME} doesn't run on Windows yet. Run it in WSL.` : null;
}

/** What the remote's card says while agents' commands run in PowerShell, for want of Git Bash. */
const POWERSHELL_NOTE = "Agents' commands run in PowerShell. To run them in Git Bash, install Git for Windows and start the remote again.";

/** Output that says the client connected to the server, and that its start failed (its life
 * vest may restart it, so the process stays up while it fails). */
const CONNECTED_PATTERNS: Record<LocalClientKind, RegExp[]> = {
  worker: [/Worker connected:/],
  remote: [/Remote connected:/],
  browser: [/\bConnected to https?:\/\/\S+ \(/],
  connect: [/\bConnected to https?:\/\/\S+ as /, /\bRegistered again with https?:\/\//],
};
const FAILURE_PATTERNS: Record<LocalClientKind, RegExp[]> = {
  worker: [/Worker startup failed/],
  remote: [/Worker startup failed/],
  browser: [/Browser startup failed/, /Browser keeper startup failed/],
  connect: [/Another computer of yours is connected/],
};

/** Output that says another copy of the client already runs on this computer with the same state. */
const EXTERNAL_PATTERNS = [/is already running \(PID/i, /still runs with the same --root/i, /workspace lock .* is held by/i];
/** Output that says this computer can't run the browser. */
const UNAVAILABLE_PATTERNS = [/Google Chrome could not be found/i, /Install stable Google Chrome/i];

/** A client the app started, recorded so that a later run finds it after a crash or a force quit. */
interface RunningRecord {
  kind: LocalClientKind;
  server: string;
  pid: number;
  startedAt: string;
  label: string | null;
  /** Octomerge Connect's: the folder it keeps its sign-in in (null or absent: its own). */
  folder?: string | null;
}

/** What a supervisor asks the person and tells them, in native dialogs. */
export interface Person {
  /** A question with Allow, `decline` and, where something in it can be changed first, `other`. */
  confirm(message: string, detail: string, decline: string, other?: string): Promise<boolean | "other">;
  /** Lets them choose a folder, from `start` on; null when they closed the dialog. */
  chooseFolder(start: string): Promise<string | null>;
  tell(message: string, detail: string): Promise<void>;
}

/** The server a supervisor runs clients for, and its sign-in as the app last checked it. */
export interface ClientServer {
  origin: string;
  /** The sign-in's token for the server; null while signed out. */
  token(): string | null;
  signedIn(): boolean;
  /** Whether the sign-in may run a worker here (Full access). */
  canRunWorker(): boolean;
  /** Whether the sign-in may connect a browser. */
  canRunBrowser(): boolean;
  /** Waits for a sign-in of Octomerge Connect that was asked for with the app's, while it is under way. */
  connectSignedIn(): Promise<void>;
}

/** Octomerge Connect's own folder, where it keeps its sign-in unless it is told another, and its settings in a folder. */
const SHARED_CONNECT_FOLDER = path.join(os.homedir(), ".otti-connect");
const CONNECT_SETTINGS = "connect.json";

/** What Octomerge Connect saved in a folder; nothing where there is none, or it can't be read. */
function readConnectSettings(folder: string): { baseUrl?: unknown; token?: unknown } {
  try {
    const saved: unknown = JSON.parse(fs.readFileSync(path.join(folder, CONNECT_SETTINGS), "utf8"));
    return saved && typeof saved === "object" ? saved : {};
  } catch {
    return {};
  }
}

/** The clients every server's supervisor started, in one file of the app's: a later run finds them there. */
function recordsFile(): string {
  return path.join(app.getPath("userData"), "clients-running.json");
}

function readRecords(): RunningRecord[] {
  try {
    const value = JSON.parse(fs.readFileSync(recordsFile(), "utf8")) as unknown;
    const records = Array.isArray(value) ? value.filter((record): record is RunningRecord => !!record && typeof record.pid === "number" && typeof record.kind === "string" && typeof record.server === "string") : [];
    // What ran as the app's worker on Windows until 0.1.17 was the remote that these settings name (`withWindowsRemotes`).
    return records.map((record) => (record.kind === "worker" && record.label && record.label === settings().remoteLabels[record.server] ? { ...record, kind: "remote" } : record));
  } catch {
    return [];
  }
}

/** Changes the records in one step (read, change, write): each server's supervisor changes only its own. */
function updateRecords(change: (records: RunningRecord[]) => RunningRecord[]): void {
  try {
    fs.writeFileSync(recordsFile(), `${JSON.stringify(change(readRecords()), null, 2)}\n`, { mode: 0o600 });
  } catch {
    // The record only helps a later run.
  }
}

interface ClientProcess {
  kind: LocalClientKind;
  state: LocalClientState;
  child: ChildProcess | null;
  /** A client an earlier run of the app started and left running (its process group's PID). */
  adoptedPid: number | null;
  version: string | null;
  label: string | null;
  startedAt: string | null;
  lastError: string | null;
  /** It stopped because its account's settings shut it down or removed it (client-exit.ts); null otherwise. */
  stoppedFromAccount: StoppedFromAccount | null;
  stopRequested: boolean;
  /** A start is under way (installing, or about to spawn). */
  launching: boolean;
  /** The last lines of output, for an error message when it exits. */
  recent: string[];
  log: RotatingLog;
  /** The check of the server's list of workers while a worker starts. */
  startedTimer: NodeJS.Timeout | null;
  stopTimers: NodeJS.Timeout[];
  exited: Promise<void> | null;
  /** Octomerge Connect's: the folder it keeps its sign-in in while it runs (null: its own, `~/.otti-connect`). */
  folder: string | null;
}

/** The default label of the app's worker, or its remote, which the server accepts (letters, digits, `_`, `.` and `-`, at
 * most 63 characters): this computer's name followed by `-desktop`, or `-remote`. Each is a worker of its own, apart
 * from any started with otti-worker on this computer. */
export function defaultWorkerLabel(kind: WorkerKind = "worker"): string {
  return kind === "remote" ? computerLabel("remote", "remote") : computerLabel("desktop", "desktop");
}

/** The folder name of a server's clients: its host (and port). */
function serverKey(origin: string): string {
  const url = new URL(origin);
  return url.host.replace(/[^A-Za-z0-9.-]+/g, "_");
}

/**
 * Runs this computer's clients for one server: installs the front doors (@octomerge/otti-worker
 * with @octomerge/otti, @octomerge/otti-browser, and Octomerge Connect) at the server's target release
 * into the app's own folder, and starts them with the app's executable acting as Node, as their
 * bins expect; on Windows as a terminal does (`client-console.ts`). The worker keeps
 * its state in a root of its own (`appWorkerRoot`), apart from any worker started with
 * otti-worker, and so does the remote, which is otti-worker too (`--remote`), beside the
 * worker or without it; the browser uses its default state, so a later start by hand finds
 * the same browser. They keep updating themselves.
 *
 * The app keeps one supervisor for each server it keeps, so each server's clients run whichever
 * server the window shows. Everything they keep is the server's own: the installs and logs, the
 * worker's and the browser's state, and Octomerge Connect's sign-in (`connectFolder`).
 */
export class Supervisor extends EventEmitter<{ clients: [LocalClientStatus[]] }> {
  private readonly processes = new Map<LocalClientKind, ClientProcess>();
  private installing: Promise<void> = Promise.resolve();
  /** Servers and clients the person declined in this run: only a start of theirs (a click, the tray) asks again, never
   * a page by itself. */
  private declined = new Set<string>();
  /** The questions open now (`consent`): what asks about the same client meanwhile gets the same answer. */
  private readonly asking = new Map<LocalClientKind, Promise<boolean>>();
  private release: { origin: string; value: ClientRelease | null; at: number } | null = null;
  /** The account's workers that run on this computer, as the last check found them: the web app's lists mark them
   * "this computer". */
  private here: ThisComputersWorker[] = [];
  /** The processes that hold the state folder of the app's own worker, or its remote, while the app doesn't run it, as
   * the last check found them (shown as that client's state then). */
  private held: HeldWorkers = { worker: null, remote: null };
  /** The server's list of the account's workers, as the last check read it (null: unreadable). */
  private listed: { origin: string; at: number; workers: ListedWorker[] | null } | null = null;
  private checking: Promise<void> | null = null;
  private checkedAt = 0;
  /** The state folders of the worker and the remote the app runs (or ran): while one runs, and after it stopped until
   * its locks are released (at most OWN_WORKER_GRACE_MS), what runs there is the app's own, never one started without
   * it. */
  private readonly ownWorkers = new Map<WorkerKind, { directory: string; stoppedAt: number | null }>();
  /** When the server was last asked for the running browser's label. */
  private browserLookupAt = 0;

  /** When the app last looked for its worker's workspace (`ownWorkspace`), and what it found. */
  private ownWorkspaceRead: { directory: string; at: number; workspace: string | null } | null = null;
  /**
   * The clients the app means to start as soon as nothing else runs them: a start with the app (`autoStart`) that
   * found the client an earlier run of the app started still running, or another process holding the worker's
   * state. Such a client from an earlier run stops by itself at its next line of output, which no longer reaches the
   * app; the app then starts its own (`startWhenFree`), never a second one beside it. A start or a stop of the
   * person's, a sign-out and switching off "Start with the app" forget it.
   */
  private readonly waitingToStart = new Set<LocalClientKind>();
  /** The clients `startWhenFree` waits for now. */
  private readonly startingWhenFree = new Set<LocalClientKind>();
  /** Taking over the clients an earlier run left running (`adoptOrphans`): a start with the app waits for it. */
  private readonly adopted: Promise<void>;
  private readonly checkTimer: NodeJS.Timeout;
  /** The app no longer keeps the server: nothing more is started, checked or reported. */
  private disposed = false;
  readonly origin: string;

  constructor(
    private readonly server: ClientServer,
    private readonly loadRelease: (origin: string, token: string) => Promise<ClientRelease | null>,
    private readonly person: Person,
    /** Where another server's Octomerge Connect keeps its sign-in now, if one runs (`connectFolder`). */
    private readonly connectFoldersInUse: () => Array<string | null>,
  ) {
    super();
    this.origin = server.origin;
    for (const kind of KINDS)
      this.processes.set(kind, {
        kind,
        state: unsupportedHere(kind) ? "unavailable" : "not-installed",
        child: null,
        adoptedPid: null,
        version: null,
        label: null,
        startedAt: null,
        lastError: unsupportedHere(kind),
        // A client its settings on the server stopped in an earlier run stays stopped, and says why.
        stoppedFromAccount: settings().stoppedFromAccount[server.origin]?.[kind]?.stop ?? null,
        stopRequested: false,
        launching: false,
        recent: [],
        log: this.logFor(kind),
        startedTimer: null,
        stopTimers: [],
        exited: null,
        folder: null,
      });
    this.refreshInstalled();
    // Clients an earlier run left are the app's own: adopt them before looking at what holds the app's worker's state.
    this.adopted = this.adoptOrphans().catch((error: unknown) => log.warn("Can't look for the clients an earlier run started:", describeError(error)));
    void this.adopted.then(() => this.checkThisComputer());
    this.checkTimer = setInterval(() => void this.checkThisComputer(), THIS_COMPUTER_CHECK_MS);
    this.checkTimer.unref?.();
  }

  /** The app no longer keeps the server (its clients stopped first): the supervisor stops looking and reporting. */
  dispose(): void {
    this.disposed = true;
    this.waitingToStart.clear();
    clearInterval(this.checkTimer);
    this.removeAllListeners();
  }

  /** Whether `pid` is a client this app started: alive, and running the app's client launcher. On
   * Windows a process list names only the executable, which the app's own helper processes share,
   * so nothing is recognized there. */
  private async isOurClient(pid: number): Promise<boolean> {
    if (pid === process.pid || process.platform === "win32") return false;
    try {
      process.kill(pid, 0);
    } catch {
      return false;
    }
    const command = await new Promise<string>((resolve) => {
      if (process.platform === "linux") {
        fs.readFile(`/proc/${pid}/cmdline`, "utf8", (error, text) => resolve(error ? "" : text.replace(/\0/g, " ")));
        return;
      }
      const child = spawn("ps", ["-o", "command=", "-p", String(pid)], { stdio: ["ignore", "pipe", "ignore"] });
      let output = "";
      child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
      child.once("error", () => resolve(""));
      child.once("exit", () => resolve(output));
    });
    // The worker's and browser's launcher, or a client run from the app's own client folders (Octomerge Connect on Node.js).
    return command.includes("client-host.cjs") || command.includes(path.join(app.getPath("userData"), "clients"));
  }

  /** Clients an earlier run started and that still run (after a crash or a force quit) are shown as
   * running again, and Stop stops them. */
  private async adoptOrphans(): Promise<void> {
    const gone = new Set<number>();
    for (const record of readRecords()) {
      if (record.server !== this.origin) continue;
      if (!(await this.isOurClient(record.pid))) {
        gone.add(record.pid);
        continue;
      }
      const entry = this.processes.get(record.kind);
      if (this.disposed || !entry || entry.child || entry.adoptedPid) continue;
      entry.adoptedPid = record.pid;
      entry.folder = typeof record.folder === "string" ? record.folder : null;
      // It runs: nothing keeps it stopped.
      this.rememberStoppedFromAccount(record.kind, null);
      this.set(record.kind, { state: "running", label: record.label, startedAt: record.startedAt, lastError: `Started by an earlier run of the app (PID ${record.pid}).`, stoppedFromAccount: null });
      if (isWorkerKind(record.kind) && record.label) this.ownWorkers.set(record.kind, { directory: workerStateDirectory(this.rootOf(record.kind), record.server, record.label), stoppedAt: null });
      if (record.kind === "browser" && !record.label) void this.learnBrowserLabel();
      const watch = setInterval(async () => {
        if (entry.adoptedPid !== record.pid) return clearInterval(watch);
        if (await this.isOurClient(record.pid)) return;
        // A stop of the person's (`stopAdopted`) that is under way, or saw it go first, says what happened.
        if (entry.adoptedPid !== record.pid || entry.state === "stopping") return clearInterval(watch);
        clearInterval(watch);
        entry.adoptedPid = null;
        updateRecords((records) => records.filter((item) => item.pid !== record.pid));
        this.ownWorkerStopped(record.kind);
        this.earlierRunEnded(record.kind, record.pid);
      }, 3_000);
    }
    // Only this server's records: the other servers' supervisors look after theirs.
    if (gone.size) updateRecords((records) => records.filter((record) => record.server !== this.origin || !gone.has(record.pid)));
  }

  /**
   * A client an earlier run of the app started, which this run took over (`adoptOrphans`), stopped by itself: its
   * output went to the run that started it, so it ends at its next line once that run is gone. The app starts its
   * own when it means to (`waitingToStart`), as soon as nothing of the earlier one holds its state; otherwise the
   * client stays stopped, and its status says why.
   */
  private earlierRunEnded(kind: LocalClientKind, pid: number): void {
    const entry = this.processes.get(kind)!;
    if (this.waitingToStart.has(kind)) {
      log.info(`The ${kind} for ${this.origin} that an earlier run of the app started (PID ${pid}) has stopped: starting the app's own now.`);
      void this.startWhenFree(kind);
      return;
    }
    log.info(`The ${kind} for ${this.origin} that an earlier run of the app started (PID ${pid}) has stopped.`);
    this.set(kind, { state: entry.version ? "stopped" : "not-installed", startedAt: null, lastError: EARLIER_RUN_ENDED, stoppedFromAccount: null });
  }

  /**
   * Starts `kind` as the app means to (`waitingToStart`) once nothing else runs it: for the worker and the remote, once
   * its state folder's locks name no process that runs (an earlier run's worker releases them a moment after its launcher
   * exits). It looks every EARLIER_RUN_RELEASE_CHECK_MS, for at most EARLIER_RUN_RELEASE_MS; a process that still
   * holds the state then is shown as running outside the app (`held`), and the start follows once it stops
   * (`applyFound`). Its status says "starting" meanwhile.
   */
  private async startWhenFree(kind: LocalClientKind): Promise<void> {
    const entry = this.processes.get(kind)!;
    if (this.disposed || this.startingWhenFree.has(kind) || this.active(entry)) return;
    this.startingWhenFree.add(kind);
    try {
      this.set(kind, { state: "starting", startedAt: null, lastError: null, stoppedFromAccount: null });
      if (isWorkerKind(kind)) {
        const directory = workerStateDirectory(this.rootOf(kind), this.origin, this.workerLabel(kind));
        for (const until = Date.now() + EARLIER_RUN_RELEASE_MS; Date.now() < until; ) {
          let holder: number | null;
          try {
            holder = await workerRunningIn(directory);
          } catch {
            holder = null;
          }
          if (holder === null) break;
          await new Promise((resolve) => setTimeout(resolve, EARLIER_RUN_RELEASE_CHECK_MS));
          if (this.disposed || !this.waitingToStart.has(kind) || this.active(entry)) return;
        }
      }
      if (this.disposed || !this.waitingToStart.has(kind) || this.active(entry)) return;
      this.waitingToStart.delete(kind);
      await this.start(kind);
      // Refused: a process that holds the worker's state still runs. The start follows once it stops.
      if (isWorkerKind(kind) && !this.active(entry) && this.held[kind] && !this.disposed) this.waitingToStart.add(kind);
    } finally {
      this.startingWhenFree.delete(kind);
      // Nothing started it: it is stopped (a start shows its own state).
      if (!this.active(entry) && entry.state === "starting") this.set(kind, { state: entry.version ? "stopped" : "not-installed" });
    }
  }

  /** Each server's clients log on their own: logs/<server>/<client>.log. */
  private logFor(kind: LocalClientKind): RotatingLog {
    return new RotatingLog(path.join(serverKey(this.server.origin), kind));
  }

  /** Each client of a server has its own folder, so installing one never touches another that runs. A remote that was the
   * app's worker before (`remoteLabels`) stays in the worker's: it starts from there without the server, too, and what it
   * left running finds its programs there. The worker beside it gets another one. */
  private prefix(kind: LocalClientKind): string {
    const kept = isWorkerKind(kind) && settings().remoteLabels[this.origin];
    return path.join(app.getPath("userData"), "clients", serverKey(this.origin), !kept ? kind : kind === "remote" ? "worker" : "worker-2");
  }

  private packageOf(kind: LocalClientKind, release: ClientRelease | null): string | null {
    // The remote is otti-worker too.
    const packaged = kind === "remote" ? "worker" : kind;
    return release?.packages[packaged] ?? { worker: "@octomerge/otti-worker", browser: "@octomerge/otti-browser", connect: "@octomerge/otti-connect" }[packaged];
  }

  private installedVersion(kind: LocalClientKind, name: string | null): string | null {
    return name ? installedVersionIn(this.prefix(kind), name) : null;
  }

  /** Updates what each idle client shows from what is installed for the server. */
  refreshInstalled(): void {
    for (const entry of this.processes.values()) {
      if (entry.child) continue;
      entry.version = this.installedVersion(entry.kind, this.packageOf(entry.kind, this.release?.value ?? null));
      if (entry.state === "not-installed" || entry.state === "stopped") entry.state = entry.version ? "stopped" : "not-installed";
    }
    this.emitStatuses();
  }

  /** Whether the person let `kind` run here for the server: they allowed its package, or it was installed under a
   * permission they gave (a server whose registry or packages changed since asks again when it starts). */
  private letIn(kind: LocalClientKind): boolean {
    const given = settings().clientConsent[this.origin];
    const name = this.packageOf(kind, this.release?.value ?? null);
    return !!given && ((name !== null && given.packages.includes(name)) || fs.existsSync(this.prefix(kind))) && (kind !== "worker" || workerFolderAsked(this.origin));
  }

  /** Whether `kind` starts with the app: it is set to, and the person let it in here. */
  private autoStartOf(kind: LocalClientKind): boolean {
    return settings().autoStart[this.origin]?.[kind] === true && this.letIn(kind);
  }

  /** Whether the app runs the client, or is about to: started, adopted from an earlier run, or starting. */
  private active(entry: ClientProcess): boolean {
    return !!entry.child || !!entry.adoptedPid || entry.launching;
  }

  status(kind: LocalClientKind): LocalClientStatus {
    const entry = this.processes.get(kind)!;
    // While the app doesn't run its worker, another process may hold the worker's state: the app shows that one.
    const held = isWorkerKind(kind) && !this.active(entry) ? this.held[kind] : null;
    // The app's own worker and remote are marked by their labels; the lists mark the account's other workers here besides.
    const others = kind === "worker" ? this.here.filter((worker) => !this.runsOwn(worker.label)) : null;
    return {
      kind,
      state: held ? "external" : entry.state,
      version: entry.version,
      targetVersion: kind === "connect" ? (this.release?.value?.connectVersion ?? null) : (this.release?.value?.targetVersion ?? null),
      // The app neither stops nor watches a process it didn't start: no PID of its own.
      pid: held ? null : (entry.child?.pid ?? entry.adoptedPid ?? null),
      // Of a worker that doesn't run, the label it starts with: a list shows its row all the same.
      label: held ? held.label : (entry.label ?? (isWorkerKind(kind) ? this.workerLabel(kind) : null)),
      startedAt: held ? null : entry.startedAt,
      lastError: held && isWorkerKind(kind) ? heldReason(kind, held, this.waitingToStart.has(kind)) : entry.lastError,
      stoppedFromAccount: !held && entry.state === "stopped" ? entry.stoppedFromAccount : null,
      autoStart: this.autoStartOf(kind),
      ...(kind === "worker" ? { workspace: this.ownWorkspace(entry, held) } : {}),
      ...(others ? { otherWorkersHere: others.map(({ label, wsl, workspace }) => ({ label, wsl, workspace })) } : {}),
    };
  }

  /** Whether the app runs its worker or its remote under `label`. */
  private runsOwn(label: string): boolean {
    return WORKER_KINDS.some((kind) => {
      const entry = this.processes.get(kind)!;
      return this.active(entry) && entry.label === label;
    });
  }

  /** The workspace of the app's worker while it runs, or of the process that runs it with its state (`held`): the
   * folder that holds the account's projects on this computer. Read at most every few seconds. */
  private ownWorkspace(entry: ClientProcess, held: HeldWorker | null): string | null {
    const label = held ? held.label : entry.state === "running" && this.active(entry) ? entry.label : null;
    if (!label) return null;
    const directory = workerStateDirectory(this.rootOf("worker"), this.origin, label);
    const cached = this.ownWorkspaceRead;
    // A folder found is kept a moment; none is looked for again at once (it appears at the worker's first start).
    if (cached && cached.workspace && cached.directory === directory && Date.now() - cached.at < OWN_WORKSPACE_READ_MS) return cached.workspace;
    const workspace = workspaceIn(directory);
    this.ownWorkspaceRead = { directory, at: Date.now(), workspace };
    return workspace;
  }

  /** The workspaces of the workers that run on this computer, the app's own first, as this computer reaches them:
   * the folders the web app may show and open in an editor. */
  workspaces(): Array<{ root: string; wsl: string | null }> {
    const own = this.status("worker").workspace;
    const found = [...(own ? [{ root: own, wsl: null }] : []), ...this.here.flatMap((worker) => (worker.workspace ? [{ root: worker.workspace, wsl: worker.wsl }] : []))];
    return found.filter((item, index) => found.findIndex((other) => other.root === item.root) === index);
  }

  statuses(): LocalClientStatus[] {
    return KINDS.map((kind) => this.status(kind));
  }

  private emitStatuses() {
    if (!this.disposed) this.emit("clients", this.statuses());
  }

  private set(kind: LocalClientKind, change: Partial<Pick<ClientProcess, "state" | "lastError" | "stoppedFromAccount" | "version" | "label" | "startedAt">>) {
    Object.assign(this.processes.get(kind)!, change);
    this.emitStatuses();
  }

  clientLog(kind: LocalClientKind): string {
    return this.processes.get(kind)?.log.tail() ?? "";
  }

  /** Sets whether `kind` starts with the app. Turned on for a client the person hasn't let in here yet, it asks them
   * now, as the client's start would, and stays off when they cancel: the app never asks about it when it starts.
   * `clicked`: a click of theirs turned it on, which asks again for what they declined before; what isn't theirs leaves
   * that off. */
  async setAutoStart(kind: LocalClientKind, autoStart: boolean, clicked = false): Promise<LocalClientStatus> {
    const origin = this.origin;
    if (autoStart && clicked) this.declined.delete(`${origin}\u0000${kind}`);
    if (autoStart && this.declined.has(`${origin}\u0000${kind}`)) return this.status(kind);
    if (autoStart && !this.letIn(kind)) {
      if (unsupportedHere(kind)) return this.status(kind);
      const release = await this.currentRelease(true);
      if (!release) throw new Error(`${origin} didn't say which client release to install.`);
      if ((await this.consent(kind, origin, release)) !== true) return this.status(kind);
    }
    updateSettings((current) => {
      current.autoStart[origin] = { ...current.autoStart[origin], [kind]: autoStart };
    });
    // No longer set to start with the app: it doesn't start once an earlier run's copy stops either.
    if (!autoStart) this.waitingToStart.delete(kind);
    this.emitStatuses();
    return this.status(kind);
  }

  /** The server's release for the clients, read at most every five minutes. */
  async currentRelease(force = false): Promise<ClientRelease | null> {
    const origin = this.origin;
    const token = this.server.token();
    if (!token) return null;
    if (!force && this.release?.origin === origin && Date.now() - this.release.at < 5 * 60_000) return this.release.value;
    const value = await this.loadRelease(origin, token);
    this.release = { origin, value, at: Date.now() };
    this.refreshInstalled();
    return value;
  }

  /**
   * Whether the person allows `origin` to install and run `kind` here, from the release's registry:
   * asked in a native dialog the first time, and again when the registry or the packages change.
   * The server's UI can't answer it: only the main process shows it. Null: they declined before in
   * this run, and no start of theirs asks again (`declined`), so they weren't asked. `open`: the
   * question about it that a start found open when it began, answered or not by now.
   */
  private async consent(kind: LocalClientKind, origin: string, release: ClientRelease, open = this.asking.get(kind)): Promise<boolean | null> {
    if (this.allowed(kind, release)) return true;
    // An answer about two clients counts for this one with the packages it was about.
    if (open) return (await open) && this.allowed(kind, release);
    if (this.declined.has(`${origin}\u0000${kind}`)) return null;
    return this.ask([kind], release);
  }

  /** Whether the person allowed everything `kind` installs at the release, from its registry, and where the worker keeps
   * the projects. */
  private allowed(kind: LocalClientKind, release: ClientRelease): boolean {
    return consentCovers(this.origin, release.registry, this.packageNames(kind, release)) && (kind !== "worker" || workerFolderAsked(this.origin));
  }

  /** Asks the person about `kinds` in one question, and keeps the answer for each of them: allowed, with the packages it
   * installs, as if it had been asked alone, or declined. What asks about one of them meanwhile waits for it. */
  private ask(kinds: LocalClientKind[], release: ClientRelease): Promise<boolean> {
    const origin = this.origin;
    const answer = this.answerTo(kinds, release)
      .then((allowed) => {
        for (const kind of kinds) {
          if (allowed) rememberConsent(origin, release.registry, this.packageNames(kind, release));
          else this.declined.add(`${origin}\u0000${kind}`);
        }
        if (!allowed) log.info(`Not installing the ${kinds.join(" and the ")} for ${origin}: the person cancelled.`);
        return allowed;
      })
      .finally(() => {
        for (const kind of kinds) this.asking.delete(kind);
      });
    for (const kind of kinds) this.asking.set(kind, answer);
    return answer;
  }

  /** The person's answer to the question. Where it names the worker's folder (`worker-folder.ts`), they can choose another
   * one first, and the question comes again with that. */
  private async answerTo(kinds: LocalClientKind[], release: ClientRelease): Promise<boolean> {
    if (!ASKS_WORKER_FOLDER || !kinds.includes("worker")) return (await this.person.confirm(...this.question(kinds, release, null))) === true;
    for (let folder = workerFolder(this.origin); ; ) {
      const answer = await this.person.confirm(...this.question(kinds, release, folder), "Change Folder…");
      if (!answer) return false;
      const chosen = answer === "other" ? await this.person.chooseFolder(await otherFolderFrom(folder)) : null, next = chosen === null ? folder : folderIn(chosen);
      // They closed that dialog.
      if (answer === "other" && chosen === null) continue;
      const problem = await folderProblem(next);
      if (problem) await this.person.tell("Choose another folder for your projects", problem);
      else if (answer === "other") folder = next;
      else {
        rememberWorkerFolder(this.origin, folder);
        return true;
      }
    }
  }

  /** The question: a short heading (Windows cuts a long one off, and a server's host name can be long), the details, and
   * the button that declines. */
  private question(kinds: LocalClientKind[], release: ClientRelease, folder: string | null): [message: string, detail: string, decline: string] {
    const host = new URL(this.origin).host;
    // What a worker's start downloads beside the packages (`launch`), and from where.
    const also = kinds.includes("worker") && process.platform === "win32" && !hasGitBash() ? "\nAlso: a copy of Git for Windows for the app itself, from github.com" : "";
    const projects = folder ? `Folder for your projects: ${folder}\n` : "";
    // Only `startTogether` asks about more than one. What follows from it comes first: a native dialog can't set it in
    // bold. The packages are in Settings: a newcomer, who meets this question first, can do nothing with their names.
    if (kinds.length > 1) {
      const programs = kinds.map((kind) => TOGETHER_FOR[kind]!);
      const last = programs.pop()!;
      const [count, list] = programs.length > 1 ? ["three", `${programs.join("; ")}; and ${last}`] : ["two", `${programs[0]}, and ${last}`];
      return [
        "Let your agents work on this computer?",
        `They can then run commands on this computer and use its files, as you can.\n\n${host} asks to install ${count} programs for that: ${list}.\n\n${projects}From: ${release.registry}${also}\nYou can withdraw this in Settings.`,
        "Not Now",
      ];
    }
    const kind = kinds[0]!;
    const names = { worker: "the worker", remote: "the remote", browser: "the browser client", connect: CONNECT_NAME };
    const what = {
      worker: "It will run commands and open terminals for your agents on this computer.",
      remote: "It will run commands and open terminals for your agents on this computer.",
      browser: "It will run a Chrome that your agents control on this computer.",
      connect: "It will run your coding agents on this computer for that server.",
    } as const;
    return [
      `Install ${names[kind]} on this computer?`,
      `${host} asks to install and run it here. ${what[kind]}\n\n${projects}Server: ${this.origin}\nPackages: ${this.packageNames(kind, release).join(", ")}\nFrom: ${release.registry}${also}\n\nYou can withdraw this in Settings.`,
      "Cancel",
    ];
  }

  /**
   * Starts Octomerge Connect, the worker and the browser, which together let the person's coding agents work on this
   * computer. One question asks for those the person didn't allow here yet. From then on each is on its own, as if it had
   * been asked alone: what it installs is asked again when that changes, and one that was declined when the person starts it.
   * `fromPerson` as in `start`.
   */
  async startTogether(fromPerson = false): Promise<LocalClientStatus[]> {
    const release = await this.currentRelease(true).catch(() => null);
    const kinds: LocalClientKind[] = [];
    for (const kind of TOGETHER) {
      // One that can't run here isn't asked about: a server that offers none, a sign-in without the access it needs, or a
      // worker whose state another process holds.
      if (unsupportedHere(kind) || (release && !this.packageNames(kind, release).length)) continue;
      if ((kind === "worker" && !this.server.canRunWorker()) || (kind === "browser" && !this.server.canRunBrowser()) || (await this.refusal(kind))) continue;
      // One they declined stays as it is, also where they allowed its packages for another since: the worker and the
      // remote have the same. A start that isn't theirs would be refused, which reads like a failure.
      if (!fromPerson && this.declined.has(`${this.origin}\u0000${kind}`)) continue;
      kinds.push(kind);
    }
    const toAsk = release ? kinds.filter((kind) => !this.allowed(kind, release) && !this.asking.has(kind)) : [];
    // Asked before they start: each start finds the question about its own client open, and waits for it.
    if (release && toAsk.length > 1) this.ask(toAsk, release).catch((error: unknown) => log.warn("Can't ask about the agents, the worker and the browser:", describeError(error)));
    for (const kind of kinds) this.start(kind, {}, fromPerson).catch((error: unknown) => log.error(`Starting the ${kind} failed:`, error));
    return TOGETHER.map((kind) => this.status(kind));
  }

  /** Withdraws what the server was allowed to install and run here; the clients started for it stop. */
  async revokeConsent(): Promise<void> {
    const origin = this.origin;
    await this.stopAll();
    updateSettings((current) => {
      delete current.clientConsent[origin];
      if (current.autoStart[origin]) delete current.autoStart[origin];
      if (current.stoppedFromAccount[origin]) delete current.stoppedFromAccount[origin];
    });
    this.emitStatuses();
  }

  /** The packages `kind` installs at the server's release: what the person allows. */
  private packageNames(kind: LocalClientKind, release: ClientRelease): string[] {
    return this.wantedPackages(kind, release).map(({ name }) => name);
  }

  /** What `kind` installs at the server's release: the front doors and their versions. */
  private wantedPackages(kind: LocalClientKind, release: ClientRelease): Array<{ name: string; version: string }> {
    const wanted: Array<{ name: string; version: string }> = [];
    const add = (name: string | null, version: string | null) => {
      if (name && version) wanted.push({ name, version });
    };
    if (isWorkerKind(kind)) {
      add(release.packages.worker, release.targetVersion);
      add(release.packages.cli, release.targetVersion);
    } else if (kind === "browser") add(release.packages.browser, release.targetVersion);
    else add(release.packages.connect, release.connectVersion);
    return wanted;
  }

  /**
   * Installs what `kind` needs at the server's release into its own folder: every package of the
   * client is downloaded from the registry and checked against its SHA-512 integrity first (the
   * server's when it gives them, else the registry's metadata), then npm installs the verified
   * archives without running any package scripts.
   */
  private async install(kind: LocalClientKind, release: ClientRelease, runtime: BunRuntime, systemOrOwnNode: NodeRuntime): Promise<void> {
    const wanted = this.wantedPackages(kind, release);
    if (!wanted.length) throw new Error(kind === "connect" ? `This server offers no ${CONNECT_NAME}.` : "This server names no client release.");
    if (wanted.every(({ name, version }) => this.installedVersion(kind, name) === version)) return;
    const processLog = this.processes.get(kind)!.log;
    const log = (text: string) => processLog.write(text.endsWith("\n") ? text : `${text}\n`);
    await installVerifiedPackages({
      prefix: this.prefix(kind),
      registry: release.registry,
      packages: wanted,
      expected: release.integrity,
      revision: release.revision,
      node: systemOrOwnNode,
      env: (node) => this.clientEnvironment(runtime, node),
      log,
      ...(isWorkerKind(kind) ? { ptyHelper: path.join("node_modules", "@ricsam", "r5d-worker", "dist", "mjs", "runtime", "pty-host.mjs") } : {}),
    });
    for (const { name, version } of wanted) if (this.installedVersion(kind, name) !== version) throw new Error(`${name}@${version} didn't install.`);
  }

  /** The environment of the clients: the person's own, with the Bun the app chose first on PATH and
   * nothing that would make a client use another sign-in than the machine's saved one. */
  private clientEnvironment(runtime: BunRuntime, node?: NodeRuntime | null): NodeJS.ProcessEnv {
    return clientEnvironment([path.dirname(runtime.path), node?.binDirectory, ownGitDirectory()]);
  }

  /** The bin file a front door's package names for its command. */
  private binOf(kind: LocalClientKind, name: string): string {
    return binIn(this.prefix(kind), name);
  }

  /** Starts `kind` for the server. `fromPerson`: a click of theirs starts it (in the window, a menu or the tray), which
   * asks again for what they declined before. `checked`: the caller looked just now at what holds the app's worker's
   * state (`refusal`), so the start goes ahead at once and answers "installing". */
  async start(kind: LocalClientKind, options: ClientStartOptions = {}, fromPerson = false, checked = false): Promise<LocalClientStatus> {
    if (fromPerson) {
      this.declined.delete(`${this.origin}\u0000${kind}`);
      // The person's start answers now, and a start the app waited to make is no longer needed.
      this.waitingToStart.delete(kind);
    }
    const process_ = this.processes.get(kind);
    if (!process_) throw new Error("Unknown client.");
    if (this.disposed || unsupportedHere(kind)) return this.status(kind);
    if (process_.launching || process_.adoptedPid) return this.status(kind);
    if (process_.child) {
      // A client that runs but fails to start (its life vest restarting it) is stopped and started afresh.
      if (process_.state !== "failed") return this.status(kind);
      await this.stop(kind);
    }
    // Started again, it no longer stays stopped for its account's settings, and starts with the app again if it is set
    // to. Only a start of the person's gets here for such a client: auto-start leaves it alone.
    process_.stoppedFromAccount = null;
    this.rememberStoppedFromAccount(kind, null);
    process_.launching = true;
    // The answer to a question about it that is open now is this start's, also when it comes before the start needs it.
    const question = this.asking.get(kind);
    let refused = false;
    try {
      // Another process that holds the app's worker's state answers the start: a second copy of it can't run.
      refused = isWorkerKind(kind) && !checked && (await this.checkHeld(kind, options.label)) !== null;
      if (!refused) return await this.launch(kind, process_, options, question);
    } finally {
      process_.launching = false;
    }
    log.info(`Not starting the ${kind}: another process (PID ${(isWorkerKind(kind) && this.held[kind]?.pid) || "unknown"}) holds its state.`);
    this.emitStatuses();
    return this.status(kind);
  }

  /**
   * Whether a start of `kind` is refused before anything installs: the worker, or the remote, while another process
   * holds its state, since a second copy of it can't run. Answers the refused start's status (`external`, with why), or
   * null. Workers started outside the app with state of their own never refuse it.
   */
  async refusal(kind: LocalClientKind, options: ClientStartOptions = {}): Promise<LocalClientStatus | null> {
    const entry = this.processes.get(kind);
    // A start of the app's own worker that runs, or is starting, answers with it (start).
    if (!isWorkerKind(kind) || !entry || entry.launching || entry.adoptedPid || (entry.child && entry.state !== "failed")) return null;
    return (await this.checkHeld(kind, options.label)) ? this.status(kind) : null;
  }

  /** The statuses as they are, and a new look at this computer's workers when the last is a few seconds old (the UI
   * asks when it shows them); what it finds follows as a "clients" event. A running browser whose label the server
   * hasn't told yet is looked up again. */
  statusesChecked(): LocalClientStatus[] {
    if (!this.checking && Date.now() - this.checkedAt > 3_000) void this.checkThisComputer(true);
    const browser = this.processes.get("browser")!;
    if (this.active(browser) && browser.state === "running" && !browser.label && Date.now() - this.browserLookupAt > BROWSER_LOOKUP_MS) void this.learnBrowserLabel();
    return this.statuses();
  }

  /**
   * Learns the label the server lists this computer's browser by (the status's `label`, which marks its rows "this
   * computer" in the web app): the browser that its state folder's binding names, as `GET /api/user/browsers` lists
   * it. The browser says neither its label nor its ID in its output.
   */
  private async learnBrowserLabel(): Promise<void> {
    const entry = this.processes.get("browser")!;
    const origin = this.origin;
    const token = this.server.token();
    if (!token || !this.active(entry)) return;
    this.browserLookupAt = Date.now();
    let label: string | null;
    try {
      const result = await requestJson(`${origin}/api/user/browsers`, { headers: { authorization: `Bearer ${token}` }, timeoutMs: 10_000 });
      if (!result.ok) return;
      label = thisComputersBrowserLabel(readListedBrowsers(result.body), browserResourceId(origin));
    } catch {
      return;
    }
    if (!label || this.disposed || !this.active(entry) || entry.label === label) return;
    this.set("browser", { label });
    // A later run that adopts it keeps the label.
    const pid = entry.child?.pid ?? entry.adoptedPid;
    if (pid) updateRecords((records) => records.map((record) => (record.pid === pid ? { ...record, label } : record)));
  }

  /** The app's own worker or remote stopped (or a client of another kind, which changes nothing): its state folder stays
   * the app's until its locks are released. */
  private ownWorkerStopped(kind: LocalClientKind, startedElsewhere = false): void {
    const own = isWorkerKind(kind) ? this.ownWorkers.get(kind) : undefined;
    if (!isWorkerKind(kind) || !own) return;
    // A start that found another copy holding the same state never ran: those locks are that copy's.
    if (startedElsewhere) this.ownWorkers.delete(kind);
    else own.stoppedAt ??= Date.now();
    // Looks again soon, so that what runs here settles once the locks are released.
    setTimeout(() => void this.checkThisComputer(), 2_000).unref?.();
  }

  /** The state folder of the app's own worker, or remote, for the check: none once its locks are released after it
   * stopped, or after the grace (a process that outlives it that long is no longer the app's). */
  private async ownWorkerDirectory(kind: WorkerKind): Promise<string | null> {
    const own = this.ownWorkers.get(kind);
    if (!own) return null;
    if (own.stoppedAt !== null && (Date.now() - own.stoppedAt > OWN_WORKER_GRACE_MS || (await workerRunningIn(own.directory)) === null)) {
      if (this.ownWorkers.get(kind) === own) this.ownWorkers.delete(kind);
      return null;
    }
    return own.directory;
  }

  /**
   * Looks at this computer's workers (this-computer.ts): the account's workers that run here, which the web app's
   * lists mark "this computer", and the processes that hold the state of the app's own worker or remote. On sign-in, a change of
   * server, every 30 seconds and when the UI asks. `fresh` reads the server's list of workers anew unless it is a
   * few seconds old.
   */
  checkThisComputer(fresh = false): Promise<void> {
    if (this.checking) return this.checking;
    if (this.disposed) return Promise.resolve();
    const run = (async () => {
      const origin = this.origin;
      const token = this.server.token();
      let here: ThisComputersWorker[] = [];
      if (token) {
        let listed: ListedWorker[] | null;
        if (this.listed?.origin === origin && Date.now() - this.listed.at < (fresh ? FRESH_LIST_MS : THIS_COMPUTER_CHECK_MS - 5_000)) listed = this.listed.workers;
        else {
          listed = await this.listWorkers(origin, token);
          this.listed = { origin, at: Date.now(), workers: listed };
        }
        // A list that can't be read keeps what the last one found.
        here = this.here;
        if (listed)
          try {
            here = await findWorkersOnThisComputer({ origin, listed });
          } catch (error) {
            log.warn("Can't look for the workers on this computer:", describeError(error));
          }
      }
      const held = { ...this.held };
      for (const kind of WORKER_KINDS)
        try {
          held[kind] = await this.findHeld(kind);
        } catch (error) {
          log.warn(`Can't look at the ${kind}'s state folder:`, describeError(error));
        }
      if (!this.disposed) this.applyFound(here, held);
    })().finally(() => {
      this.checking = null;
      this.checkedAt = Date.now();
    });
    this.checking = run;
    return run;
  }

  /** The label the app's worker starts with for the server: the one a start names, else the one chosen for the server
   * before, else `<computer name>-desktop`. The remote's is `<computer name>-remote`. A remote that was the app's worker
   * before (`remoteLabels`) keeps its label, and a worker beside it is `<computer name>-worker` where that one is taken. */
  private workerLabel(kind: WorkerKind, label?: string): string {
    const { workerLabels, remoteLabels } = settings(), before = remoteLabels[this.origin];
    if (kind === "remote") return before ?? defaultWorkerLabel(kind);
    return label?.trim() || workerLabels[this.origin] || (before === defaultWorkerLabel(kind) ? computerLabel("worker", "worker") : defaultWorkerLabel(kind));
  }

  /** The root that the app's worker, or its remote, keeps its state in. A remote that was the app's worker before stays
   * where it was, with what chats keep in its state. */
  private rootOf(kind: WorkerKind): string {
    if (kind === "worker") return workerFolder(this.origin);
    return settings().remoteLabels[this.origin] ? path.join(appStateFolder(), "worker") : appWorkerRoot(kind);
  }

  /** A process that holds the state folder of the app's worker, or remote, for the server (with `label`, or the label it
   * starts with) while the app doesn't run it: its locks name a process that runs. The app's own processes hold it while
   * it runs, and for a moment after it stopped. */
  private async findHeld(kind: WorkerKind, label?: string): Promise<HeldWorker | null> {
    const entry = this.processes.get(kind)!;
    if (entry.child || entry.adoptedPid) return null;
    const name = this.workerLabel(kind, label);
    const directory = workerStateDirectory(this.rootOf(kind), this.origin, name);
    if ((await this.ownWorkerDirectory(kind)) === directory) return null;
    const pid = await workerRunningIn(directory);
    return pid === null ? null : { label: name, pid };
  }

  /** Looks again at what holds the state of the app's worker, or remote, before a start: answers it, or null. */
  private async checkHeld(kind: WorkerKind, label?: string): Promise<HeldWorker | null> {
    let held: HeldWorker | null;
    try {
      held = await this.findHeld(kind, label);
    } catch (error) {
      log.warn(`Can't look at the ${kind}'s state folder:`, describeError(error));
      return null;
    }
    if (!this.disposed) this.applyFound(this.here, { ...this.held, [kind]: held });
    return held;
  }

  private applyFound(here: ThisComputersWorker[], held: HeldWorkers) {
    let released = false;
    for (const kind of WORKER_KINDS) {
      const entry = this.processes.get(kind)!;
      if (held[kind] || this.active(entry)) continue;
      // A start that found another copy holding the same state (EXTERNAL_PATTERNS): that copy has stopped since.
      if (entry.state === "external") {
        Object.assign(entry, { state: entry.version ? "stopped" : "not-installed", lastError: null });
        released = true;
      }
      // Nothing else runs it any more: the start the app waited to make follows (`waitingToStart`).
      if (this.waitingToStart.has(kind)) void this.startWhenFree(kind);
    }
    const hereChanged = JSON.stringify(here) !== JSON.stringify(this.here);
    const heldChanged = JSON.stringify(held) !== JSON.stringify(this.held);
    if (!released && !hereChanged && !heldChanged) return;
    if (hereChanged) {
      const where = (worker: ThisComputersWorker) => `${worker.label} (${worker.wsl ? `in WSL ${worker.wsl}, ` : ""}PID ${worker.pid ?? "unknown"})`;
      log.info(here.length ? `The account's workers on this computer: ${here.map(where).join(", ")}.` : "No worker of the account runs on this computer.");
    }
    for (const kind of WORKER_KINDS) {
      const [now, before] = [held[kind], this.held[kind]];
      if (now?.pid !== before?.pid || now?.label !== before?.label) log.info(now ? `Another process (PID ${now.pid}) holds the state of the app's ${kind} ${now.label}.` : `No other process holds the state of the app's ${kind}.`);
    }
    this.here = here;
    this.held = held;
    this.emitStatuses();
  }

  /** The account's workers on `origin` (GET /api/user/workers), or null when they can't be read. */
  private async listWorkers(origin: string, token: string): Promise<ListedWorker[] | null> {
    try {
      const result = await requestJson(`${origin}/api/user/workers`, { headers: { authorization: `Bearer ${token}` }, timeoutMs: 10_000 });
      return result.ok ? readListedWorkers(result.body) : null;
    } catch {
      return null;
    }
  }

  private async launch(kind: LocalClientKind, process_: ClientProcess, options: ClientStartOptions, question?: Promise<boolean>): Promise<LocalClientStatus> {
    const origin = this.origin;
    const token = this.server.token();
    if (!token) {
      this.set(kind, { state: process_.version ? "stopped" : "not-installed", lastError: "Sign in first." });
      return this.status(kind);
    }
    if (isWorkerKind(kind) && !this.server.canRunWorker()) {
      this.set(kind, { lastError: `This sign-in doesn't allow running a ${kind}. Allow this computer to run a ${kind} (Full access) first.` });
      return this.status(kind);
    }
    if (kind === "browser" && !this.server.canRunWorker() && !this.server.canRunBrowser()) {
      this.set(kind, { lastError: "This sign-in doesn't allow connecting a browser. Sign in again with Full access." });
      return this.status(kind);
    }
    process_.stopRequested = false;
    process_.recent = [];
    this.set(kind, { state: "installing", lastError: null });

    let bin: string;
    let runtime: BunRuntime;
    let node: NodeRuntime | null = null;
    try {
      const release = await this.currentRelease(true);
      // Out of reach of the server, a client installed before starts as it is (it updates itself later).
      const installedBefore = this.installedVersion(kind, this.packageOf(kind, null));
      if (!release && !installedBefore) throw new Error(`${origin} didn't say which client release to install.`);
      const progress = (message: string) => {
        log.info(message);
        process_.log.write(`${new Date().toISOString()} [otti-desktop] ${message}\n`);
      };
      // The person allows this server, with this registry and these packages, to run code here (asked once).
      const allowed = release ? await this.consent(kind, origin, release, question) : kind !== "worker" || workerFolderAsked(origin) || null;
      if (!allowed) {
        // Cancel is no failure: the client stays as it was, and Start asks again.
        this.set(kind, { state: installedBefore ? "stopped" : "not-installed", lastError: allowed === null ? "Not allowed on this computer. Click Start to be asked again." : null });
        return this.status(kind);
      }
      runtime = await ensureRuntime(progress);
      // npm installs the verified packages; the worker's keeper opens terminals with Node.js, Octomerge Connect's agents need
      // it, and on Windows the browser's launcher runs on it (`spawnClient`).
      const nodeRuntime = await ensureNodeRuntime(progress);
      node = kind === "browser" && process.platform !== "win32" ? null : nodeRuntime;
      // The worker's repositories need Git for Windows, and its Git Bash runs the agents' commands.
      if (kind === "worker" && process.platform === "win32") await ensureGit(progress);
      if (release) {
        // One install at a time: a fresh client folder each, swapped in once it installed.
        const install = this.installing.then(() => this.install(kind, release, runtime, nodeRuntime));
        this.installing = install.catch(() => undefined);
        await install;
      } else progress(`${origin} is out of reach: starting the installed ${installedBefore}.`);
      const name = this.packageOf(kind, release);
      if (!name) throw new Error(`This server offers no ${CONNECT_NAME}.`);
      bin = this.binOf(kind, name);
      this.set(kind, { version: this.installedVersion(kind, name) });
    } catch (error) {
      if (process_.stopRequested) {
        this.set(kind, { state: process_.version ? "stopped" : "not-installed" });
        return this.status(kind);
      }
      log.warn(`Can't install the ${kind}:`, describeError(error));
      this.set(kind, { state: "failed", lastError: describeError(error) });
      return this.status(kind);
    }
    // A sign-in that was approved with the app's a moment ago is saved first, or it would ask for another.
    if (kind === "connect") await this.server.connectSignedIn();
    if (process_.stopRequested || this.disposed) {
      this.set(kind, { state: "stopped" });
      return this.status(kind);
    }

    const label = isWorkerKind(kind) ? this.workerLabel(kind, options.label) : null;
    if (label && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/.test(label)) {
      this.set(kind, { state: "stopped", lastError: `A worker's label starts with a letter or digit, then letters, digits, _, . or -, at most 63 characters.` });
      return this.status(kind);
    }
    if (kind === "worker" && label && options.label)
      updateSettings((current) => {
        current.workerLabels[origin] = label;
      });
    const args = ["start", "--base-url", origin];
    let warning: string | null = null;
    // The app's worker keeps its state in a root of its own, and so does its remote.
    if (isWorkerKind(kind)) args.push(...(kind === "remote" ? ["--remote"] : []), "--root", this.rootOf(kind), "--label", label!);
    // Without Git Bash a remote doesn't start by itself. Every Windows has PowerShell.
    if (kind === "remote" && process.platform === "win32" && !hasGitBash()) {
      args.push("--shell", "powershell");
      warning = POWERSHELL_NOTE;
    }
    if (kind === "connect") {
      process_.folder = this.connectFolder();
      if (process_.folder) args.push("--config-dir", process_.folder);
    }
    this.spawnClient(kind, bin, args, runtime, node, label, warning);
    return this.status(kind);
  }

  /**
   * Where the server's Octomerge Connect keeps its sign-in: its own folder (`~/.otti-connect`, null here), as
   * when it is started by hand, unless that folder holds another server's sign-in or another server's Octomerge Connect
   * runs with it now. Then a folder of the app's own for this server (`~/.local/share/otti-desktop/connect/<host>`),
   * with its agents in it: one Octomerge Connect runs per folder, and one that starts removes the agent versions its folder
   * no longer needs. A server whose sign-in is in the app's folder already keeps it.
   */
  private connectFolder(): string | null {
    const own = this.ownConnectFolder();
    const shared = this.connectSignInIn(SHARED_CONNECT_FOLDER);
    if (shared === "this") return null;
    if (shared === "another" || this.connectSignInIn(own) === "this") return own;
    return this.connectFoldersInUse().includes(null) ? own : null;
  }

  /** The folder of the app's own, for this server, of `connectFolder`. */
  private ownConnectFolder(): string {
    // Without spaces: the agents run from the folder.
    return path.join(appStateFolder(), "connect", serverKey(this.origin));
  }

  /** Whose sign-in a folder of Octomerge Connect's holds. */
  private connectSignInIn(folder: string): "this" | "another" | "none" {
    const saved = readConnectSettings(folder);
    return typeof saved.token === "string" && saved.token ? (saved.baseUrl === this.origin ? "this" : "another") : "none";
  }

  /** Whether Octomerge Connect can use a sign-in for the server: it runs on this system, has none there yet, and doesn't
   * ask for one itself just now. */
  wantsConnectSignIn(): boolean {
    if (this.disposed || unsupportedHere("connect") || this.connectFolderInUse() !== undefined) return false;
    return this.connectSignInIn(SHARED_CONNECT_FOLDER) !== "this" && this.connectSignInIn(this.ownConnectFolder()) !== "this";
  }

  /**
   * Keeps a sign-in of Octomerge Connect's that the person approved with the app's, in the app's own folder, where
   * `connectFolder` finds it: signing out in the app ends it too (`endConnectSignIn`), and a folder somebody signed in by
   * hand stays theirs. As Octomerge Connect writes it: a file only the person can read, renamed into place. Throws when it
   * can't be kept, or when Octomerge Connect has a sign-in there by now.
   */
  saveConnectSignIn(token: string): void {
    if (!this.wantsConnectSignIn()) throw new Error(`${CONNECT_NAME} doesn't need it any more`);
    const folder = this.ownConnectFolder();
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    const file = path.join(folder, CONNECT_SETTINGS);
    const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      fs.writeFileSync(temporary, `${JSON.stringify({ baseUrl: this.origin, token }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      fs.renameSync(temporary, file);
    } catch (error) {
      fs.rmSync(temporary, { force: true });
      throw error;
    }
  }

  /** The person approved the app without Octomerge Connect: it doesn't start by itself, as it may have been set to before,
   * and ask for the approval that they just didn't give. A start of theirs asks. */
  leaveConnectOut(): void {
    void this.setAutoStart("connect", false);
    void this.stop("connect");
  }

  /** Forgets Octomerge Connect's sign-in in the app's own folder, once it stopped: the person signed out in the app.
   * Answers its token, for the caller to revoke; null when there is none. */
  endConnectSignIn(): string | null {
    const folder = this.ownConnectFolder();
    if (this.connectSignInIn(folder) !== "this") return null;
    const { token } = readConnectSettings(folder);
    fs.rmSync(path.join(folder, CONNECT_SETTINGS), { force: true });
    return typeof token === "string" ? token : null;
  }

  /** Whether signing out in the app ends Octomerge Connect's sign-in too. */
  get ownsConnectSignIn(): boolean {
    return this.connectSignInIn(this.ownConnectFolder()) === "this";
  }

  /** The folder the server's Octomerge Connect runs with (null: its own), or undefined while it doesn't run. */
  connectFolderInUse(): string | null | undefined {
    const entry = this.processes.get("connect")!;
    return entry.child || entry.adoptedPid ? entry.folder : undefined;
  }

  /** A program of the app's that runs outside it, as the executable acting as Node or Bun reads it: a plain file, unpacked
   * from the app archive. */
  private unpackedPath(name: "client-host.cjs" | "client-console.mjs"): string {
    return appPath("dist", "main", name).replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
  }

  private spawnClient(kind: LocalClientKind, bin: string, args: string[], runtime: BunRuntime, node: NodeRuntime | null, label: string | null, warning: string | null) {
    const process_ = this.processes.get(kind)!;
    // Octomerge Connect is a Node program that starts copies of itself with its own executable: it runs on
    // Node.js itself. The worker's and the browser's launchers start Bun, so the app's executable acting
    // as Node runs them (client-host.cjs removes that setting before the launcher starts the client).
    // On Windows they run as in a terminal instead: on Node.js, each in a console of its own, without
    // a window, which gives it the Ctrl+C of its stop (client-console.ts). Bun runs that, and would read
    // the `.env` files and the bunfig.toml of the home folder first: it gets an empty file for each.
    const inConsole = kind !== "connect" && node !== null && process.platform === "win32";
    const onNode = kind === "connect" && node !== null;
    const [program, programArgs] = inConsole
      ? [runtime.path, [`--env-file=${os.devNull}`, `--config=${os.devNull}`, this.unpackedPath("client-console.mjs"), node.node, bin, ...args]]
      : onNode
        ? [node.node, [bin, ...args]]
        : [process.execPath, [this.unpackedPath("client-host.cjs"), bin, ...args]];
    const env: NodeJS.ProcessEnv = {
      ...this.clientEnvironment(runtime, node),
      ...(inConsole || onNode ? {} : { ELECTRON_RUN_AS_NODE: "1" }),
      // The browser starts with the app, often at login: its Chrome opens when an agent first needs it. An earlier release
      // of otti-browser doesn't know this and opens Chrome at once.
      ...(kind === "browser" ? { OTTI_BROWSER_OPEN_WHEN_NEEDED: "1" } : {}),
    };
    process_.log.write(
      `\n${new Date().toISOString()} [otti-desktop] Starting ${path.basename(bin)} ${args.join(" ")} (Bun ${runtime.version}, ${runtime.source}${node ? `; Node.js ${node.version}, ${node.source}` : ""})\n`,
    );
    let child: ChildProcess;
    try {
      child = spawn(program, programArgs, {
        env,
        cwd: os.homedir(),
        // A client's console on Windows takes its stop on stdin; no client reads anything else there.
        stdio: [inConsole ? "pipe" : "ignore", "pipe", "pipe"],
        // Its own process group, so a stop reaches the client and everything it started, as a terminal's Ctrl+C does.
        detached: process.platform !== "win32",
        windowsHide: true,
      });
    } catch (error) {
      this.set(kind, { state: "failed", lastError: `Can't start ${{ worker: "the worker", remote: "the remote", browser: "the browser", connect: CONNECT_NAME }[kind]}: ${describeError(error)}` });
      return;
    }
    process_.child = child;
    // A stop written as it exits: it is gone already.
    child.stdin?.on("error", () => undefined);
    // It runs now: no start waits any more, and its exit never starts it again (`waitingToStart`).
    this.waitingToStart.delete(kind);
    if (child.pid !== undefined) {
      const record: RunningRecord = { kind, server: this.origin, pid: child.pid, startedAt: new Date().toISOString(), label, ...(kind === "connect" ? { folder: process_.folder } : {}) };
      updateRecords((records) => [...records.filter((item) => item.kind !== kind || item.server !== record.server), record]);
      // What runs in this worker's state folder from now on is the app's own worker.
      if (isWorkerKind(kind) && label) this.ownWorkers.set(kind, { directory: workerStateDirectory(this.rootOf(kind), this.origin, label), stoppedAt: null });
    }
    let external: string | null = null;
    let unavailable: string | null = null;
    let fromAccount: StoppedFromAccount | null = null;
    let partial = "";
    const onOutput = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      process_.log.write(text);
      const lines = (partial + text).split(/\r?\n/);
      partial = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        process_.recent.push(line);
        if (process_.recent.length > 20) process_.recent.shift();
        if (!external && EXTERNAL_PATTERNS.some((pattern) => pattern.test(line))) external = line.trim();
        if (!unavailable && UNAVAILABLE_PATTERNS.some((pattern) => pattern.test(line))) unavailable = line.trim();
        // Its account's settings shut it down or removed it: it stops by itself, and its exit (78) is no failure. A
        // start of its life vest's that connects again after that is a run of its own.
        const stop = stoppedFromAccountIn(line);
        if (stop) fromAccount = stop;
        else if (fromAccount && CONNECTED_PATTERNS[kind].some((pattern) => pattern.test(line))) fromAccount = null;
        if (process_.child !== child || process_.stopRequested) continue;
        // What the client says decides its state: connected is running, a failed start is failed
        // (while its life vest tries again), and connecting again after that is running again.
        if (CONNECTED_PATTERNS[kind].some((pattern) => pattern.test(line))) {
          if (process_.state !== "running" || process_.lastError !== warning) this.set(kind, { state: "running", lastError: warning });
          // The browser's label is the server's to tell: its rows are marked "this computer" by it.
          if (kind === "browser" && !process_.label) void this.learnBrowserLabel();
        } else if (FAILURE_PATTERNS[kind].some((pattern) => pattern.test(line))) {
          this.set(kind, { state: "failed", lastError: failureText(line.replace(/^\S+Z\s+/, "").trim()).slice(0, 500) });
        }
      }
    };
    child.stdout?.on("data", onOutput);
    child.stderr?.on("data", onOutput);
    this.set(kind, { state: "starting", startedAt: new Date().toISOString(), label, lastError: warning });
    // A worker whose output doesn't say it connected is running once the server lists it as connected.
    if (isWorkerKind(kind) && label) {
      const check = async () => {
        if (process_.child !== child) return;
        if (process_.state === "starting" && (await this.serverSaysConnected(label))) {
          if (process_.child === child && process_.state === "starting") this.set(kind, { state: "running", lastError: warning });
        }
        if (process_.child === child && process_.state === "starting") process_.startedTimer = setTimeout(() => void check(), SERVER_CHECK_MS);
      };
      process_.startedTimer = setTimeout(() => void check(), SERVER_CHECK_MS);
    }
    process_.exited = new Promise<void>((resolve) => {
      const finish = (code: number | null, signal: NodeJS.Signals | null, error?: Error) => {
        if (process_.child !== child) return resolve();
        process_.child = null;
        if (child.pid !== undefined) updateRecords((records) => records.filter((item) => item.pid !== child.pid));
        if (process_.startedTimer) clearTimeout(process_.startedTimer);
        process_.startedTimer = null;
        for (const timer of process_.stopTimers) clearTimeout(timer);
        process_.stopTimers = [];
        process_.log.write(`${new Date().toISOString()} [otti-desktop] The ${kind} exited (${error ? error.message : signal ? signal : `code ${code}`})\n`);
        this.ownWorkerStopped(kind, !!external);
        const last = failureWords(process_.recent);
        // Stopped, failed, or shut down from its account's settings, which is no failure (client-exit.ts).
        const end = clientEnd({ code, signal, error, stopRequested: process_.stopRequested, external, unavailable, fromAccount, last });
        if (end.stoppedFromAccount) {
          log.info(`The ${kind} for ${this.origin} stopped: its settings ${end.stoppedFromAccount === "shutdown" ? "shut it down" : "removed it from the account"}. It stays stopped until it is started here.`);
          this.rememberStoppedFromAccount(kind, end.stoppedFromAccount);
        }
        this.set(kind, { ...end, startedAt: null });
        resolve();
      };
      child.once("error", (error) => finish(null, null, error));
      child.once("exit", (code, signal) => finish(code, signal));
    });
  }

  async stop(kind: LocalClientKind): Promise<LocalClientStatus> {
    const process_ = this.processes.get(kind);
    if (!process_) throw new Error("Unknown client.");
    process_.stopRequested = true;
    // A start the app waited to make (`waitingToStart`) is called off too.
    const waited = this.waitingToStart.delete(kind);
    const child = process_.child;
    if ((!child || child.pid === undefined) && process_.adoptedPid) return this.stopAdopted(kind, process_);
    if (!child || child.pid === undefined) {
      if (process_.state === "installing") this.set(kind, { state: "stopping" });
      else if (waited && process_.state === "starting" && !process_.launching) this.set(kind, { state: process_.version ? "stopped" : "not-installed" });
      return this.status(kind);
    }
    const browserStarting = kind === "browser" && process_.state === "starting";
    this.set(kind, { state: "stopping" });
    const pid = child.pid;
    if (process.platform === "win32") {
      // Windows has no signals. The end by force: of the client and every process it started, a browser's Chrome too.
      const endAll = () => spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).once("error", (error) => log.warn("taskkill failed:", error.message));
      const { stdin } = child;
      // A browser that hasn't connected yet ends by force at once, with the Chrome it may have started. On Ctrl+C, an
      // otti-browser from before 29 December 2026 leaves that Chrome open, and its next start refuses the profile.
      if (!stdin || browserStarting) endAll();
      else {
        // The client stops on Ctrl+C in its console, as in a terminal. The worker tells the commands and terminals it
        // runs to end, waits up to 10 s for them, and ends what is left, also of commands from before it last started
        // again (after a crash or an update), which are no longer among the processes it started. The browser finishes
        // its current action and leaves its Chrome open for the next start.
        stdin.write("stop\n");
        // A client that hangs ends by force. The browser's Chrome stays open then too: ending the console's program ends
        // the client's own processes, each with the one that started it, and Chrome was started apart from them.
        process_.stopTimers.push(setTimeout(kind === "browser" ? () => child.kill() : endAll, STOP_GRACE_MS * 2));
      }
    } else {
      const signalGroup = (signal: NodeJS.Signals) => {
        try {
          process.kill(-pid, signal);
        } catch {
          try {
            child.kill(signal);
          } catch {
            // Gone already.
          }
        }
      };
      signalGroup("SIGINT");
      process_.stopTimers.push(
        setTimeout(() => signalGroup("SIGTERM"), STOP_GRACE_MS),
        setTimeout(() => signalGroup("SIGKILL"), STOP_GRACE_MS * 2),
      );
    }
    await process_.exited;
    return this.status(kind);
  }

  /** Stops a client an earlier run left running: its process group (or tree, on Windows), as Stop does. */
  private async stopAdopted(kind: LocalClientKind, process_: ClientProcess): Promise<LocalClientStatus> {
    const pid = process_.adoptedPid!;
    if (!(await this.isOurClient(pid))) {
      process_.adoptedPid = null;
      this.set(kind, { state: process_.version ? "stopped" : "not-installed", startedAt: null, lastError: null, stoppedFromAccount: null });
      return this.status(kind);
    }
    this.set(kind, { state: "stopping" });
    {
      const signal = (name: NodeJS.Signals) => {
        try {
          process.kill(-pid, name);
        } catch {
          // Gone already.
        }
      };
      signal("SIGINT");
      setTimeout(() => signal("SIGTERM"), STOP_GRACE_MS);
      setTimeout(() => signal("SIGKILL"), STOP_GRACE_MS * 2);
    }
    for (let waited = 0; waited < STOP_GRACE_MS * 2 + 5_000 && (await this.isOurClient(pid)); waited += 500) await new Promise((resolve) => setTimeout(resolve, 500));
    process_.adoptedPid = null;
    updateRecords((records) => records.filter((item) => item.pid !== pid));
    this.ownWorkerStopped(kind);
    this.set(kind, { state: process_.version ? "stopped" : "not-installed", startedAt: null, lastError: null, stoppedFromAccount: null });
    return this.status(kind);
  }

  /** Stops every client the app started for the server (on quit, sign-out, or when the app no longer keeps it), and
   * calls off the starts it waited to make. */
  async stopAll(): Promise<void> {
    this.waitingToStart.clear();
    await Promise.all(KINDS.filter((kind) => this.processes.get(kind)!.child || this.processes.get(kind)!.adoptedPid).map((kind) => this.stop(kind)));
  }

  /** The clients the app started that still run. */
  running(): LocalClientKind[] {
    return KINDS.filter((kind) => !!this.processes.get(kind)!.child || !!this.processes.get(kind)!.adoptedPid);
  }

  /** The clients to start again after a restart of the app: those it runs, or is about to (a start under way, or one that
   * waits for what holds its state), except ones it is stopping. */
  resumable(): LocalClientKind[] {
    return KINDS.filter((kind) => {
      const entry = this.processes.get(kind)!;
      return (this.active(entry) || this.waitingToStart.has(kind)) && !entry.stopRequested;
    });
  }

  /**
   * Whether a restart of the app would stop work: a client being installed or started now, or, as the server lists it,
   * commands or terminals of the app's worker or remote, or a chat in the middle of a step there. `unnoted`: the
   * computer isn't held awake while agents work, so the browser and Octomerge Connect leave no note of their work, and
   * any of the account's agents at work counts for them. A list that can't be read counts as work.
   */
  async atWork(unnoted: boolean): Promise<boolean> {
    if ([...this.processes.values()].some((entry) => entry.launching)) return true;
    const runs = (kind: LocalClientKind) => !!this.processes.get(kind)!.child || !!this.processes.get(kind)!.adoptedPid;
    const labels = WORKER_KINDS.filter(runs).flatMap((kind) => this.processes.get(kind)!.label ?? []);
    const others = unnoted && (runs("browser") || runs("connect"));
    const token = this.server.token();
    if ((!labels.length && !others) || !token) return false;
    const [workers, agents] = await Promise.all([labels.length ? this.listWorkers(this.origin, token) : [], this.agentsAtWork(token)]);
    if (!workers || !agents) return true;
    return workers.some((worker) => labels.includes(worker.label) && worker.running > 0) || agents.workers.some((label) => labels.includes(label)) || (others && agents.running > 0);
  }

  /** The account's agents at work (GET /api/user/agent-capacity), or null when they can't be read. */
  private async agentsAtWork(token: string): Promise<ReturnType<typeof readAgentsAtWork>> {
    try {
      const result = await requestJson(`${this.origin}/api/user/agent-capacity`, { headers: { authorization: `Bearer ${token}` }, timeoutMs: 10_000 });
      return result.ok ? readAgentsAtWork(result.body) : null;
    } catch {
      return null;
    }
  }

  /** Starts the clients set to start with the app for the server, those the person let in here (`autoStartOf`), and those
   * of `resume`, which the app ran before it restarted into an update; except one that its settings on the server shut
   * down or removed: it stays stopped until it is started here again. One that an earlier run of the app started and that
   * still runs, or (the worker) whose state another process holds, is started as soon as that one stops
   * (`waitingToStart`), never beside it. */
  async autoStart(resume: readonly LocalClientKind[] = []): Promise<void> {
    const origin = this.origin;
    if (this.disposed || !this.server.signedIn()) return;
    // What an earlier run left running is taken over first, so that it isn't started a second time.
    await this.adopted;
    if (this.disposed || !this.server.signedIn()) return;
    for (const kind of KINDS) {
      const entry = this.processes.get(kind)!;
      if (!(this.autoStartOf(kind) || (resume.includes(kind) && this.letIn(kind))) || entry.child) continue;
      if (entry.stoppedFromAccount) {
        log.info(`Not starting the ${kind} for ${origin} with the app: its settings ${entry.stoppedFromAccount === "shutdown" ? "shut it down" : "removed it from the account"}, so it stays stopped until it is started here.`);
        continue;
      }
      this.waitingToStart.add(kind);
      if (entry.adoptedPid) {
        log.info(`Not starting the ${kind} for ${origin} with the app yet: the one an earlier run of the app started still runs (PID ${entry.adoptedPid}). The app starts its own once that one stops.`);
        continue;
      }
      if (this.startingWhenFree.has(kind)) continue;
      void this.start(kind).then(
        () => {
          // Refused: another process holds the worker's state. The start follows once it stops (`applyFound`).
          const held = isWorkerKind(kind) ? this.held[kind] : null;
          if (held && !this.active(entry) && this.waitingToStart.has(kind))
            log.info(`Not starting the ${kind} for ${origin} with the app yet: another process (PID ${held.pid}) holds its state. The app starts its own once that process stops.`);
          else this.waitingToStart.delete(kind);
        },
        () => this.waitingToStart.delete(kind),
      );
    }
  }

  /** Starts again the clients that a restart of the app stopped, once they ended, after the app didn't restart. */
  async startAgain(kinds: readonly LocalClientKind[]): Promise<void> {
    await Promise.all(
      kinds.map(async (kind) => {
        await this.processes.get(kind)!.exited;
        if (this.letIn(kind)) await this.start(kind);
      }),
    );
  }

  /** Keeps across the app's runs that the client's settings on the server shut it down or removed it (`stop`), or
   * forgets it (null): auto-start leaves such a client stopped. */
  private rememberStoppedFromAccount(kind: LocalClientKind, stop: StoppedFromAccount | null): void {
    const origin = this.origin;
    if (!stop && !settings().stoppedFromAccount[origin]?.[kind]) return;
    updateSettings((current) => {
      const kept = { ...current.stoppedFromAccount[origin] };
      if (stop) kept[kind] = { stop, at: new Date().toISOString() };
      else delete kept[kind];
      if (Object.keys(kept).length) current.stoppedFromAccount[origin] = kept;
      else delete current.stoppedFromAccount[origin];
    });
  }

  /** Whether the server lists the worker `label` as connected (GET /api/user/workers). */
  private async serverSaysConnected(label: string): Promise<boolean> {
    const origin = this.origin;
    const token = this.server.token();
    if (!token) return false;
    try {
      const result = await requestJson(`${origin}/api/user/workers`, { headers: { authorization: `Bearer ${token}` }, timeoutMs: 10_000 });
      const body = result.body as { workers?: Array<{ label?: string; status?: string }> } | Array<{ label?: string; status?: string }> | null;
      const workers = Array.isArray(body) ? body : (body?.workers ?? []);
      return workers.some((worker) => worker?.label === label && worker.status === "connected");
    } catch {
      return false;
    }
  }

}
