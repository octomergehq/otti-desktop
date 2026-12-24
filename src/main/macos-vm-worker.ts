import { randomUUID } from "node:crypto";
import { describeError, errorOf, requestJson, sleep, type JsonResult } from "./http";
import { deviceName } from "./macos-vm";
import { hostOf } from "./macos-vm-cli";

/**
 * What a macOS VM holds of an account: its worker, and the sign-in with Full access on its disk. Deleting the VM ends
 * both, unless the person keeps them. The app knows a VM's worker by its sign-in, which asked as `macOS VM (<name>)`
 * and which the server lists with the workers that use it: a worker that merely has the VM's label is another
 * machine's, and is never touched.
 */

/** How often a worker's removal is read again, and how many reads in a row may fail. */
const REMOVAL_POLL_MS = 1_000;
const REMOVAL_READ_FAILURES = 30;
/** How long the server may take to see that the worker of a VM that no longer runs is gone. */
const WORKER_GONE_MS = 75_000;

/** What a VM holds of its account on `server`. */
export type VmAccount =
  /** Its worker. `live`: connected now; `deletesFiles`: its release deletes its copy of the workspace when it is
   * removed, and says first what it couldn't publish. */
  | { kind: "worker"; server: string; label: string; live: boolean; deletesFiles: boolean }
  /** A sign-in that no worker uses (its worker was removed, or never started). */
  | { kind: "sign-in"; server: string; id: string }
  | { kind: "none" }
  /** The app can't tell now, and why, in words. */
  | { kind: "unknown"; server: string | null; why: string };

type Device = { id: string; deviceName: string; createdAt: string; usedBy: Array<{ kind: string; label: string }> };
type Worker = { label: string; live: boolean; deletesFiles: boolean };

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

/** An array of the answer's `key`, its entries read by `read`; null when the answer isn't one. */
function entriesOf<T>(body: unknown, key: string, read: (entry: Record<string, unknown>) => T | null): T[] | null {
  const list = body && typeof body === "object" ? (body as Record<string, unknown>)[key] : null;
  if (!Array.isArray(list)) return null;
  return list.flatMap((entry) => {
    const value = entry && typeof entry === "object" ? read(entry as Record<string, unknown>) : null;
    return value === null ? [] : [value];
  });
}

function readDevice(entry: Record<string, unknown>): Device | null {
  if (typeof entry.id !== "string" || typeof entry.deviceName !== "string" || !Array.isArray(entry.usedBy)) return null;
  const usedBy = (entry.usedBy as unknown[]).flatMap((use) => {
    const { kind, label } = (use ?? {}) as { kind?: unknown; label?: unknown };
    return typeof kind === "string" && typeof label === "string" ? [{ kind, label }] : [];
  });
  // An entry it can't read counts as a use: the sign-in isn't taken for an unused one.
  if (usedBy.length !== entry.usedBy.length) return null;
  return { id: entry.id, deviceName: entry.deviceName, createdAt: typeof entry.createdAt === "string" ? entry.createdAt : "", usedBy };
}

const readWorker = (entry: Record<string, unknown>): Worker | null =>
  typeof entry.label === "string" ? { label: entry.label, live: entry.live === true, deletesFiles: entry.filesDeletable === true } : null;

async function listWorkers(server: string, token: string): Promise<Worker[] | null> {
  const result = await requestJson(`${server}/api/user/workers`, { headers: bearer(token), timeoutMs: 8_000 });
  return result.ok ? entriesOf(result.body, "workers", readWorker) : null;
}

/** What the VM holds of the account `token` signs in to on `server`. */
export async function findVmAccount(vm: { name: string; workerLabel: string | null; createdAt: string | null }, server: string, token: string): Promise<VmAccount> {
  const host = hostOf(server);
  try {
    const [devices, workers] = await Promise.all([requestJson(`${server}/api/auth/devices`, { headers: bearer(token), timeoutMs: 8_000 }), listWorkers(server, token)]);
    const signIns = devices.ok ? entriesOf(devices.body, "devices", readDevice) : null;
    if (!signIns || !workers) return { kind: "unknown", server, why: `${host} didn't list your sign-ins to Otti Desktop` };
    const own = signIns.filter((device) => device.deviceName === deviceName(vm.name));
    const used = vm.workerLabel ? own.find((device) => device.usedBy.some((use) => use.kind === "worker" && use.label === vm.workerLabel)) : undefined;
    if (used) {
      const worker = workers.find((entry) => entry.label === vm.workerLabel);
      return worker ? { kind: "worker", server, ...worker } : { kind: "sign-in", server, id: used.id };
    }
    // Another Mac may have a VM of the same name: only a sign-in from after this VM was made, that nothing uses, and
    // only when there is one.
    const made = Date.parse(vm.createdAt ?? "");
    const unused = own.filter((device) => device.usedBy.length === 0 && Date.parse(device.createdAt) >= made);
    return unused.length === 1 ? { kind: "sign-in", server, id: unused[0]!.id } : { kind: "none" };
  } catch (error) {
    return { kind: "unknown", server, why: `Otti Desktop can't reach ${host} (${describeError(error)})` };
  }
}

