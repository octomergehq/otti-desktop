import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { LockProcess } from "@ricsam/r5d-api/client-update";

/**
 * Workers in WSL on Windows. A worker that runs in a WSL distribution of this computer reports Linux, and keeps its
 * state folder in the distribution's own file system. Windows reaches that file system at `\\wsl.localhost\<name>\`
 * (`\\wsl$\<name>\` on Windows 10 releases before it), `/proc` included: so the app reads such a worker's locks and
 * checks the processes they name as the worker itself does, in the distribution that holds them.
 *
 * Only distributions that run are ever read: reaching a stopped distribution's files would start it.
 */

/** A distribution as this computer reaches it. */
export interface WslDistribution {
  name: string;
  /** Where Windows reaches its files, such as `\\wsl.localhost\Ubuntu`. */
  root: string;
}

/** The names WSL gives distributions: letters, digits, `.`, `_` and `-`. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** wsl.exe from the system folder, never one that comes first on PATH. */
function wslExecutable(): string {
  return path.join(process.env.SystemRoot || process.env.windir || "C:\\Windows", "System32", "wsl.exe");
}

/** The distribution names in what `wsl.exe --list --quiet` printed: UTF-8 where it honours WSL_UTF8, UTF-16 in
 * releases that predate it. Anything else it prints, such as a message that none runs, names no distribution. */
export function wslDistributionNamesIn(output: Buffer): string[] {
  const text = output.includes(0) ? output.toString("utf16le") : output.toString("utf8");
  const names = text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => NAME.test(line));
  return [...new Set(names)].slice(0, 32);
}

/** The names of the distributions that run now (`wsl.exe --list --running --quiet`): none outside Windows, without
 * WSL, or when it doesn't answer within 5 seconds. Listing starts none of them. */
export function runningWslDistributionNames(): Promise<string[]> {
  if (process.platform !== "win32") return Promise.resolve([]);
  return new Promise((resolve) => {
    execFile(
      wslExecutable(),
      ["--list", "--running", "--quiet"],
      { encoding: "buffer", windowsHide: true, timeout: 5_000, maxBuffer: 64 * 1024, env: { ...process.env, WSL_UTF8: "1" } },
      (error, stdout) => resolve(error || !stdout?.length ? [] : wslDistributionNamesIn(stdout)),
    );
  });
}

function isDirectory(directory: string): boolean {
  try {
    return fs.statSync(directory).isDirectory();
  } catch {
    return false;
  }
}

/** Where Windows reaches the files of the running distribution `name`, or null when it can't. */
export function wslDistributionRoot(name: string): string | null {
  if (!NAME.test(name)) return null;
  for (const host of ["wsl.localhost", "wsl$"]) {
    const root = `\\\\${host}\\${name}`;
    if (isDirectory(`${root}\\`)) return root;
  }
  return null;
}

/** The distributions that run now, as this computer reaches their files. */
export async function runningWslDistributions(): Promise<WslDistribution[]> {
  const distributions: WslDistribution[] = [];
  for (const name of await runningWslDistributionNames()) {
    const root = wslDistributionRoot(name);
    if (root) distributions.push({ name, root });
  }
  return distributions;
}

/** The path of the Linux path `file` in the distribution at `root`, or null for one it can't name: a relative path,
 * one with `.` or `..`, or one with characters a Windows path can't hold. */
export function wslPath(root: string, file: string): string | null {
  if (!file.startsWith("/") || file.length > 4096 || /[\\\0:*?"<>|]/.test(file)) return null;
  const parts = file.split("/").filter(Boolean);
  if (!parts.length || parts.some((part) => part === "." || part === "..")) return null;
  return path.join(root, ...parts);
}

/** The distribution's boot ID (WSL 2's distributions share one), or null. */
export function wslBootId(root: string): string | null {
  try {
    return fs.readFileSync(path.join(root, "proc", "sys", "kernel", "random", "boot_id"), "utf8").trim() || null;
  } catch {
    return null;
  }
}

/** A process's PID, state and start time from its `/proc/<pid>/stat` (the start time is field 22), or null. */
function procStat(file: string): { pid: number; state: string; startTime: string } | null {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  // The command, in parentheses, may itself hold ")" and spaces: the fields after it start with the state.
  const command = text.lastIndexOf(")");
  const fields = text.slice(command + 2).split(" ");
  const pid = Number(text.slice(0, text.indexOf(" ")));
  if (command < 0 || !Number.isSafeInteger(pid) || !/^\d+$/.test(fields[19] ?? "")) return null;
  return { pid, state: fields[0]!, startTime: fields[19]! };
}

/**
 * Whether the process a lock names runs in the distribution at `root` (`bootId`: its boot ID), as the worker decides
 * it: the boot and the process's start time, where the lock records them, else whether a process has the PID. A
 * distribution's `/proc` shows its own processes, so the lock's PID namespace needs no check of its own here.
 */
export function wslLockRuns(root: string, bootId: string | null, lock: LockProcess): boolean {
  const proc = path.join(root, "proc", String(lock.pid));
  if (typeof lock.startTime !== "string" || typeof lock.bootId !== "string") return isDirectory(proc);
  if (!bootId || lock.bootId !== bootId) return false;
  const stat = procStat(path.join(proc, "stat"));
  if (!stat || stat.pid !== lock.pid || stat.startTime !== lock.startTime) return false;
  if (!stat.state.startsWith("Z")) return true;
  // A zombie: exited, unless other threads of it still run.
  try {
    return fs.readdirSync(path.join(proc, "task")).length > 1;
  } catch {
    return false;
  }
}
