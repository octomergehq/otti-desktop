import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { app, clipboard, shell } from "electron";
import {
  MACOS_VM_STEP_TITLES,
  MACOS_VM_STEPS,
  type MacosVmPlan,
  type MacosVmRun,
  type MacosVmSetupView,
  type MacosVmSignIn,
  type MacosVmStep,
  type MacosVmStepId,
} from "../shared/macos-vm";
import { compareVersions } from "../shared/releases";
import { DEFAULT_SERVER } from "../shared/servers";
import { isDevelopment } from "./build-info";
import { clientHeaders, describeError, errorOf, requestJson } from "./http";
import { binIn, clientEnvironment, installedVersionIn, installVerifiedPackages } from "./install";
import { log, RotatingLog } from "./log";
import { ensureNodeRuntime, type NodeRuntime } from "./runtime";
import type { ClientRelease } from "./server-info";
import { consentCovers, rememberConsent } from "./settings";
import { computerLabel } from "./this-computer";

/**
 * Sets up a macOS VM on this Mac with `otti-macos-vm setup`, for the server the app's window shows: the setup window
 * (macos-vm-window.ts) shows what it does. The CLI does the work and reports it as JSON events, one per line; the app
 * installs it from the server's npm registry as it installs this computer's clients, runs it, and approves the VM
 * worker's sign-in with its own sign-in there.
 *
 * One setup runs at a time. It goes on while the window is closed; quitting the app, signing out of its server,
 * removing that server from the app and withdrawing its permission to install software here stop it. Setup goes on
 * where it stopped when it starts again.
 */

/** The front door the app installs: `otti-macos-vm`. */
export const MACOS_VM_PACKAGE = "@octomerge/otti-macos-vm";
/** The first release whose `setup` sets a VM up by itself. */
const FIRST_SETUP_RELEASE = "0.0.201";
/** The VM setup makes: `otti-macos`, or the first free `otti-macos-<n>` when that name is taken. */
const VM_NAME = "otti-macos";
/** The administrator account setup creates in the VM. */
const ACCOUNT = "otti";
/** The name the VM's sign-in asks under (setup's `--device-name`): the app approves only a sign-in that asks so. */
const deviceName = (vm: string) => `macOS VM (${vm})`;
/** A CLI release as a server's registry publishes it, which setup's `--cli-version` takes. */
const CLI_RELEASE = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)-(?:rev\.g[0-9a-f]{40}|prod\.[1-9][0-9]*\.g[0-9a-f]{40})$/;
/** How long a stop waits after SIGINT before SIGTERM, and after SIGTERM before SIGKILL. */
const STOP_GRACE_MS = 10_000;
/** The lines of output the window shows. */
const OUTPUT_LINES = 200;

/** Whether this computer can run macOS VMs: a Mac with Apple silicon. */
export function macosVmSupported(): boolean {
  return process.platform === "darwin" && process.arch === "arm64";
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

/** Where the VMs are: otti-macos-vm's own storage folder, or `--state-root`'s. */
function storageFolder(stateRoot: string | null): string {
  return stateRoot ?? path.join(os.homedir(), "Library", "Application Support", "Octomerge", "macos-vms");
}

const hostOf = (origin: string) => {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
};

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/** What `setup` keeps in a VM's folder (`setup.json`): the server it set the VM up for and whether it finished; null
 * for a VM setup didn't make. */
function setupStateIn(bundle: string): { server: string; finished: boolean } | null {
  let value: { environment?: { baseUrl?: unknown } | null; done?: unknown } | null;
  try {
    value = JSON.parse(fs.readFileSync(path.join(bundle, "setup.json"), "utf8")) as typeof value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    // Setup's own file that can't be read: setup's VM all the same, for a server the app can't tell.
    return { server: "", finished: false };
  }
  const server = typeof value?.environment?.baseUrl === "string" ? value.environment.baseUrl : DEFAULT_SERVER;
  return { server, finished: Array.isArray(value?.done) && value.done.includes("worker") };
}

/** The worker label a VM's manifest names. */
function workerLabelIn(bundle: string): string | null {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(bundle, "manifest.json"), "utf8")) as { workerLabel?: unknown };
    return typeof manifest.workerLabel === "string" && manifest.workerLabel ? manifest.workerLabel : null;
  } catch {
    return null;
  }
}

type VmChoice = {
  name: string;
  /** Setup made this VM for the same server: setup goes on with it. */
  resume: boolean;
  finished: boolean;
  /** A resumed VM's worker label (its manifest's). */
  label: string | null;
  /** The VMs whose names were passed over, and why. */
  passed: Array<{ name: string; server: string | null }>;
};

/**
 * The VM setup works on for `origin`: the first of `otti-macos`, `otti-macos-2`, … that setup made for that server
 * (setup goes on with it), or that doesn't exist. A VM that setup didn't make, or made for another server, is never
 * taken over. `bundleOf` answers where a VM of that name is, or null for none.
 */
