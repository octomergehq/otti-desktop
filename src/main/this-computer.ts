import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { lockProcessRunning, type LockProcess } from "@ricsam/r5d-api/client-update";

/**
 * This computer's worker. Otti Desktop runs one worker per computer, and a worker started outside
 * the app (by hand, by a service, or by an earlier install) counts as this computer's worker,
 * whichever server it serves. It is found two ways:
 *
 * - **Its locks.** While a worker runs, its state folder holds lock files naming its processes
 *   (its life vest's, its updating launcher's, its workspace's or, for a remote, its process
 *   lock). The folders of workers started without `--root` are in the default root, one per
 *   server and label, so a worker that can't reach its server is found too.
 * - **The server's list of the account's workers.** A connected worker or remote whose host name
 *   and platform are this computer's, which also finds a worker with another root. When its state
 *   folder is on this computer, its locks decide; a folder this computer doesn't have means another
 *   computer of the same name.
 */

/** A worker of the account as `GET /api/user/workers` lists it: what this computer needs of it. */
export interface ListedWorker {
  label: string;
  /** Connected, possibly with a late heartbeat (`stale`); a worker past its lease is not. */
  connected: boolean;
  liveness: "connected" | "stale" | "disconnected" | null;
  hostname: string | null;
  platform: string | null;
  /** Where it keeps its state, as it reported it; null when its release doesn't say. */
  dataDirectory: string | null;
}

/** A worker that runs on this computer. */
export interface ThisComputersWorker {
  /** Its label, when the server lists it or its state folder tells; null otherwise. */
  label: string | null;
  /** The server it serves, when known. */
  server: string | null;
  /** A process of it (its life vest's, or the one its lock names), when a lock named one. */
  pid: number | null;
}

const KEY = /^[0-9a-f]{32}$/;
const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value : null);

/** Where a worker started without `--root` or `OTTI_WORKER_ROOT` keeps its state. */
export function defaultWorkerRoot(): string {
  return path.join(os.homedir(), ".local", "share", "r5d");
}

/** The roots to look in: the default one, and the one OTTI_WORKER_ROOT names for this app's environment. */
function workerRoots(): string[] {
  const roots = [defaultWorkerRoot()];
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
    const liveness = worker.liveness === "connected" || worker.liveness === "stale" || worker.liveness === "disconnected" ? worker.liveness : null;
    workers.push({
      label,
      connected: (worker.status === "connected" || worker.live === true) && liveness !== "disconnected",
      liveness,
      hostname: text(identity.hostname) ?? text(hostInfo.hostname),
      platform: text(identity.platform) ?? text(hostInfo.platform),
      dataDirectory: text(worker.dataDirectory),
    });
  }
  return workers;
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

/** Where otti-browser keeps a server's browser when it is started without `--root`, as the app starts it:
 * `~/.r5d/personal-browser/` and the first 24 hex digits of the SHA-256 of the server's origin. */
export function browserStateDirectory(origin: string): string {
  return path.join(os.homedir(), ".r5d", "personal-browser", createHash("sha256").update(origin).digest("hex").slice(0, 24));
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

/** A process of the worker whose state is in `directory`, while one runs; null otherwise. */
export async function workerRunningIn(directory: string): Promise<number | null> {
  for (const file of lockFiles(directory)) {
    const lock = readLock(file);
    if (lock && (await lockRuns(lock))) return lock.pid;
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

/** A folder's path as given and its real path, for telling whether two names are the same folder. */
function placesOf(directory: string): string[] {
  const resolved = path.resolve(directory);
  try {
    return [resolved, fs.realpathSync(resolved)];
  } catch {
    return [resolved];
  }
}

/** The state folders under the roots whose worker runs, with a process of each; `own` folders (the app's own
 * worker's) are left out. */
async function runningStateDirectories(own: Set<string>): Promise<Map<string, number>> {
  const running = new Map<string, number>();
  for (const root of workerRoots()) {
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(path.join(root, "personal"));
    } catch {
      continue;
    }
    for (const entry of entries.filter((name) => KEY.test(name)).slice(0, 200)) {
      const directory = path.join(root, "personal", entry);
      if (placesOf(directory).some((place) => own.has(place))) continue;
      const pid = await workerRunningIn(directory);
      if (pid !== null) running.set(directory, pid);
    }
  }
  return running;
}

const sameHost = (client: { hostname: string | null; platform: string | null }) =>
  !!client.hostname && client.hostname.toLowerCase() === os.hostname().toLowerCase() && client.platform === process.platform;

/**
 * Finds the worker that runs on this computer, if one does.
 * - `origin` is the connected server, and `listed` the account's workers there (null when they
 *   couldn't be read).
 * - `names` are other servers and labels that may name a state folder, such as the labels this
 *   app used for the servers it knows.
 */
export async function findThisComputersWorker(input: {
  origin: string | null;
  listed: ListedWorker[] | null;
  names: Array<{ server: string; label: string }>;
  /** The state folders of the app's own worker, while it runs and until its locks are released after it stopped:
   * its processes are the app's, never a worker started without it. */
  own?: string[];
}): Promise<ThisComputersWorker | null> {
  const roots = workerRoots();
  const own = new Set((input.own ?? []).flatMap(placesOf));
  const isOwn = (directory: string) => placesOf(directory).some((place) => own.has(place));
  const running = await runningStateDirectories(own);
  // A running state folder's server and label, where one of the known pairs names it.
  const named = new Map<string, { server: string; label: string }>();
  const pairs = [...(input.origin ? (input.listed ?? []).map((worker) => ({ server: input.origin!, label: worker.label })) : []), ...input.names];
  for (const pair of pairs)
    for (const root of roots) {
      const directory = workerStateDirectory(root, pair.server, pair.label);
      if (running.has(directory) && !named.has(directory)) named.set(directory, pair);
    }

  // A connected worker of the account with this computer's name and platform.
  if (input.origin)
    for (const worker of input.listed ?? []) {
      if (!worker.connected || !sameHost(worker)) continue;
      const directories = [worker.dataDirectory, ...roots.map((root) => workerStateDirectory(root, input.origin!, worker.label))].filter(
        (directory): directory is string => !!directory && path.isAbsolute(directory) && isDirectory(directory),
      );
      if (directories.length) {
        // Its state is here: its locks say whether it runs (a stopped worker's registration lingers a moment). The
        // app's own worker's folder counts as here but never as running without the app.
        for (const directory of directories) {
          if (isOwn(directory)) continue;
          const pid = running.get(directory) ?? (await workerRunningIn(directory));
          if (pid !== null) return { label: worker.label, server: input.origin, pid };
        }
        continue;
      }
      // No state folder of it here: a worker that names its folder is on another computer of the
      // same name; one that doesn't is taken at its word while its heartbeat is fresh.
      if (!worker.dataDirectory && worker.liveness === "connected") return { label: worker.label, server: input.origin, pid: null };
    }

  // A worker whose locks say it runs, though the server doesn't list it as connected here: one
  // that can't reach its server, or that serves another server or account.
  const found = [...running].map(([directory, pid]) => ({ label: named.get(directory)?.label ?? null, server: named.get(directory)?.server ?? null, pid }));
  return found.find((worker) => worker.server === input.origin) ?? found.find((worker) => worker.server) ?? found[0] ?? null;
}
