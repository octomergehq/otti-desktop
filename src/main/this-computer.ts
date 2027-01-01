import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { lockProcessRunning, type LockProcess } from "@ricsam/r5d-api/client-update";
import type { LocalClientKind } from "../shared/bridge";
import { runningWslDistributions, wslBootId, wslLockRuns, wslPath, type WslDistribution } from "./wsl";

/**
 * This computer's workers. The app runs one worker of its own, with a state folder of its own (`appWorkerRoot`)
 * and, unless the person chooses another, the label `<computer name>-desktop`: no worker started outside the app
 * is the app's. A worker started with otti-worker, on this computer, in its WSL or anywhere else, is a separate
 * worker, and never keeps the app from starting its own. The app runs a remote of its own too, beside its worker or
 * without it (`<computer name>-remote`, in a folder of its own): the agents of chats on other workers run commands there,
 * and it keeps no copy of the workspace.
 *
 * The app still marks the account's workers that run on this computer "this computer" in the web app's lists, for
 * information. It finds them in the server's list of the account's workers:
 *
 * - **On this computer.** A connected worker or remote whose host name and platform are this computer's, whose
 *   state folder is on this computer, and whose locks there name a process that runs. A state folder this computer
 *   doesn't have means another computer of the same name.
 * - **In WSL, on Windows.** A connected Linux worker or remote whose state folder is in a WSL distribution of this
 *   computer that runs, and whose locks there name a process that runs in that distribution (wsl.ts).
 *
 * While a worker runs, its state folder holds lock files naming its processes: its life vest's, its updating
 * launcher's, its workspace's or, for a remote, its process lock.
 */

/** A worker of the account as `GET /api/user/workers` lists it: what this computer needs of it. */
export interface ListedWorker {
  label: string;
  /** Whether it is a remote, which keeps no projects. */
  remote: boolean;
  /** Connected, possibly with a late heartbeat (`stale`); a worker past its lease is not. */
  connected: boolean;
  liveness: "connected" | "stale" | "disconnected" | null;
  hostname: string | null;
  platform: string | null;
  /** Where it keeps its state, as it reported it; null when its release doesn't say. */
  dataDirectory: string | null;
  /** The commands and terminals it runs now, as it last reported them. */
  running: number;
}

/** A worker of the account that runs on this computer. */
export interface ThisComputersWorker {
  label: string;
  /** A process of it that one of its locks names (in its distribution's own numbering for a worker in WSL); null for
   * a worker the server lists without saying where its state is. */
  pid: number | null;
  /** The WSL distribution it runs in; null for a worker that runs on this computer itself. */
  wsl: string | null;
  /** Where it keeps the account's workspace, as this computer reaches it (`workspaceIn`); null for a remote, which
   * holds none, and for a worker whose state the app didn't find. */
  workspace: string | null;
}

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value : null);

/** The clients that run agents' commands: the app's own worker, which keeps the account's projects here, and its
 * remote, which keeps none. */
export type WorkerKind = Extract<LocalClientKind, "worker" | "remote">;
export const WORKER_KINDS: readonly WorkerKind[] = ["worker", "remote"];

export const isWorkerKind = (kind: LocalClientKind): kind is WorkerKind => kind === "worker" || kind === "remote";

/** A label the server accepts (letters, digits, `_`, `.` and `-`, at most 63 characters) for something of this
 * computer: its name followed by `-<suffix>`, such as `studio-mac-desktop` for the app's own worker and
 * `studio-mac-vm` for the worker of the macOS VM the app sets up; `fallback` when the computer has no usable name. */
export function computerLabel(suffix: string, fallback: string): string {
  const host = os
    .hostname()
    .replace(/\.local$/i, "")
    .replace(/[^A-Za-z0-9_.-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "")
    .slice(0, 63 - suffix.length - 1)
    .replace(/[^A-Za-z0-9]+$/, "");
  return host ? `${host}-${suffix}` : fallback;
}

/** Where a worker started without `--root` or `OTTI_WORKER_ROOT` keeps its state: `~/.local/share/otti`, or
 * `~/.local/share/r5d` for a worker an earlier release set up there, which keeps its state there. */
export function defaultWorkerRoots(): string[] {
  return [path.join(os.homedir(), ".local", "share", "otti"), path.join(os.homedir(), ".local", "share", "r5d")];
}

/** The app's own folder beside otti-worker's default root. A path without spaces, since agents build projects under it. */
export const appStateFolder = (): string => path.join(os.homedir(), ".local", "share", "otti-desktop");

/** Where the app's own worker, and its remote, keep their state: a root of their own each, so that no worker started
 * outside the app shares their state folder. On Windows the worker's is short, since Git for Windows and many other
 * programs take no long path, and is where Windows' search doesn't index the projects' files. */
export function appWorkerRoot(kind: WorkerKind = "worker"): string {
  if (process.platform === "win32" && kind === "worker") return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "otti");
  return path.join(appStateFolder(), kind);
}