/** Ends a sign-in that no worker uses. */
export async function endVmSignIn(account: Extract<VmAccount, { kind: "sign-in" }>, token: string): Promise<void> {
  const result = await requestJson(`${account.server}/api/auth/devices/${encodeURIComponent(account.id)}`, { method: "DELETE", headers: bearer(token), timeoutMs: 20_000 });
  if (!result.ok && result.status !== 404) throw new Error(`${hostOf(account.server)} didn't end the VM's sign-in: ${errorOf(result).message}`);
}

type Removal = { id: string; status: string; phase: string; message: string; error: string | null; unpublished: string[] };

function readRemoval(body: unknown): Removal | null {
  const value = body && typeof body === "object" ? ((body as { removal?: unknown }).removal as Record<string, unknown> | null | undefined) : null;
  if (!value || typeof value.id !== "string" || typeof value.status !== "string") return null;
  const error = value.error && typeof value.error === "object" ? (value.error as { message?: unknown }).message : null;
  const unpublished = (Array.isArray(value.unpublished) ? (value.unpublished as unknown[]) : []).flatMap((item) => {
    const { directory, message } = (item ?? {}) as { directory?: unknown; message?: unknown };
    return [`${typeof directory === "string" ? directory : "Its workspace"}: ${typeof message === "string" ? message : "not published"}`];
  });
  const more = typeof value.unpublishedMore === "number" && value.unpublishedMore > 0 ? [`and ${value.unpublishedMore} more`] : [];
  return {
    id: value.id,
    status: value.status,
    phase: typeof value.phase === "string" ? value.phase : "",
    message: typeof value.message === "string" ? value.message : "",
    error: typeof error === "string" ? error : null,
    unpublished: [...unpublished, ...more],
  };
}

/**
 * Removes a VM's worker from its account and signs the VM out, as the worker's settings do with "sign out the whole
 * machine". A connected worker first publishes what it has. `deleteFiles`: the VM's disk goes for good afterwards, so
 * the removal stops, with nothing changed, when the worker couldn't publish everything; `loses` then asks whether to
 * go on without it. Resolves with whether the worker was removed (false: the person kept it); throws why it couldn't
 * be.
 */
export async function removeVmWorker(
  account: Extract<VmAccount, { kind: "worker" }>,
  token: string,
  options: { vmRuns: boolean; deleteFiles: boolean; say: (message: string) => void; loses: (unpublished: string[]) => Promise<boolean>; signal: AbortSignal },
): Promise<boolean> {
  const { server, label } = account;
  const { say, signal } = options;
  const host = hostOf(server);
  const failed = (why: string) => new Error(`${host} couldn't remove its worker ${label}: ${why}`);
  say(`Removing its worker ${label}…`);
  // The worker of a VM that no longer runs: the server may still take it for connected, and would wait for its answer.
  if (!options.vmRuns && account.live) {
    say(`Waiting until ${host} sees that its worker ${label} is off…`);
    for (const until = Date.now() + WORKER_GONE_MS; Date.now() < until && !signal.aborted; ) {
      const listed = await listWorkers(server, token).catch(() => null);
      if (listed && !listed.some((worker) => worker.label === label && worker.live)) break;
      await sleep(3_000, signal);
    }
  }
  const deleteFiles = options.deleteFiles && options.vmRuns && account.live && account.deletesFiles;
  for (let force = false; ; force = true) {
    const started = await requestJson(`${server}/api/user/workers/${encodeURIComponent(label)}/remove`, {
      method: "POST",
      headers: bearer(token),
      body: { requestId: randomUUID(), signIn: "whole", deleteFiles, ...(force ? { force: true } : {}) },
      timeoutMs: 30_000,
      signal,
    });
    // It left the account meanwhile.
    if (started.status === 404) return true;
    let removal = started.ok ? readRemoval(started.body) : null;
    if (!removal) throw failed(errorOf(started).message);
    for (let failures = 0; removal.status === "pending" || removal.status === "running"; ) {
      // The server's words name the worker.
      if (removal.message) say(`${removal.message}…`);
      await sleep(REMOVAL_POLL_MS, signal);
      if (signal.aborted) throw failed("Otti Desktop quit. The removal goes on by itself; the VM wasn't deleted.");
      const read: JsonResult | null = await requestJson(`${server}/api/user/worker-removals/${encodeURIComponent(removal.id)}`, { headers: bearer(token), timeoutMs: 15_000 }).catch(() => null);
      const next: Removal | null = read?.ok ? readRemoval(read.body) : null;
      if (next) {
        removal = next;
        failures = 0;
      } else if (++failures >= REMOVAL_READ_FAILURES) throw failed("it no longer answers. The removal goes on by itself; Settings → Workers shows it.");
    }
    if (removal.status === "succeeded") return true;
    if (removal.phase !== "paused" || force) throw failed(removal.error ?? removal.message);
    if (!(await options.loses(removal.unpublished))) return false;
  }
}
