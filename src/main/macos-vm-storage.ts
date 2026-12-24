import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_SERVER } from "../shared/servers";

/**
 * This Mac's macOS VMs as otti-macos-vm keeps them: a folder each, `<name>.ottivm`, with the VM's `manifest.json`, its
 * disk, and `setup.json` once `otti-macos-vm setup` made it. The app reads them itself before otti-macos-vm is
 * installed here, and what an earlier release's `list` leaves out; otherwise it asks otti-macos-vm.
 */

/** A VM's name, as otti-macos-vm takes it. */
export const VM_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;

/** What setup did for a VM: the account it created, the server it set the VM up for ("" when its file can't be read)
 * and whether it finished. */
export interface VmSetupState {
  account: string | null;
  server: string;
  finished: boolean;
}

/** A VM of this Mac, as otti-macos-vm lists it or as its folder says. */
export interface StoredVm {
  name: string;
  path: string;
  /** otti-macos-vm's word for what it is doing: `running`, `starting`, `stopping`, `paused`, `waiting for unlock`,
   * `busy`, `saved`, `stopped`, `not moved`, or one a later release adds. */
  state: string;
  workerLabel: string | null;
  /** The macOS version it was installed with, such as `27.3.1`. */
  macOS: string | null;
  cpuCount: number | null;
  memoryBytes: number | null;
  /** What its folder takes on this Mac's disk. */
  diskUsedBytes: number | null;
  createdAt: string | null;
  /** Null for a VM setup didn't make. */
  setup: VmSetupState | null;
}

/** Where the VMs are: otti-macos-vm's own storage folder, or the one `--state-root` names. */
export function storageFolder(stateRoot: string | null): string {
  return stateRoot ?? path.join(os.homedir(), "Library", "Application Support", "Octomerge", "macos-vms");
}

const text = (value: unknown, max = 200): string | null => (typeof value === "string" && value.trim() && value.length <= max ? value : null);
const amount = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);

/** What `setup` keeps in a VM's folder (`setup.json`); null for a VM setup didn't make. */
export function setupStateIn(bundle: string): VmSetupState | null {
  let value: { account?: unknown; environment?: { baseUrl?: unknown } | null; done?: unknown } | null;
  try {
    value = JSON.parse(fs.readFileSync(path.join(bundle, "setup.json"), "utf8")) as typeof value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    // Setup's own file that can't be read: setup's VM all the same, for a server the app can't tell.
    return { account: null, server: "", finished: false };
  }
  return {
    account: text(value?.account, 64),
    server: typeof value?.environment?.baseUrl === "string" ? value.environment.baseUrl : DEFAULT_SERVER,
    finished: Array.isArray(value?.done) && value.done.includes("worker"),
  };
}

type Manifest = { workerLabel?: unknown; restoreImage?: { version?: unknown } | null; cpuCount?: unknown; memoryBytes?: unknown; createdAt?: unknown };

function manifestIn(bundle: string): Manifest | null {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(bundle, "manifest.json"), "utf8")) as unknown;
    return value && typeof value === "object" ? (value as Manifest) : null;
  } catch {
    return null;
  }
}

/** The worker label a VM's manifest names. */
export function workerLabelIn(bundle: string): string | null {
  return text(manifestIn(bundle)?.workerLabel, 63);
}

/** What the files of a VM's folder take on this Mac's disk (its disk image is sparse); null when they can't be read. */
async function diskUsedIn(bundle: string): Promise<number | null> {
  try {
    const entries = await fs.promises.readdir(bundle, { withFileTypes: true });
    const sizes = await Promise.all(entries.filter((entry) => entry.isFile()).map(async (entry) => (await fs.promises.stat(path.join(bundle, entry.name))).blocks * 512));
    return sizes.reduce((sum, size) => sum + size, 0);
  } catch {
    return null;
  }
}

