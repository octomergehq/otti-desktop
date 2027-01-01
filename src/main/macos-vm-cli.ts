import { spawn, type ChildProcess } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { app } from "electron";
import { compareVersions } from "../shared/releases";
import { isDevelopment } from "./build-info";
import { msSince, NEVER, thisMoment, type Moment } from "./elapsed";
import { clientHeaders, sleep } from "./http";
import { binIn, installedVersionIn, installVerifiedPackages } from "./install";
import { clientEnvironment } from "./install-archives";
import { log, type RotatingLog } from "./log";
import { vmFromListing, type StoredVm } from "./macos-vm-storage";
import { ensureNodeRuntime, findNodeRuntime, type NodeRuntime } from "./runtime";
import type { ClientRelease } from "./server-info";
import { consentCovers, rememberConsent, settings } from "./settings";

/**
 * otti-macos-vm, which makes and runs this Mac's macOS VMs, as the app gets and runs it: the front door from the
 * server's npm registry, at its newest release, installed into the app's own folder as this computer's clients are
 * (each package checked against its integrity, no package scripts), once the person allows the server to in a native
 * dialog. The setup (macos-vm.ts) and the list of VMs with its actions (macos-vms.ts) share it.
 */

/** The front door the app installs: `otti-macos-vm`. */
export const MACOS_VM_PACKAGE = "@octomerge/otti-macos-vm";
/** The first release whose `setup` sets a VM up by itself. */
export const FIRST_SETUP_RELEASE = "0.0.201";
/** The first release that starts a VM for good (`start --detach`) and shuts one down without anyone at its screen. */
export const FIRST_CONTROL_RELEASE = "0.0.203";
/** How often a VM's start looks for a newer release, and how long it waits for the answer. */
const UPDATE_CHECK_MS = 6 * 60 * 60_000;
const UPDATE_WAIT_MS = 5_000;

/** Whether this computer can run macOS VMs: a Mac with Apple silicon. */
export function macosVmSupported(): boolean {
  return process.platform === "darwin" && process.arch === "arm64";
}

export function hostOf(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

export function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/** What a development build (`bun run dev`) may use instead of the release, to try a CLI before it is published
 * without touching this Mac's own VMs: `OTTI_DESKTOP_MACOS_VM_CLI`, a program that stands in for `otti-macos-vm` (a
 * `.js`, `.cjs` or `.mjs` file runs with Node.js); `OTTI_DESKTOP_MACOS_VM_STATE_ROOT`, the folder of the VMs
 * (`--state-root`); `OTTI_DESKTOP_MACOS_VM_SETUP_ARGS`, a JSON array of more arguments for `setup`, such as
 * `["--ipsw", "/path/to/restore.ipsw"]`. Other builds ignore them. */
function developmentOverrides(): { cli: string | null; stateRoot: string | null; setupArgs: string[] } {
  if (!isDevelopment) return { cli: null, stateRoot: null, setupArgs: [] };
  const value = (name: string) => process.env[name]?.trim() || null;
  let setupArgs: string[] = [];
  const raw = value("OTTI_DESKTOP_MACOS_VM_SETUP_ARGS");
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) setupArgs = parsed;
      else log.warn("OTTI_DESKTOP_MACOS_VM_SETUP_ARGS isn't a JSON array of strings: ignored.");
    } catch {
      log.warn("OTTI_DESKTOP_MACOS_VM_SETUP_ARGS isn't JSON: ignored.");
    }
  }
  const cli = value("OTTI_DESKTOP_MACOS_VM_CLI");
  const stateRoot = value("OTTI_DESKTOP_MACOS_VM_STATE_ROOT");
  return { cli: cli ? path.resolve(cli) : null, stateRoot: stateRoot ? path.resolve(stateRoot) : null, setupArgs };
}

/** How the app runs otti-macos-vm: its command, and the arguments before the CLI's own. */
export interface Cli {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  /** What its processes' command lines name. */
  marker: string;
  /** The folder it is installed in; the program itself for a development build's own. */
  prefix: string;
  /** Its release; "development" for a development build's own. */
  version: string;
}

/** One event otti-macos-vm prints with `--json`. */
export type CliEvent = { event: string; [key: string]: unknown };

export interface RunHandlers {
  onEvent: (event: CliEvent) => void;
  /** A line on standard output that is no event. */
  onLine?: (line: string) => void;
  onStderr?: (line: string) => void;
  /** Its process, once it runs. */
  onSpawn?: (child: ChildProcess) => void;
  /** Ends it (SIGTERM to its process group) when it takes longer. */
  timeoutMs?: number;
  /** Where its output goes; null for a command that runs every few seconds. */
  log: RotatingLog | null;
  /** It runs for as long as a setup does: otti-macos-vm isn't replaced meanwhile. */
  long?: boolean;
}

