import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { app } from "electron";
import { describeError } from "./http";
import { within } from "./local-folders";
import { log } from "./log";
import { settings, updateSettings } from "./settings";
import { appWorkerRoot, workerRunningIn } from "./this-computer";

/**
 * Where the app's worker keeps its copy of the projects on Windows: in a folder in the person's profile, unless they
 * choose another one before it starts, since that disk may be small (`chooseWorkerFolder` in supervisor.ts). The pages
 * that start the worker for the first time show the folder. On macOS and Linux it is the app's own (`appWorkerRoot`).
 */

/** Whether the person can choose the folder of this computer's worker. */
export const CHOOSES_WORKER_FOLDER = process.platform === "win32";

/** How long the folder's path may be. Git for Windows takes no longer one for the repositories, whose folders the
 * worker makes in it. */
const MAX_LENGTH = 64;

/** The worker's files need access lists, so that no other account of the computer reads them. */
const FORMATS = ["NTFS", "ReFS"];

/** What a program keeps in sync with a server of its own: it moves files there away, and holds them, at any time. */
const SYNCED: ReadonlyArray<[name: string, folder: RegExp]> = [
  ["OneDrive", /^OneDrive( - .+)?$/i],
  ["Dropbox", /^Dropbox( \(.+\))?$/i],
  ["iCloud", /^iCloud ?Drive$/i],
  ["Google Drive", /^(Google|My) Drive$/i],
];

/** The folder for a server's worker: the one chosen for it or for another server, else one in the person's profile, or
 * beside Windows where that path is too long. */
export function workerFolder(origin: string): string {
  const own = appWorkerRoot(), chosen = settings().workerFolders;
  if (!CHOOSES_WORKER_FOLDER) return own;
  return chosen[origin] ?? Object.values(chosen).find((folder) => folder !== own) ?? (Buffer.byteLength(own) > MAX_LENGTH ? path.join(path.parse(own).root, "otti") : own);
}

/** Whether the folder is settled: the person chose it, or the worker started there. Who runs only the remote, which has the
 * same packages, has none yet. */
export const workerFolderSettled = (origin: string): boolean => !CHOOSES_WORKER_FOLDER || settings().workerFolders[origin] !== undefined;

export function rememberWorkerFolder(origin: string, folder: string): void {
  updateSettings((current) => {
    current.workerFolders[origin] = folder;
  });
  noteWorkerFolders();
}

/** Tells the uninstaller (assets/installer.nsh), which reads no JSON, where projects lie beside the app's own folder: other
 * folders, and WSL. A folder that the person changed for another one still has its copy of them, until somebody deletes it. In UTF-16, which
 * Windows takes an INI file for only with its mark: else it would read other letters than English ones wrongly. */
export function noteWorkerFolders(): void {
  if (!CHOOSES_WORKER_FOLDER) return;
  const file = path.join(app.getPath("userData"), "worker-folders.ini");
  try {
    const before = fs.existsSync(file) ? [...fs.readFileSync(file).toString("utf16le").matchAll(/^\d+=(.+?)\r?$/gm)].map(([, folder]) => folder!).filter((folder) => contentsOf(folder) === "worker") : [];
    const folders = [...new Set([...before, ...Object.values(settings().workerFolders)])].filter((folder) => folder !== appWorkerRoot());
    const inWsl = Object.values(settings().places).flatMap(({ worker }) => Object.entries(worker?.known ?? {}).map(([distribution, { folder }]) => `${folder}/worker in ${distribution}`));
    const section = (name: string, lines: string[]) => (lines.length ? `[${name}]\r\n${lines.map((line, index) => `${index}=${line}\r\n`).join("")}` : "");
    const text = section("folders", folders) + section("wsl", [...new Set(inWsl)]);
    if (text) fs.writeFileSync(file, Buffer.from(`\ufeff${text}`, "utf16le"));
    else fs.rmSync(file, { force: true });
  } catch (error) {
    // The uninstaller names those of before then.
    log.warn("Can't note the worker's folder for the uninstaller:", describeError(error));
  }
}

/** The state folders of the workers that keep theirs in `folder`: named after a server and a label (`workerStateDirectory`). */
export function statesIn(folder: string): string[] {
  const parent = path.join(folder, "personal");
  try {
    return fs.readdirSync(parent).filter((name) => /^[0-9a-f]{32}$/.test(name)).map((name) => path.join(parent, name));
  } catch {
    return [];
  }
}

/** Whether a worker keeps its copy of the projects in `folder`, or did. */
const keepsProjects = (folder: string): boolean => statesIn(folder).length > 0;

/** What is in a folder: nothing (or no folder), what a worker kept there, or something else. */
function contentsOf(folder: string): "nothing" | "worker" | "other" {
  try {
    const names = fs.readdirSync(folder);
    return !names.length ? "nothing" : names.every((name) => name === "personal") || keepsProjects(folder) ? "worker" : "other";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "nothing" : "other";
  }
}