function chooseVm(origin: string, bundleOf: (name: string) => string | null): VmChoice {
  const passed: VmChoice["passed"] = [];
  for (let index = 1; index <= 99; index += 1) {
    const name = index === 1 ? VM_NAME : `${VM_NAME}-${index}`;
    const bundle = bundleOf(name);
    if (bundle === null) return { name, resume: false, finished: false, label: null, passed };
    const state = setupStateIn(bundle);
    if (state && sameOrigin(state.server, origin)) return { name, resume: true, finished: state.finished, label: workerLabelIn(bundle), passed };
    passed.push({ name, server: state ? state.server : null });
  }
  throw new Error(`VMs named ${VM_NAME} to ${VM_NAME}-99 exist already.`);
}

/** What the window says about the VM it chose, before Start. */
function choiceNote(choice: VmChoice, origin: string): string | null {
  const passed = choice.passed;
  const other = (entry: VmChoice["passed"][number]) => (entry.server && hostOf(entry.server) ? ` (set up for ${hostOf(entry.server)})` : "");
  if (passed.length === 1) return `A VM named ${passed[0]!.name} already exists${other(passed[0]!)}: setup makes ${choice.name}${choice.resume ? "" : ` for ${hostOf(origin)}`}.`;
  if (passed.length > 1) return `VMs named ${passed.map((entry) => entry.name).join(", ")} already exist: setup ${choice.resume ? "goes on with" : "makes"} ${choice.name}.`;
  if (choice.finished) return `${choice.name} is set up for ${hostOf(origin)} already. Check goes through setup again: it skips what is done, and starts the VM if it isn't running.`;
  if (choice.resume) return `Setup of ${choice.name} began before: Continue goes on where it stopped.`;
  return null;
}

/** How the app runs otti-macos-vm: its command, and the arguments before the CLI's own. */
type Cli = { command: string; args: string[]; env: NodeJS.ProcessEnv; marker: string };

/** One event `otti-macos-vm setup --json` prints. */
type SetupEvent = { event?: unknown; [key: string]: unknown };

interface Run {
  origin: string;
  webOrigin: string | null;
  vm: string;
  label: string;
  /** The VM was chosen anew (a first start), so `list` may still change it. */
  firstStart: boolean;
  /** Setup refused the VM as one it didn't make (it appeared after the app chose it): Try Again chooses anew. */
  rechoose: boolean;
  state: MacosVmRun["state"];
  steps: MacosVmStep[];
  warnings: string[];
  output: string[];
  signIn: MacosVmSignIn | null;
  result: MacosVmRun["result"];
  error: MacosVmRun["error"];
  cliVersion: string | null;
  startedAt: string;
  finishedAt: string | null;
  /** The CLI's process while one runs (`list`, then `setup`). */
  child: ChildProcess | null;
  /** Why the setup is being stopped, once something stops it. */
  stopRequested: string | null;
  /** The step the app's own part is in (getting otti-macos-vm), which a failure names. */
  current: MacosVmStepId | null;
  /** Resolves once the run has ended. */
  ended: Promise<void>;
  end: () => void;
}

export interface MacosVmSetupDeps {
  /** The server the app's window shows: a first start sets the VM up for it. */
  shownServer(): string | null;
  signedIn(origin: string): boolean;
  /** Whether the app's sign-in there has Full access, which approving the VM's sign-in takes. */
  canApprove(origin: string): boolean;
  token(origin: string): string | null;
  /** The server's client release (where its npm registry is), read anew. */
  release(origin: string): Promise<ClientRelease | null>;
  /** The server's web app origin, where its approval page may be. */
  webOrigin(origin: string): string | null;
  /** Asks the person in a native dialog; resolves with their answer. */
  confirm(message: string, detail: string): Promise<boolean>;
  /** Says that setup ended, when the setup window isn't in front. */
  notify(title: string, body: string): void;
}