/** The person doesn't allow otti-macos-vm on this computer. `asked`: they said so just now, in the dialog. Otherwise they
 * did before in this run of the app, and nothing they clicked asked again. */
export class InstallDeclined extends Error {
  constructor(readonly asked: boolean) {
    super("Not allowed on this computer. Try again to be asked again.");
  }
}

export interface GetOptions {
  /** The oldest release that can do it. */
  minimum: string;
  /** What that release does, in words: "sets up VMs". */
  does: string;
  /** Why the app needs it, for the dialog: "To set up the macOS VM"; and what it does then, in a sentence. */
  purpose: string;
  explains: string;
  /** Whether to look for a newer release first: always, at most every few hours, or only when none here will do. */
  update: "always" | "sometimes" | "never";
  /** A click of the person's asked for it. Once they declined, only that asks again, so that a server's page can't ask
   * over and over. */
  clicked: boolean;
  confirm: (message: string, detail: string) => Promise<boolean>;
  progress: (message: string) => void;
  log: RotatingLog;
  /** Whether what needed it was called off meanwhile: null is answered then. */
  stopped: () => boolean;
}

/** Signals a process and what it started (its process group). */
export function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Gone already.
    }
  }
}

/** Why a command ended without an event that says so: the last words on its standard error. */
export function lastWords(stderr: string[]): string {
  return stderr
    .join("\n")
    .trim()
    .split("\n")
    .slice(-3)
    .join(" ")
    .replace(/^otti-macos-vm:\s*/, "");
}

export class MacosVmCli {
  readonly overrides = developmentOverrides();
  /** The commands that run from each server's folder: a setup among them (`long`) keeps it as it is. */
  private readonly users = new Set<{ prefix: string; long: boolean; ended: Promise<unknown> }>();
  /** While a server's otti-macos-vm is replaced, its commands wait. */
  private readonly replacing = new Map<string, Promise<void>>();
  /** The servers the person declined in this run of the app. */
  private readonly declined = new Set<string>();
  private readonly checkedAt = new Map<string, Moment>();
  private node: NodeRuntime | null = null;

  constructor(
    private readonly deps: {
      /** The server's client release (where its npm registry is), read anew. */
      release(origin: string): Promise<ClientRelease | null>;
    },
  ) {}

  /** The arguments that name the CLI's VM folder, in a development build that has one. */
  stateRootArgs(): string[] {
    return this.overrides.stateRoot ? ["--state-root", this.overrides.stateRoot] : [];
  }

  /** Where the server's otti-macos-vm is installed: beside its clients, in the app's own folder. */
  private prefix(origin: string): string {
    return path.join(app.getPath("userData"), "clients", new URL(origin).host.replace(/[^A-Za-z0-9.-]+/g, "_"), "macos-vm");
  }

  /** The CLI's environment: the clients' own, with Node.js first on PATH, and the server whose error reporting it
   * uses. */
  private environment(origin: string, node: NodeRuntime): NodeJS.ProcessEnv {
    return { ...clientEnvironment([node.binDirectory]), OTTI_BASE_URL: origin };
  }

  private development(origin: string, node: NodeRuntime, program: string): Cli {
    const script = /\.[cm]?js$/.test(program);
    return { command: script ? node.node : program, args: script ? [program] : [], env: this.environment(origin, node), marker: program, prefix: program, version: "development" };
  }

  private at(origin: string, node: NodeRuntime, version: string): Cli {
    const prefix = this.prefix(origin);
    const bin = binIn(prefix, MACOS_VM_PACKAGE);
    return { command: node.node, args: [bin], env: this.environment(origin, node), marker: bin, prefix, version };
  }

  /**
   * The server's otti-macos-vm that is installed here, at `minimum` or newer, while the person allows the server to
   * run it here; null for none. Nothing is downloaded and nobody is asked.
   */
  async installed(origin: string, minimum = FIRST_SETUP_RELEASE): Promise<Cli | null> {
    const node = (this.node ??= await findNodeRuntime());
    if (!node) return null;
    if (this.overrides.cli) return this.development(origin, node, this.overrides.cli);
    if (!settings().clientConsent[origin]?.packages.includes(MACOS_VM_PACKAGE)) return null;
    const version = installedVersionIn(this.prefix(origin), MACOS_VM_PACKAGE);
    if (!version || compareVersions(version, minimum) < 0) return null;
    try {
      return this.at(origin, node, version);
    } catch {
      return null;
    }
  }