/** The roots a worker started outside the app may keep its state in, when the server doesn't say: the default ones,
 * and the one OTTI_WORKER_ROOT names for this app's environment. */
function workerRoots(): string[] {
  const roots = defaultWorkerRoots();
  const configured = process.env.OTTI_WORKER_ROOT;
  if (configured && path.isAbsolute(configured) && !roots.includes(path.resolve(configured))) roots.push(path.resolve(configured));
  return roots;
}

/** The state folder of the worker `label` for `origin` under `root`, as the worker names it:
 * `personal/` and the first 32 hex digits of the SHA-256 of `["<origin>","<label>"]`. */
export function workerStateDirectory(root: string, origin: string, label: string): string {
  const key = createHash("sha256").update(JSON.stringify([origin, label])).digest("hex").slice(0, 32);
  return path.join(root, "personal", key);
}

/** Reads the workers of `GET /api/user/workers`, field by field: anything unreadable is left out. */
export function readListedWorkers(body: unknown): ListedWorker[] {
  const list = body && typeof body === "object" && Array.isArray((body as { workers?: unknown }).workers) ? ((body as { workers: unknown[] }).workers) : [];
  const workers: ListedWorker[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const worker = raw as Record<string, unknown>;
    const label = text(worker.label);
    if (!label) continue;
    const identity = worker.identity && typeof worker.identity === "object" ? (worker.identity as Record<string, unknown>) : {};
    const hostInfo = worker.hostInfo && typeof worker.hostInfo === "object" ? (worker.hostInfo as Record<string, unknown>) : {};
    const capacity = worker.capacity && typeof worker.capacity === "object" ? (worker.capacity as Record<string, unknown>) : {};
    const liveness = worker.liveness === "connected" || worker.liveness === "stale" || worker.liveness === "disconnected" ? worker.liveness : null;
    workers.push({
      label,
      remote: !!worker.remote,
      connected: (worker.status === "connected" || worker.live === true) && liveness !== "disconnected",
      liveness,
      hostname: text(identity.hostname) ?? text(hostInfo.hostname),
      platform: text(identity.platform) ?? text(hostInfo.platform),
      dataDirectory: text(worker.dataDirectory),
      running: slotsUsed(capacity.commands) + slotsUsed(capacity.terminals),
    });
  }
  return workers;
}

/** How many of a worker's command or terminal slots are in use (`{ used }`). */
function slotsUsed(value: unknown): number {
  const used = value && typeof value === "object" ? (value as { used?: unknown }).used : null;
  return typeof used === "number" && used > 0 ? used : 0;
}

/** The account's agents at work, as `GET /api/user/agent-capacity` counts them: how many, and the labels of the workers
 * their chats run on. Null when it isn't readable. */
export function readAgentsAtWork(body: unknown): { running: number; workers: string[] } | null {
  const value = body && typeof body === "object" ? (body as { mine?: { running?: unknown }; mineByWorker?: unknown }) : null;
  if (!value || typeof value.mine?.running !== "number" || !Array.isArray(value.mineByWorker)) return null;
  return { running: value.mine.running, workers: value.mineByWorker.flatMap((entry: { workerLabel?: unknown }) => text(entry?.workerLabel) ?? []) };
}

/** A browser of the account as `GET /api/user/browsers` lists it: what this computer needs of it. */
export interface ListedBrowser {
  /** The browser's resource ID, which its state folder's binding names. */
  id: string;
  label: string;
  connected: boolean;
  hostname: string | null;
  platform: string | null;
}

/** Reads the browsers of `GET /api/user/browsers`, field by field: anything unreadable is left out. */
export function readListedBrowsers(body: unknown): ListedBrowser[] {
  const list = body && typeof body === "object" && Array.isArray((body as { browsers?: unknown }).browsers) ? (body as { browsers: unknown[] }).browsers : [];
  const browsers: ListedBrowser[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const browser = raw as Record<string, unknown>;
    const id = text(browser.id);
    const label = text(browser.label);
    if (!id || !label) continue;
    const hostInfo = browser.hostInfo && typeof browser.hostInfo === "object" ? (browser.hostInfo as Record<string, unknown>) : {};
    browsers.push({
      id,
      label,
      connected: browser.live === true && browser.liveness !== "disconnected",
      hostname: text(hostInfo.hostname),
      platform: text(hostInfo.platform),
    });
  }
  return browsers;
}