/** The app's macOS VM setup (see above). */
export class MacosVmSetup extends EventEmitter<{ view: [MacosVmSetupView] }> {
  /** The label the worker of a VM the app sets up gets: this computer's name followed by `-vm`. */
  readonly workerLabel = computerLabel("vm", "macos-vm");
  private run: Run | null = null;
  private readonly overrides = developmentOverrides();
  private readonly setupLog = new RotatingLog("macos-vm-setup");
  private emitTimer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: MacosVmSetupDeps) {
    super();
    void this.stopEarlierRun();
  }

  /** Whether a setup runs now. */
  running(): boolean {
    return this.run?.state === "running";
  }

  /** The VM of the setup that runs now. */
  runningVm(): string | null {
    return this.running() ? this.run!.vm : null;
  }

  /** What the tray's item says: the step a running setup is in, or that it stopped. */
  trayLabel(): string {
    const run = this.run;
    if (run?.state === "running") {
      const step = run.steps.filter((item) => item.state === "running").pop();
      const percent = step?.fraction !== null && step?.fraction !== undefined ? ` ${Math.floor(step.fraction * 100)}%` : "";
      return step ? `Setting Up macOS VM: ${step.title}${percent}` : "Setting Up macOS VM…";
    }
    if (run?.state === "failed" || run?.state === "stopped") return "macOS VM Setup Stopped…";
    return "Set Up a macOS VM…";
  }

  view(): MacosVmSetupView {
    const run = this.run;
    return {
      supported: macosVmSupported(),
      run: run ? this.runView(run) : null,
      // Once a setup started, the window shows it (Try Again goes on with it).
      plan: run ? null : this.plan(),
    };
  }

  private runView(run: Run): MacosVmRun {
    return {
      server: run.origin,
      host: hostOf(run.origin),
      vm: run.vm,
      workerLabel: run.result?.workerLabel ?? run.label,
      account: run.result?.account ?? ACCOUNT,
      state: run.state,
      steps: run.steps.map((step) => ({ ...step })),
      warnings: [...run.warnings],
      output: run.output.slice(-OUTPUT_LINES),
      signIn: run.signIn ? { ...run.signIn } : null,
      result: run.result,
      error: run.error,
      cliVersion: run.cliVersion,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
    };
  }

  /** What Start would do now, for the server the window shows. */
  private plan(): MacosVmPlan | null {
    const origin = this.deps.shownServer();
    if (!origin) return null;
    const choice = this.chooseOnDisk(origin);
    return {
      server: origin,
      host: hostOf(origin),
      blocked: this.blockedReason(origin),
      vm: choice.name,
      resume: choice.resume,
      finished: choice.finished,
      note: choiceNote(choice, origin),
      workerLabel: choice.label ?? this.workerLabel,
      account: ACCOUNT,
      approval: this.deps.canApprove(origin) ? "automatic" : "manual",
    };
  }

  /** The VM for `origin`, from the VMs' folder; Start asks otti-macos-vm again before it sets anything up. */
  private chooseOnDisk(origin: string): VmChoice {
    const folder = storageFolder(this.overrides.stateRoot);
    try {
      return chooseVm(origin, (name) => {
        const bundle = path.join(folder, `${name}.ottivm`);
        return fs.existsSync(bundle) ? bundle : null;
      });
    } catch {
      return { name: VM_NAME, resume: false, finished: false, label: null, passed: [] };
    }
  }

  /** Why setup can't start for `origin` now, or null. */
  private blockedReason(origin: string): string | null {
    const host = hostOf(origin);
    if (!macosVmSupported()) return "Setting up a macOS VM takes a Mac with Apple silicon.";
    if (new URL(origin).protocol !== "https:") return `The VM's worker connects only to a server at an https:// address, and ${origin} isn't one.`;
    if (!this.deps.signedIn(origin)) return `Sign in to ${host} in Otti Desktop first: the VM's worker signs in there.`;
    return null;
  }

  /** The window changed something, or the account did: the window gets the view again (at most every 100 ms). */
  changed(): void {
    if (this.emitTimer) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      this.emit("view", this.view());
    }, 100);
  }

  /**
   * Starts the setup for the server the window shows, or, after a setup failed or stopped, starts that one again for
   * its server and VM: setup goes on where it stopped. A setup that runs answers as it is. Throws why it can't start.
   */
  start(): MacosVmSetupView {
    if (this.running()) return this.view();
    const again = this.run && this.run.state !== "done" ? this.run : null;
    const origin = again?.origin ?? this.deps.shownServer();
    if (!origin) throw new Error("Choose a server first.");
    const blocked = this.blockedReason(origin);
    if (blocked) throw new Error(blocked);
    // A first start chooses the VM, and so does Try Again after setup refused the one chosen.
    const choice = !again || again.rechoose ? this.chooseOnDisk(origin) : null;
    let end: () => void = () => undefined;
    const ended = new Promise<void>((resolve) => {
      end = () => resolve();
    });
    const run: Run = {
      origin,
      webOrigin: this.deps.webOrigin(origin),
      vm: choice?.name ?? again?.vm ?? VM_NAME,
      label: choice ? (choice.label ?? this.workerLabel) : (again?.label ?? this.workerLabel),
      firstStart: !!choice,
      rechoose: false,
      state: "running",
      steps: MACOS_VM_STEPS.map((id) => ({ id, title: MACOS_VM_STEP_TITLES[id], state: "pending", message: null, fraction: null })),
      warnings: [],
      output: again ? again.output.slice(-OUTPUT_LINES) : [],
      signIn: null,
      result: null,
      error: null,
      cliVersion: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      child: null,
      stopRequested: null,
      current: null,
      ended,
      end,
    };
    this.run = run;
    log.info(`Setting up the macOS VM ${run.vm} for ${origin}${again ? " again" : ""}.`);
    this.setupLog.write(`\n${run.startedAt} [otti-desktop] Setting up the macOS VM ${run.vm} for ${origin}${again ? " again" : ""}\n`);
    this.changed();
    void this.execute(run);
    return this.view();
  }

  /** Stops the setup that runs (`reason` says why, in the window), and resolves once it has stopped. */
  async stop(reason: string): Promise<void> {
    const run = this.run;
    if (!run || run.state !== "running") return;
    if (!run.stopRequested) {
      run.stopRequested = reason;
      log.info(`Stopping the setup of the macOS VM ${run.vm}: ${reason}`);
      this.signal(run, "SIGINT");
      const timers = [setTimeout(() => this.signal(run, "SIGTERM"), STOP_GRACE_MS), setTimeout(() => this.signal(run, "SIGKILL"), STOP_GRACE_MS * 2)];
      void run.ended.then(() => timers.forEach((timer) => clearTimeout(timer)));
    }
    await run.ended;
  }

  /** Stops a setup that runs for `origin` (its server was signed out of, removed, or its permission withdrawn). */
  async stopFor(origin: string, reason: string): Promise<void> {
    if (this.run?.state === "running" && this.run.origin === origin) await this.stop(reason);
  }

  /** Signals the CLI and what it started (its process group); the VM's own window runs apart and keeps running. */
  private signal(run: Run, signal: NodeJS.Signals): void {
    const pid = run.child?.pid;
    if (!pid) return;
    try {
      process.kill(-pid, signal);
    } catch {
      try {
        run.child?.kill(signal);
      } catch {
        // Gone already.
      }
    }
  }

  async openApproval(): Promise<void> {
    const run = this.run;
    const signIn = run?.signIn;
    if (!run || !signIn) throw new Error("No sign-in waits for approval.");
    const url = this.approvalPage(run, signIn.verificationUriComplete);
    if (!url) throw new Error(`The approval page isn't on ${hostOf(run.origin)}, so the app doesn't open it. Approve the code there instead.`);
    await shell.openExternal(url);
  }

  copyCode(): void {
    const code = this.run?.signIn?.userCode;
    if (code) clipboard.writeText(code);
  }

  /** The approval page, when it is a page of the run's server (its own origin, or its web app's). */
  private approvalPage(run: Run, value: string): string | null {
    try {
      const url = new URL(value);
      const local = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
      if ((url.protocol !== "https:" && !local) || url.username || url.password) return null;
      return [run.origin, run.webOrigin].some((origin) => origin && sameOrigin(origin, url.origin)) ? url.toString() : null;
    } catch {
      return null;
    }
  }

  private async execute(run: Run): Promise<void> {
    try {
      const prepared = await this.prepare(run);
      if (!prepared || run.stopRequested) return this.finish(run);
      await this.runSetup(run, prepared.cli, prepared.environment);
    } catch (error) {
      // A stop ends what ran as it went: the stop is the reason, not what it broke.
      if (!run.stopRequested) this.fail(run, run.current, describeError(error));
    }
    this.finish(run);
  }

  private step(run: Run, id: MacosVmStepId, change: Partial<Omit<MacosVmStep, "id">>): void {
    const step = run.steps.find((item) => item.id === id);
    if (!step) return;
    Object.assign(step, change);
    if (change.state && change.state !== "running") step.fraction = null;
    this.changed();
  }

  private fail(run: Run, step: MacosVmStepId | null, message: string): void {
    if (run.error) return;
    run.error = { step, message };
    if (step) this.step(run, step, { state: "failed", message });
  }

  /**
   * The app's own part, before setup runs: otti-macos-vm, at the release the server's registry offers (installed once
   * the person allows the server to, as for the clients), or a development build's own; the server setup names; then
   * the VM setup works on, as otti-macos-vm lists this Mac's VMs.
   */
  private async prepare(run: Run): Promise<{ cli: Cli; environment: string[] } | null> {
    run.current = "cli";
    this.step(run, "cli", { state: "running", message: "Getting otti-macos-vm…" });
    const host = hostOf(run.origin);
    const release = await this.deps.release(run.origin);
    if (!release && !sameOrigin(run.origin, DEFAULT_SERVER) && !this.overrides.cli) throw new Error(`${host} didn't say where its npm registry is. Try again in a moment.`);
    let cli: Cli;
    const node = await ensureNodeRuntime((message) => this.step(run, "cli", { message }));
    if (run.stopRequested) return null;
    if (this.overrides.cli) {
      const script = /\.[cm]?js$/.test(this.overrides.cli);
      cli = { command: script ? node.node : this.overrides.cli, args: script ? [this.overrides.cli] : [], env: this.cliEnvironment(run, node), marker: this.overrides.cli };
      run.cliVersion = "development";
      this.step(run, "cli", { message: `Using ${this.overrides.cli} (development)` });
    } else {
      if (!release) throw new Error(`${host} didn't say where its npm registry is. Try again in a moment.`);
      const version = await this.newestRelease(release.registry, host);
      if (run.stopRequested) return null;
      if (!(await this.consent(run, release.registry))) throw new Error("Not allowed on this computer. Try Again asks again.");
      const prefix = this.prefix(run.origin);
      let installer = node;
      if (installedVersionIn(prefix, MACOS_VM_PACKAGE) !== version) {
        this.step(run, "cli", { message: `Installing otti-macos-vm ${version}…` });
        installer = await installVerifiedPackages({
          prefix,
          registry: release.registry,
          packages: [{ name: MACOS_VM_PACKAGE, version }],
          expected: {},
          revision: null,
          node,
          env: (runtime) => clientEnvironment([runtime.binDirectory]),
          log: (text) => this.setupLog.write(text.endsWith("\n") ? text : `${text}\n`),
        });
        if (installedVersionIn(prefix, MACOS_VM_PACKAGE) !== version) throw new Error(`otti-macos-vm ${version} didn't install.`);
      }
      const bin = binIn(prefix, MACOS_VM_PACKAGE);
      cli = { command: installer.node, args: [bin], env: this.cliEnvironment(run, installer), marker: bin };
      run.cliVersion = version;
    }
    if (run.stopRequested) return null;
    const environment = this.environmentArgs(run, release);
    if (run.firstStart) {
      this.step(run, "cli", { message: "Looking at this Mac's VMs…" });
      const listed = await this.listVms(run, cli);
      if (run.stopRequested) return null;
      const choice = chooseVm(run.origin, (name) => listed.get(name) ?? null);
      if (choice.name !== run.vm) {
        log.info(`The macOS VM ${run.vm} isn't setup's for ${run.origin}: setting up ${choice.name} instead.`);
        run.warnings.push(choiceNote(choice, run.origin) ?? `Setup makes ${choice.name}.`);
        run.vm = choice.name;
      }
      run.label = choice.label ?? run.label;
      run.firstStart = false;
    }
    this.step(run, "cli", { state: "done", message: run.cliVersion === "development" ? "A development otti-macos-vm" : `otti-macos-vm ${run.cliVersion}` });
    run.current = null;
    return { cli, environment };
  }

  /** Where the server's otti-macos-vm is installed: beside its clients, in the app's own folder. */
  private prefix(origin: string): string {
    return path.join(app.getPath("userData"), "clients", new URL(origin).host.replace(/[^A-Za-z0-9.-]+/g, "_"), "macos-vm");
  }

  /** The CLI's environment: the clients' own, with Node.js first on PATH, and the server whose error reporting it
   * uses. */
  private cliEnvironment(run: Run, node: NodeRuntime): NodeJS.ProcessEnv {
    return { ...clientEnvironment([node.binDirectory]), OTTI_BASE_URL: run.origin };
  }

  /** The release of otti-macos-vm the registry offers (its `latest`), which must set up VMs by itself. */
  private async newestRelease(registry: string, host: string): Promise<string> {
    const url = new URL(MACOS_VM_PACKAGE.replace("/", "%2f"), registry.endsWith("/") ? registry : `${registry}/`).href;
    const response = await fetch(url, { headers: { accept: "application/json", ...clientHeaders() }, redirect: "error", signal: AbortSignal.timeout(30_000) });
    const missing = `${host}'s registry has no otti-macos-vm that sets up VMs yet`;
    if (response.status === 404) throw new Error(`${missing}.`);
    if (!response.ok) throw new Error(`${registry} didn't answer for otti-macos-vm (${response.status}).`);
    const text = await response.text();
    if (text.length > 20 * 1024 * 1024) throw new Error(`${registry} answered for otti-macos-vm with too much.`);
    let latest: unknown;
    try {
      latest = (JSON.parse(text) as { "dist-tags"?: { latest?: unknown } })["dist-tags"]?.latest;
    } catch {
      throw new Error(`${registry} didn't answer for otti-macos-vm with its metadata.`);
    }
    if (typeof latest !== "string" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(latest)) throw new Error(`${missing}.`);
    if (compareVersions(latest, FIRST_SETUP_RELEASE) < 0) throw new Error(`${missing}: its newest is ${latest}, and setting up a VM takes ${FIRST_SETUP_RELEASE} or newer.`);
    return latest;
  }

  /** Whether the person allows the server to install and run otti-macos-vm here from its registry: asked in a native
   * dialog the first time, and again when the registry changes, as for the clients. Settings can withdraw it. */
  private async consent(run: Run, registry: string): Promise<boolean> {
    if (consentCovers(run.origin, registry, [MACOS_VM_PACKAGE])) return true;
    const host = hostOf(run.origin);
    const allowed = await this.deps.confirm(
      "Install otti-macos-vm on this computer?",
      `To set up the macOS VM, Otti Desktop installs otti-macos-vm from ${host}'s registry and runs it here. It downloads macOS from Apple, and creates and runs the VM on this Mac.\n\nServer: ${run.origin}\nPackages: ${MACOS_VM_PACKAGE}\nFrom: ${registry}\n\nYou can withdraw this in Settings.`,
    );
    if (allowed) rememberConsent(run.origin, registry, [MACOS_VM_PACKAGE]);
    return allowed;
  }

  /** The arguments that name the CLI's VM folder, in a development build that has one. */
  private stateRootArgs(): string[] {
    return this.overrides.stateRoot ? ["--state-root", this.overrides.stateRoot] : [];
  }

  /** This Mac's VMs, as otti-macos-vm lists them (also the ones it hasn't moved from an earlier version's folder
   * yet): each one's folder, by name. */
  private async listVms(run: Run, cli: Cli): Promise<Map<string, string>> {
    const events: SetupEvent[] = [];
    let stderr = "";
    const code = await this.runCli(run, cli, ["list", "--json", ...this.stateRootArgs()], {
      onEvent: (event) => events.push(event),
      onStderr: (line) => (stderr += `${line}\n`),
      timeoutMs: 10 * 60_000,
    });
    const failure = events.find((event) => event.event === "error");
    const result = events.find((event) => event.event === "result");
    if (code !== 0 || !result) {
      const message = typeof failure?.message === "string" ? failure.message : stderr.trim().split("\n").slice(-3).join(" ");
      throw new Error(`otti-macos-vm couldn't list this Mac's VMs${message ? `: ${message}` : ` (${code ?? "stopped"})`}`);
    }
    const listed = new Map<string, string>();
    for (const vm of Array.isArray(result.vms) ? (result.vms as Array<{ name?: unknown; path?: unknown }>) : [])
      if (typeof vm?.name === "string" && typeof vm.path === "string") listed.set(vm.name, vm.path);
    return listed;
  }

  /** Runs otti-macos-vm with `args` in a process group of its own (a stop reaches what it starts), passing on each JSON
   * event and each other line it prints; resolves with its exit code once its output has ended. */
  private runCli(
    run: Run,
    cli: Cli,
    args: string[],
    handlers: { onEvent: (event: SetupEvent) => void; onStderr?: (line: string) => void; onLine?: (line: string) => void; timeoutMs?: number },
  ): Promise<number | null> {
    return new Promise((resolve, reject) => {
      const argv = [...cli.args, ...args];
      this.setupLog.write(`${new Date().toISOString()} [otti-desktop] Running ${path.basename(cli.marker)} ${args.join(" ")}\n`);
      let child: ChildProcess;
      try {
        child = spawn(cli.command, argv, { env: cli.env, cwd: os.homedir(), stdio: ["ignore", "pipe", "pipe"], detached: true });
      } catch (error) {
        reject(error);
        return;
      }
      run.child = child;
      if (child.pid) this.record({ pid: child.pid, marker: cli.marker });
      const timer = handlers.timeoutMs ? setTimeout(() => this.signal(run, "SIGTERM"), handlers.timeoutMs) : null;
      const lines = (stream: NodeJS.ReadableStream, onLine: (line: string) => void) => {
        let pending = "";
        stream.setEncoding("utf8");
        stream.on("data", (chunk: string) => {
          this.setupLog.write(chunk);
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
      lines(child.stderr!, (line) => handlers.onStderr?.(line));
      child.once("error", (error) => {
        if (timer) clearTimeout(timer);
        if (run.child === child) run.child = null;
        this.record(null);
        reject(error);
      });
      child.once("close", (code, signal) => {
        if (timer) clearTimeout(timer);
        if (run.child === child) run.child = null;
        this.record(null);
        this.setupLog.write(`${new Date().toISOString()} [otti-desktop] ${path.basename(cli.marker)} ${args[0]} exited (${signal ?? `code ${code}`})\n`);
        resolve(code);
      });
    });
  }

  /** Runs `otti-macos-vm setup --json` and follows its events until it ends. */
  private async runSetup(run: Run, cli: Cli, environment: string[]): Promise<void> {
    const args = ["setup", run.vm, "--json", "--worker-label", run.label, ...environment, ...this.stateRootArgs(), ...this.overrides.setupArgs];
    const stderr: string[] = [];
    const code = await this.runCli(run, cli, args, {
      onEvent: (event) => this.onEvent(run, event),
      onLine: (line) => this.output(run, line),
      onStderr: (line) => {
        stderr.push(line);
        if (stderr.length > 20) stderr.shift();
        this.output(run, line);
      },
    });
    if (run.result || run.error || run.stopRequested) return;
    // It ended without saying how (an error before setup began, such as an argument it refused, goes to stderr).
    const words = stderr.join("\n").trim().split("\n").slice(-3).join(" ").replace(/^otti-macos-vm:\s*/, "");
    this.fail(run, run.steps.filter((step) => step.state === "running").pop()?.id ?? null, words || `otti-macos-vm stopped (${code ?? "signal"}) without saying why.`);
  }

  /** The server setup names for a VM whose worker serves a server other than the CLI's default (the CLI's own
   * defaults are octomerge.dev and its registry), and the CLI release the server targets. */
  private environmentArgs(run: Run, release: ClientRelease | null): string[] {
    if (sameOrigin(run.origin, DEFAULT_SERVER)) return [];
    const host = hostOf(run.origin);
    if (!release) throw new Error(`${host} didn't say where its npm registry is. Try again in a moment.`);
    const registry = new URL(release.registry);
    if (registry.pathname !== "/") throw new Error(`The VM installs its CLIs only from a registry at an https:// address of its own, and ${host}'s is ${release.registry}.`);
    return ["--base-url", run.origin, "--registry", registry.origin, ...(CLI_RELEASE.test(release.targetVersion) ? ["--cli-version", release.targetVersion] : [])];
  }

  private output(run: Run, line: string): void {
    run.output.push(line.length > 500 ? `${line.slice(0, 500)}…` : line);
    if (run.output.length > OUTPUT_LINES * 2) run.output.splice(0, run.output.length - OUTPUT_LINES);
    this.changed();
  }

  /** One of setup's events (README of otti-macos-vm: Setup events). */
  private onEvent(run: Run, event: SetupEvent): void {
    const text = (value: unknown, max = 1000) => (typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null);
    switch (event.event) {
      case "step": {
        const id = event.step;
        const state = event.state;
        if (typeof id !== "string" || !MACOS_VM_STEPS.includes(id as MacosVmStepId) || id === "cli") return;
        if (state !== "running" && state !== "done" && state !== "skipped" && state !== "failed") return;
        const step = run.steps.find((item) => item.id === id)!;
        const fraction = state === "running" && typeof event.fraction === "number" && Number.isFinite(event.fraction) ? Math.max(0, Math.min(1, event.fraction)) : null;
        const message = text(event.message);
        this.step(run, step.id, {
          state,
          title: text(event.title, 200) ?? step.title,
          // A running step's progress keeps its words; one that ended says what it did, if anything.
          message: message ?? (state === "running" ? step.message : null),
          fraction,
        });
        return;
      }
      case "sign-in": {
        const userCode = text(event.userCode, 50);
        const page = text(event.verificationUriComplete, 2000) ?? text(event.verificationUri, 2000);
        if (userCode && page) void this.approve(run, { userCode, verificationUriComplete: page, expiresAt: text(event.expiresAt, 100) });
        return;
      }
      case "output": {
        const line = typeof event.line === "string" ? event.line : null;
        if (line !== null) this.output(run, line);
        return;
      }
      case "warning": {
        const message = text(event.message);
        if (message && !run.warnings.includes(message)) {
          run.warnings.push(message);
          this.changed();
        }
        return;
      }
      case "result":
        run.result = {
          account: text(event.account, 100) ?? ACCOUNT,
          workerLabel: text(event.workerLabel, 100) ?? run.label,
          address: text(event.address, 100),
        };
        this.changed();
        return;
      case "error": {
        const id = typeof event.step === "string" && MACOS_VM_STEPS.includes(event.step as MacosVmStepId) ? (event.step as MacosVmStepId) : null;
        run.error = { step: id, message: text(event.message, 4000) ?? "Setup failed." };
        // A VM of that name that setup didn't make appeared after the app chose it: Try Again chooses another.
        if (event.code === "vm_not_made_by_setup") run.rechoose = true;
        this.changed();
        return;
      }
    }
  }

  /**
   * Approves the VM's sign-in with the app's own sign-in on the run's server: only after the server confirms that the
   * code belongs to the sign-in setup started (named for the VM, asking for Full access). If that isn't so, or the
   * server refuses (the app's sign-in can't approve Full access, say), the window shows the code and the approval page
   * for the person to approve.
   */
  private async approve(run: Run, request: { userCode: string; verificationUriComplete: string; expiresAt: string | null }): Promise<void> {
    const signIn: MacosVmSignIn = { ...request, approval: "approving", reason: null };
    run.signIn = signIn;
    this.changed();
    const host = hostOf(run.origin);
    const manual = (reason: string) => {
      log.warn(`Not approving the macOS VM ${run.vm}'s sign-in: ${reason}`);
      if (run.signIn !== signIn) return;
      signIn.approval = "manual";
      signIn.reason = reason;
      this.changed();
    };
    const token = this.deps.token(run.origin);
    if (!token) return manual(`Otti Desktop isn't signed in to ${host} any more, so it can't approve the sign-in.`);
    try {
      const headers = { authorization: `Bearer ${token}` };
      const verified = await requestJson(`${run.origin}/api/auth/device/verify`, { method: "POST", body: { userCode: request.userCode }, headers, timeoutMs: 20_000 });
      if (!verified.ok) return manual(`${host} didn't confirm the code to Otti Desktop: ${errorOf(verified).message}`);
      const body = (verified.body ?? {}) as { deviceName?: unknown; requestedScopes?: unknown };
      const scopes = Array.isArray(body.requestedScopes) ? body.requestedScopes : null;
      if (body.deviceName !== deviceName(run.vm) || scopes?.length !== 1 || scopes[0] !== "full")
        return manual(
          `The code belongs to another sign-in than the one setup started (${JSON.stringify(String(body.deviceName ?? ""))}, asking for ${scopes?.length ? scopes.join(", ") : "unknown access"}), so Otti Desktop didn't approve it.`,
        );
      if (run.signIn !== signIn || run.state !== "running") return;
      const approved = await requestJson(`${run.origin}/api/auth/device/approve`, { method: "POST", body: { userCode: request.userCode, scopes: ["full"] }, headers, timeoutMs: 20_000 });
      if (!approved.ok) return manual(`${host} didn't take Otti Desktop's approval: ${errorOf(approved).message}`);
      log.info(`Approved the sign-in of the macOS VM ${run.vm}'s worker on ${run.origin}.`);
      if (run.signIn !== signIn) return;
      signIn.approval = "approved";
      this.changed();
    } catch (error) {
      manual(`Otti Desktop couldn't reach ${host} to approve the sign-in: ${describeError(error)}`);
    }
  }

  /** The run has ended: done, failed or stopped, as its events and its stop say. */
  private finish(run: Run): void {
    if (run.state !== "running") return;
    if (run.result && !run.error) run.state = "done";
    else if (run.stopRequested && !run.result) {
      run.state = "stopped";
      run.error = { step: run.error?.step ?? null, message: run.stopRequested };
    } else run.state = "failed";
    run.finishedAt = new Date().toISOString();
    // Rows that were under way: stopped where they were.
    for (const step of run.steps)
      if (step.state === "running") Object.assign(step, { state: run.state === "stopped" ? "pending" : "failed", fraction: null });
    run.child = null;
    log.info(`The setup of the macOS VM ${run.vm} ${run.state === "done" ? "is done" : run.state === "stopped" ? "stopped" : `failed: ${run.error?.message ?? ""}`}.`);
    this.setupLog.write(`${run.finishedAt} [otti-desktop] Setup of ${run.vm} ${run.state}${run.error ? `: ${run.error.message}` : ""}\n`);
    if (run.state === "done") this.deps.notify(`${run.vm} is set up`, `Its worker ${run.result?.workerLabel ?? run.label} runs in the VM, signed in to ${hostOf(run.origin)}.`);
    else if (run.state === "failed") this.deps.notify(`The setup of ${run.vm} stopped`, `${run.error?.message ?? "It failed."} Try Again goes on where it stopped.`);
    this.changed();
    run.end();
  }

  /** The file that names the CLI process the app runs, so that a later run of the app can stop it when this one ended
   * without stopping it (a crash, a force quit). */
  private recordFile(): string {
    return path.join(app.getPath("userData"), "macos-vm-setup.json");
  }

  private record(value: { pid: number; marker: string } | null): void {
    try {
      if (value) fs.writeFileSync(this.recordFile(), `${JSON.stringify({ ...value, startedAt: new Date().toISOString() })}\n`, { mode: 0o600 });
      else fs.rmSync(this.recordFile(), { force: true });
    } catch {
      // The record only helps a later run.
    }
  }

  /** A setup an earlier run of the app started and left running has no one to tell what it does any more: it stops,
   * and setup goes on where it stopped when it is started again. */
  private async stopEarlierRun(): Promise<void> {
    let record: { pid?: unknown; marker?: unknown };
    try {
      record = JSON.parse(fs.readFileSync(this.recordFile(), "utf8")) as typeof record;
    } catch {
      return;
    }
    const pid = typeof record.pid === "number" && Number.isSafeInteger(record.pid) && record.pid > 1 ? record.pid : null;
    const marker = typeof record.marker === "string" && record.marker ? record.marker : null;
    this.record(null);
    if (!pid || !marker || pid === process.pid) return;
    const command = await new Promise<string>((resolve) => {
      const child = spawn("ps", ["-o", "command=", "-p", String(pid)], { stdio: ["ignore", "pipe", "ignore"] });
      let output = "";
      child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
      child.once("error", () => resolve(""));
      child.once("exit", () => resolve(output));
    });
    if (!command.includes(marker)) return;
    log.info(`Stopping the macOS VM setup an earlier run of the app left running (PID ${pid}).`);
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      // Gone already.
    }
  }
}

function parseEvent(line: string): SetupEvent | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const value = JSON.parse(trimmed) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) && typeof (value as SetupEvent).event === "string" ? (value as SetupEvent) : null;
  } catch {
    return null;
  }
}