  /**
   * The server's otti-macos-vm: the one here when it will do, else the newest release of the server's registry,
   * installed once the person allows it. Null when it was called off (`stopped`); throws why there is none.
   */
  async get(origin: string, options: GetOptions): Promise<Cli | null> {
    const host = hostOf(origin);
    if (this.overrides.cli) {
      const node = (this.node ??= await ensureNodeRuntime(options.progress));
      return options.stopped() ? null : this.development(origin, node, this.overrides.cli);
    }
    const here = await this.installed(origin, options.minimum);
    const prefix = this.prefix(origin);
    const setupRuns = () => [...this.users].some((user) => user.prefix === prefix && user.long);
    const checkedLately = msSince(this.checkedAt.get(origin) ?? NEVER) < UPDATE_CHECK_MS;
    if (here && (options.update === "never" || (options.update === "sometimes" && checkedLately) || setupRuns())) return here;

    let newest: { registry: string; version: string } | null;
    try {
      const answer = (async () => {
        const release = await this.deps.release(origin);
        if (!release) throw new Error(`${host} didn't say where its npm registry is. Try again in a moment.`);
        return { registry: release.registry, version: await this.newestRelease(release.registry, host, options) };
      })();
      newest = here && options.update === "sometimes" ? await Promise.race([answer, sleep(UPDATE_WAIT_MS).then(() => null)]) : await answer;
    } catch (error) {
      if (!here) throw error;
      newest = null;
    }
    if (options.stopped()) return null;
    // Out of reach of the server or its registry: the one here does.
    if (here && !newest) return here;
    const { registry, version } = newest!;
    if (here?.version === version) {
      this.checkedAt.set(origin, thisMoment());
      return here;
    }
    if (setupRuns()) throw new Error("A macOS VM is being set up. Try again once it's done.");
    const allowed = await this.consent(origin, registry, options);
    if (options.stopped()) return null;
    if (allowed !== true) throw new InstallDeclined(allowed === false);
    const node = await ensureNodeRuntime(options.progress);
    if (options.stopped()) return null;
    options.progress(`Installing the macOS VM tool ${version}…`);
    this.node = await this.replace(prefix, async () => {
      const installer = await installVerifiedPackages({
        prefix,
        registry,
        packages: [{ name: MACOS_VM_PACKAGE, version }],
        expected: {},
        revision: null,
        node,
        env: (runtime) => clientEnvironment([runtime.binDirectory]),
        log: (line) => options.log.write(line.endsWith("\n") ? line : `${line}\n`),
      });
      if (installedVersionIn(prefix, MACOS_VM_PACKAGE) !== version) throw new Error(`The macOS VM tool ${version} didn't install.`);
      return installer;
    });
    this.checkedAt.set(origin, thisMoment());
    return options.stopped() ? null : this.at(origin, this.node, version);
  }

  /** Replaces a server's otti-macos-vm once none of its commands runs; new ones wait until it is done. */
  private async replace<T>(prefix: string, install: () => Promise<T>): Promise<T> {
    while (this.replacing.has(prefix)) await this.replacing.get(prefix);
    let done: () => void = () => undefined;
    this.replacing.set(prefix, new Promise<void>((resolve) => (done = () => resolve())));
    try {
      await Promise.allSettled([...this.users].filter((user) => user.prefix === prefix).map((user) => user.ended));
      return await install();
    } finally {
      this.replacing.delete(prefix);
      done();
    }
  }

  /** The release of otti-macos-vm the registry offers (its `latest`), which must be able to do what it is for. */
  private async newestRelease(registry: string, host: string, { minimum, does }: Pick<GetOptions, "minimum" | "does">): Promise<string> {
    const url = new URL(MACOS_VM_PACKAGE.replace("/", "%2f"), registry.endsWith("/") ? registry : `${registry}/`).href;
    const response = await fetch(url, { headers: { accept: "application/json", ...clientHeaders() }, redirect: "error", signal: AbortSignal.timeout(30_000) });
    const missing = `${host}'s registry has no macOS VM tool that ${does} yet`;
    if (response.status === 404) throw new Error(`${missing}.`);
    if (!response.ok) throw new Error(`${registry} didn't answer for the macOS VM tool (${response.status}).`);
    const body = await response.text();
    if (body.length > 20 * 1024 * 1024) throw new Error(`${registry} answered for the macOS VM tool with too much.`);
    let latest: unknown;
    try {
      latest = (JSON.parse(body) as { "dist-tags"?: { latest?: unknown } })["dist-tags"]?.latest;
    } catch {
      throw new Error(`${registry} didn't answer for the macOS VM tool with its metadata.`);
    }
    if (typeof latest !== "string" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(latest)) throw new Error(`${missing}.`);
    if (compareVersions(latest, minimum) < 0) throw new Error(`${missing}: its newest is ${latest}, and that takes ${minimum} or newer.`);
    return latest;
  }