/** Where otti-browser keeps a server's browser when it is started without `--root`, as the app starts it: the first
 * 24 hex digits of the SHA-256 of the server's origin, in `~/.local/share/otti-browser/`, or in
 * `~/.r5d/personal-browser/` where an earlier release keeps that browser's state, as otti-browser chooses it. */
export function browserStateDirectory(origin: string): string {
  const key = createHash("sha256").update(origin).digest("hex").slice(0, 24);
  const earlier = path.join(os.homedir(), ".r5d", "personal-browser", key);
  let kept = false;
  try {
    fs.lstatSync(earlier);
    kept = true;
  } catch {
    // Nothing there: the current folder.
  }
  return kept ? earlier : path.join(os.homedir(), ".local", "share", "otti-browser", key);
}

/** The resource ID of the browser registered for `origin` from this computer's default browser folder, as its
 * binding.json names it (the `id` the server lists it by); null without one, or when it names another server. */
export function browserResourceId(origin: string): string | null {
  try {
    const file = path.join(browserStateDirectory(origin), "binding.json");
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 128 * 1024) return null;
    const value = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown> | null;
    if (!value || typeof value !== "object" || value.origin !== origin) return null;
    const id = text(value.resourceId);
    return id && /^[A-Za-z0-9_-]{1,200}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

/**
 * The label the server lists this computer's browser by: the browser the default folder's binding names, else the
 * only connected browser with this computer's host name and platform (several: none, it can't tell which).
 */
export function thisComputersBrowserLabel(listed: ListedBrowser[], resourceId: string | null): string | null {
  if (resourceId) return listed.find((browser) => browser.id === resourceId)?.label ?? null;
  const here = listed.filter((browser) => browser.connected && sameHost(browser));
  return here.length === 1 ? here[0]!.label : null;
}

/** A lock file's process, or null: only a small regular file (never a link) with a positive PID is read. */
function readLock(file: string): LockProcess | null {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 64 * 1024) return null;
    const value = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown> | null;
    if (!value || typeof value !== "object" || !Number.isSafeInteger(value.pid) || (value.pid as number) <= 0) return null;
    const lock: LockProcess = { pid: value.pid as number };
    for (const field of ["startTime", "bootId", "pidNamespace"] as const) if (typeof value[field] === "string") lock[field] = value[field] as string;
    return lock;
  } catch {
    return null;
  }
}

/** The lock files of a worker's state folder that name a process while it runs. */
function lockFiles(directory: string): string[] {
  const files = [path.join(directory, "life-vest", "lock.json"), path.join(directory, "cli-updates", "launcher.json")];
  for (const [parent, file] of [
    ["workspace-authority", path.join(".sync-lock", "owner.json")],
    ["remote-state", "process.lock"],
  ] as const) {
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(path.join(directory, parent));
    } catch {
      continue;
    }
    for (const entry of entries.slice(0, 16)) files.push(path.join(directory, parent, entry, file));
  }
  return files;
}

/** Windows: the image name of process `pid` (such as bun.exe), or null. */
function windowsImage(pid: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { windowsHide: true, timeout: 5_000 }, (error, stdout) => {
      if (error) return resolve(null);
      const match = /^"([^"]+)","(\d+)"/m.exec(String(stdout));
      resolve(match && Number(match[2]) === pid ? match[1]! : null);
    });
  });
}

/** Whether the process a lock names runs: as the worker itself decides it (its PID, and where the
 * computer can tell, its start time, boot and PID namespace). Windows tells only whether some
 * process has the PID, so the process must also be the Bun the worker runs on. */
async function lockRuns(lock: LockProcess): Promise<boolean> {
  let running: boolean;
  try {
    running = lockProcessRunning(lock);
  } catch {
    return false;
  }
  if (!running || process.platform !== "win32") return running;
  return /^bun(\.exe)?$/i.test((await windowsImage(lock.pid)) ?? "");
}

/** A process of the worker whose state is in `directory`, while one runs; null otherwise. `runs` decides whether a
 * lock's process runs: on this computer, unless the folder is in a WSL distribution. */
export async function workerRunningIn(directory: string, runs: (lock: LockProcess) => boolean | Promise<boolean> = lockRuns): Promise<number | null> {
  for (const file of lockFiles(directory)) {
    const lock = readLock(file);
    if (lock && (await runs(lock))) return lock.pid;
  }
  return null;
}

function isDirectory(directory: string): boolean {
  try {
    return fs.statSync(directory).isDirectory();
  } catch {
    return false;
  }
}

/** The prefix that earlier releases' installation directories keep. */
const EARLIER_INSTALLATION_PREFIX = "r5d-";