/** The worker's folder in the one that the person chose: that one itself where it is empty or a worker's, else `otti` in
 * it, as for a disk. */
export function folderIn(chosen: string): string {
  const folder = path.resolve(chosen);
  return folder !== path.parse(folder).root && contentsOf(folder) !== "other" ? folder : path.join(folder, "otti");
}

/** The nearest folder on the way to `folder` that is there. */
function existingFolder(folder: string): string {
  let at = folder;
  while (!fs.existsSync(at) && path.dirname(at) !== at) at = path.dirname(at);
  return at;
}

/** Where the dialog for another folder than `folder` begins: at another disk of this computer, if it has one, since that is
 * what most who change it look for. */
export async function otherFolderFrom(folder: string): Promise<string> {
  if (folder !== appWorkerRoot()) return existingFolder(path.dirname(folder));
  const own = path.parse(folder).root;
  return [...(await disks())].find(([root, { type, format }]) => type === "Fixed" && FORMATS.includes(format) && root !== own.toUpperCase())?.[0] ?? own;
}

/** Why the worker for `origin` can't keep the projects in `folder`, as a sentence for the person; null when it can. */
export async function folderProblem(origin: string, folder: string): Promise<string | null> {
  const drive = path.parse(folder).root;
  if (!/^[A-Za-z]:\\$/.test(drive)) return "That folder is on the network. Choose one on a disk of this computer.";
  const disk = (await disks()).get(drive.toUpperCase());
  if (disk?.type === "Network") return `${drive} is on the network. Choose a folder on a disk of this computer.`;
  if (disk && disk.type !== "Fixed") return `${drive} is a removable drive. Choose a folder on a disk that stays in this computer.`;
  if (disk?.format === "-") return `${drive} can't be read now. Choose a folder on another disk.`;
  if (disk && !FORMATS.includes(disk.format)) return `${drive} is formatted as ${disk.format}. Choose a folder on a disk that is formatted as NTFS.`;
  const synced = SYNCED.find(([, name]) => folder.split(path.sep).some((part) => name.test(part)))?.[0]
    ?? (["OneDrive", "OneDriveConsumer", "OneDriveCommercial"].some((name) => process.env[name] && within(folder, process.env[name]!, path.sep)) ? "OneDrive" : null);
  if (synced) return `${synced} synchronizes that folder. Choose one that is only on this computer.`;
  if ([app.getPath("userData"), path.dirname(app.getPath("exe"))].some((own) => within(folder, own, path.sep))) return "That folder is the app's own, and is deleted with the app. Choose another one.";
  if (Buffer.byteLength(folder) > MAX_LENGTH) return `Git takes no path as long as ${folder}. Choose one of at most ${MAX_LENGTH} characters.`;
  if (contentsOf(folder) === "other") return `There are other files in ${folder}. Choose another folder.`;
  if (await isAnothers(origin, folder)) return `Another worker runs in ${folder}. Choose another folder.`;
  // A worker doesn't start inside another one's folder: its files would count as that one's.
  for (let at = folder; at !== drive; ) {
    at = path.dirname(at);
    if (keepsProjects(at)) return `${at} holds a worker's copy of your projects. Choose a folder outside it.`;
  }
  const there = existingFolder(folder), probe = path.join(there, `.otti-${randomUUID().slice(0, 8)}`);
  try {
    fs.mkdirSync(probe);
    fs.rmdirSync(probe);
  } catch {
    return `You can't make folders in ${there}. Choose another folder.`;
  }
  return null;
}

/** Whether a worker that isn't the app's runs with its state in `folder`: the uninstaller ends what runs in the app's. The
 * one for `origin` runs nowhere now, so what runs in a folder that was only chosen for it isn't the app's either. */
async function isAnothers(origin: string, folder: string): Promise<boolean> {
  if (folder === appWorkerRoot() || Object.entries(settings().workerFolders).some(([server, chosen]) => server !== origin && chosen === folder)) return false;
  for (const state of statesIn(folder)) if ((await workerRunningIn(state)) !== null) return true;
  return false;
}

/** This computer's disks, by root (`D:\`): Fixed, Removable, Network, …, and the file system of a fixed one. Empty where
 * Windows doesn't say. */
function disks(): Promise<Map<string, { type: string; format: string }>> {
  // Asked for its file system, a network drive whose computer is off answers after many seconds.
  const script = `[System.IO.DriveInfo]::GetDrives() | ForEach-Object { "$($_.Name) $($_.DriveType) $(if ($_.DriveType -eq 'Fixed' -and $_.IsReady) { $_.DriveFormat } else { '-' })" }`;
  const program = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return new Promise((resolve) => {
    execFile(program, ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout: 15_000 }, (_error, stdout) =>
      resolve(new Map([...String(stdout).matchAll(/^([A-Z]:\\) (\w+) (\S+)\s*$/gim)].map(([, root, type, format]) => [root!.toUpperCase(), { type: type!, format: format! }]))),
    );
  });
}