  /** Whether the person allows the server to install and run otti-macos-vm here from its registry: asked in a native
   * dialog the first time, and again when the registry changes, as for the clients. Settings can withdraw it. Null: they
   * declined before, and weren't asked again (`GetOptions.clicked`). */
  private async consent(origin: string, registry: string, options: GetOptions): Promise<boolean | null> {
    if (consentCovers(origin, registry, [MACOS_VM_PACKAGE])) return true;
    if (!options.clicked && this.declined.has(origin)) return null;
    const allowed = await options.confirm(
      "Install the macOS VM tool on this computer?",
      `${options.purpose}, the app installs its macOS VM tool from ${hostOf(origin)}'s registry and runs it here. ${options.explains}\n\nServer: ${origin}\nPackages: ${MACOS_VM_PACKAGE}\nFrom: ${registry}\n\nYou can withdraw this in Settings.`,
    );
    if (allowed) {
      this.declined.delete(origin);
      rememberConsent(origin, registry, [MACOS_VM_PACKAGE]);
    } else if (!options.stopped()) this.declined.add(origin);
    return allowed;
  }

  /** Runs otti-macos-vm with `args` in a process group of its own (a stop reaches what it starts), passing on each JSON
   * event and each other line it prints; resolves with its exit code once its output has ended. */
  async run(cli: Cli, args: string[], handlers: RunHandlers): Promise<number | null> {
    while (this.replacing.has(cli.prefix)) await this.replacing.get(cli.prefix);
    const name = path.basename(cli.marker);
    const write = (line: string) => handlers.log?.write(`${new Date().toISOString()} [otti-desktop] ${line}\n`);
    write(`Running ${name} ${args.join(" ")}`);
    const ended = new Promise<number | null>((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = spawn(cli.command, [...cli.args, ...args], { env: cli.env, cwd: os.homedir(), stdio: ["ignore", "pipe", "pipe"], detached: true });
      } catch (error) {
        this.node = null;
        reject(error);
        return;
      }
      handlers.onSpawn?.(child);
      const timer = handlers.timeoutMs ? setTimeout(() => signalGroup(child, "SIGTERM"), handlers.timeoutMs) : null;
      const lines = (stream: NodeJS.ReadableStream, onLine: (line: string) => void) => {
        let pending = "";
        stream.setEncoding("utf8");
        stream.on("data", (chunk: string) => {
          handlers.log?.write(chunk);
          pending += chunk;
          const parts = pending.split(/\r?\n/);
          pending = parts.pop() ?? "";
          for (const part of parts) if (part.trim()) onLine(part);
        });
        stream.on("end", () => {
          if (pending.trim()) onLine(pending);
        });
      };
      lines(child.stdout!, (line) => {
        const event = parseEvent(line);
        if (event) handlers.onEvent(event);
        else handlers.onLine?.(line);
      });
      // Its error event may come on either stream.
      lines(child.stderr!, (line) => {
        const event = parseEvent(line);
        if (event) handlers.onEvent(event);
        else handlers.onStderr?.(line);
      });
      child.once("error", (error) => {
        if (timer) clearTimeout(timer);
        // The Node.js it ran with may be gone: look again the next time.
        this.node = null;
        reject(error);
      });
      child.once("close", (code, signal) => {
        if (timer) clearTimeout(timer);
        write(`${name} ${args[0]} exited (${signal ?? `code ${code}`})`);
        resolve(code);
      });
    });
    const user = { prefix: cli.prefix, long: handlers.long === true, ended };
    this.users.add(user);
    try {
      return await ended;
    } finally {
      this.users.delete(user);
    }
  }

  /** This Mac's VMs, as otti-macos-vm lists them (also the ones it hasn't moved from an earlier version's folder
   * yet). */
  async list(cli: Cli, handlers: Pick<RunHandlers, "onSpawn" | "timeoutMs" | "log">): Promise<StoredVm[]> {
    const events: CliEvent[] = [];
    const stderr: string[] = [];
    const code = await this.run(cli, ["list", "--json", ...this.stateRootArgs()], { ...handlers, onEvent: (event) => events.push(event), onStderr: (line) => stderr.push(line) });
    const failure = events.find((event) => event.event === "error");
    const result = events.find((event) => event.event === "result");
    if (code !== 0 || !result) {
      const message = typeof failure?.message === "string" ? failure.message : lastWords(stderr);
      throw new Error(`The macOS VM tool couldn't list this Mac's VMs${message ? `: ${message}` : ` (${code ?? "stopped"})`}`);
    }
    const listed = await Promise.all((Array.isArray(result.vms) ? result.vms : []).map((vm) => vmFromListing(vm)));
    return listed.filter((vm): vm is StoredVm => vm !== null);
  }
}

export function parseEvent(line: string): CliEvent | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const value = JSON.parse(trimmed) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) && typeof (value as CliEvent).event === "string" ? (value as CliEvent) : null;
  } catch {
    return null;
  }
}