/** Everything a VM's folder says of it but its state. */
async function describe(bundle: string): Promise<Omit<StoredVm, "name" | "path" | "state">> {
  const manifest = manifestIn(bundle);
  return {
    workerLabel: text(manifest?.workerLabel, 63),
    macOS: text(manifest?.restoreImage?.version, 40),
    cpuCount: amount(manifest?.cpuCount),
    memoryBytes: amount(manifest?.memoryBytes),
    diskUsedBytes: await diskUsedIn(bundle),
    createdAt: text(manifest?.createdAt, 40),
    setup: setupStateIn(bundle),
  };
}

/** A VM of `otti-macos-vm list --json`, or null for an entry that isn't one. A release before 0.0.203 says only its
 * name, state, label and folder: the folder says the rest. */
export async function vmFromListing(value: unknown): Promise<StoredVm | null> {
  if (!value || typeof value !== "object") return null;
  const entry = value as Record<string, unknown>;
  const name = text(entry.name, 63);
  const bundle = text(entry.path, 4096);
  if (!name || !VM_NAME_PATTERN.test(name) || !bundle) return null;
  const state = text(entry.state, 40) ?? "stopped";
  if (!("setup" in entry)) return { name, path: bundle, state, ...(await describe(bundle)), ...(text(entry.workerLabel, 63) ? { workerLabel: text(entry.workerLabel, 63) } : {}) };
  const setup = entry.setup && typeof entry.setup === "object" ? (entry.setup as Record<string, unknown>) : null;
  return {
    name,
    path: bundle,
    state,
    workerLabel: text(entry.workerLabel, 63),
    macOS: text(entry.macOS, 40),
    cpuCount: amount(entry.cpuCount),
    memoryBytes: amount(entry.memoryBytes),
    diskUsedBytes: amount(entry.diskUsedBytes),
    createdAt: text(entry.createdAt, 40),
    setup: setup ? { account: text(setup.account, 64), server: text(setup.server, 500) ?? "", finished: setup.finished === true } : null,
  };
}

/** The names of the VMs whose window runs now, from the command lines of this person's processes: a VM's window is
 * `OttiMacOSVM start --name <name>`, with the storage folder it was given. */
async function runningVmNames(stateRoot: string | null): Promise<Set<string>> {
  const output = await new Promise<string>((resolve) => {
    execFile("/bin/ps", ["-xo", "command="], { encoding: "utf8", timeout: 10_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => resolve(error ? "" : stdout));
  });
  const names = new Set<string>();
  for (const command of output.split("\n")) {
    const started = /\/OttiMacOSVM start (?:.* )?--name (\S+)/.exec(command);
    if (!started) continue;
    if (stateRoot ? command.includes(`--state-root ${stateRoot}`) : !command.includes("--state-root ")) names.add(started[1]!);
  }
  return names;
}

/** The VMs of the storage folder, without otti-macos-vm: what their folders say, and whether their window runs. */
export async function vmsInFolder(stateRoot: string | null): Promise<StoredVm[]> {
  const folder = storageFolder(stateRoot);
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(folder, { withFileTypes: true });
  } catch {
    return [];
  }
  const names = entries
    .filter((entry) => entry.isDirectory() && entry.name.endsWith(".ottivm"))
    .map((entry) => entry.name.slice(0, -".ottivm".length))
    .filter((name) => VM_NAME_PATTERN.test(name) && manifestIn(path.join(folder, `${name}.ottivm`)) !== null)
    .sort();
  if (!names.length) return [];
  const running = await runningVmNames(stateRoot);
  return await Promise.all(
    names.map(async (name): Promise<StoredVm> => {
      const bundle = path.join(folder, `${name}.ottivm`);
      const state = running.has(name) ? "running" : fs.existsSync(path.join(bundle, "SaveFile.vzvmsave")) ? "saved" : "stopped";
      return { name, path: bundle, state, ...(await describe(bundle)) };
    }),
  );
}