/**
 * The account workspace of the worker whose state folder is `directory` (its `$OTTI_ROOT`, with each branch's
 * checkout at `projects/<slug>/<branch>`), or null when it holds none: a remote, or a worker before its first start.
 * It is the directory in `workspace/`, named after the server's installation, with or without an `r5d-` prefix by the
 * release that made the state. A worker keeps it under one name, and a moved state leaves a link to it under the
 * other (`r5d-<name>`), which a file system reached from Windows (a WSL distribution's) may not tell apart from a
 * directory. Anything else there leaves it unknown.
 */
export function workspaceIn(directory: string): string | null {
  const parent = path.join(directory, "workspace");
  let names: string[];
  try {
    names = fs.readdirSync(parent);
  } catch {
    return null;
  }
  const found = names.filter((name) => !name.startsWith(".") && isDirectory(path.join(parent, name))).slice(0, 8);
  if (found.length === 2) {
    const [a, b] = found as [string, string];
    if (a === `${EARLIER_INSTALLATION_PREFIX}${b}`) return path.join(parent, b);
    if (b === `${EARLIER_INSTALLATION_PREFIX}${a}`) return path.join(parent, a);
  }
  return found.length === 1 ? path.join(parent, found[0]!) : null;
}

const sameHost = (client: { hostname: string | null; platform: string | null }) =>
  !!client.hostname && client.hostname.toLowerCase() === os.hostname().toLowerCase() && client.platform === process.platform;

/** Windows: the WSL distributions that run now. Elsewhere none. */
const wslDistributionsHere = (): Promise<WslDistribution[]> => (process.platform === "win32" ? runningWslDistributions() : Promise.resolve([]));

/**
 * The workers in `listed` that run in a WSL distribution of this computer: connected Linux workers and remotes whose
 * state folder (`dataDirectory`) is in a distribution that runs, and whose locks there name a process that runs in it.
 * The distributions are asked for only when the server lists such a worker. In order of their labels.
 */
async function workersInWsl(listed: ListedWorker[], distributions: () => Promise<WslDistribution[]>): Promise<ThisComputersWorker[]> {
  const linux = listed.filter((worker) => worker.connected && worker.platform === "linux" && worker.dataDirectory?.startsWith("/"));
  if (!linux.length) return [];
  const found: ThisComputersWorker[] = [];
  for (const distribution of await distributions()) {
    const bootId = wslBootId(distribution.root);
    for (const worker of linux) {
      if (found.some((item) => item.label === worker.label)) continue;
      const directory = wslPath(distribution.root, worker.dataDirectory!);
      if (!directory || !isDirectory(directory)) continue;
      const pid = await workerRunningIn(directory, (lock) => wslLockRuns(distribution.root, bootId, lock));
      if (pid !== null) found.push({ label: worker.label, pid, wsl: distribution.name, workspace: workspaceIn(directory) });
    }
  }
  return found.sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * The workers of `listed`, the account's workers on the server `origin`, that run on this computer: those on this
 * computer itself, in the server's order, then those in its WSL. The app's own worker is among them while it runs.
 */
export async function findWorkersOnThisComputer(input: {
  origin: string;
  listed: ListedWorker[];
  /** The WSL distributions that run on this computer (on Windows, wsl.ts asks wsl.exe). */
  wslDistributions?: () => Promise<WslDistribution[]>;
}): Promise<ThisComputersWorker[]> {
  const roots = workerRoots();
  const found: ThisComputersWorker[] = [];
  for (const worker of input.listed) {
    if (!worker.connected || !sameHost(worker)) continue;
    const directories = [worker.dataDirectory, ...roots.map((root) => workerStateDirectory(root, input.origin, worker.label))].filter(
      (directory): directory is string => !!directory && path.isAbsolute(directory) && isDirectory(directory),
    );
    if (directories.length) {
      // Its state is here: its locks say whether it runs (a stopped worker's registration lingers a moment).
      for (const directory of directories) {
        const pid = await workerRunningIn(directory);
        if (pid === null) continue;
        found.push({ label: worker.label, pid, wsl: null, workspace: workspaceIn(directory) });
        break;
      }
      continue;
    }
    // No state folder of it here: a worker that names its folder is on another computer of the
    // same name; one that doesn't is taken at its word while its heartbeat is fresh.
    if (!worker.dataDirectory && worker.liveness === "connected") found.push({ label: worker.label, pid: null, wsl: null, workspace: null });
  }
  const inWsl = await workersInWsl(input.listed, input.wslDistributions ?? wslDistributionsHere);
  // The server's list changes its order from one answer to the next; what was found keeps one.
  const byLabel = (left: ThisComputersWorker, right: ThisComputersWorker) => left.label.localeCompare(right.label);
  return [...found.sort(byLabel), ...inWsl.filter((worker) => !found.some((item) => item.label === worker.label)).sort(byLabel)];
}
