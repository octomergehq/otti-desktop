import { EventEmitter } from "node:events";
import os from "node:os";
import type { MessageBoxOptions } from "electron";
import type { MacosVm, MacosVmAction, MacosVms as MacosVmsView } from "../shared/bridge";
import { describeError } from "./http";
import { log, RotatingLog } from "./log";
import type { MacosVmSetup } from "./macos-vm";
import { FIRST_CONTROL_RELEASE, hostOf, InstallDeclined, lastWords, sameOrigin, type Cli, type CliEvent, type MacosVmCli } from "./macos-vm-cli";
import { vmsInFolder, type StoredVm } from "./macos-vm-storage";
import { endVmSignIn, findVmAccount, removeVmWorker, type VmAccount } from "./macos-vm-worker";

/**
 * This Mac's macOS VMs for the connected server's web app (Settings → This computer → macOS VMs, and the worker menu):
 * the list, and starting, stopping and deleting them, through otti-macos-vm. The setup of one is macos-vm.ts's.
 *
 * The page that asks is a server's web app, so it is told and trusted no more than it needs. It names a VM only among
 * the ones the app itself listed; it learns that a VM belongs to another server, never to which; the app asks the
 * person in its own dialogs before it installs otti-macos-vm, deletes a VM, turns one off, or starts or stops one
 * that is set up for another server.
 *
 * otti-macos-vm is asked for the list while a page shows it (the page asks every few seconds) and after an action.
 * Before it is installed here, or while its server may not run it, the VMs' own folders say what there is. A VM's
 * window is a process of its own: it runs on when the app quits.
 */

/** How old the list may be when a page asks for it: older, and the app looks again. */
const FRESH_MS = 2_500;
/** How long macOS in a VM gets to shut down: on Stop, and before the VM is deleted (it is turned off then). */
const STOP_SECONDS = 120;
const DELETE_STOP_SECONDS = 60;
/** How often at most the page is told of changes. */
const EMIT_MS = 200;

/** The states of a VM whose window runs, or that a command holds. */
const RUNNING_STATES = new Set(["running", "starting", "stopping", "paused", "waiting for unlock", "busy"]);

/** What a state says while a command changes it, when its event says nothing itself. */
const STATE_WORDS: Record<string, string> = {
  starting: "Starting macOS…",
  "waiting for unlock": "Waiting for this Mac to be unlocked…",
  stopping: "Shutting macOS down…",
};

export interface MacosVmsDeps {
  /** The server whose web app the window shows. */
  shownServer(): string | null;
  /** The sign-in's token for a server the app keeps, while it has Full access there; null otherwise. */
  fullAccessToken(origin: string): string | null;
  /** Shows a native dialog on the app's window. */
  ask(options: MessageBoxOptions): Promise<{ response: number; checkboxChecked: boolean }>;
}

/** The code of a `stop` that macOS in the VM didn't follow in time. */
const STOP_TIMED_OUT = "stop_timed_out";

/** A command of otti-macos-vm that failed, in its words. */
class CommandFailure extends Error {
  constructor(
    message: string,
    /** macOS in the VM still runs: turning the VM off is what is left. */
    readonly canTurnOff: boolean,
  ) {
    super(message);
  }
}

/** The person changed their mind in a dialog: nothing to report. */
class Cancelled extends Error {}

function sizeText(bytes: number): string {
  const gigabytes = bytes / 1e9;
  return gigabytes >= 1 ? `${gigabytes.toFixed(gigabytes >= 10 ? 0 : 1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`;
}

export class MacosVms extends EventEmitter<{ changed: [MacosVmsView] }> {
  private vms: StoredVm[] = [];
  private ready = false;
  private problem: string | null = null;
  private reading: Promise<void> | null = null;
  private readAt = Number.NEGATIVE_INFINITY;
  private readonly activities = new Map<string, { action: MacosVmAction; message: string | null }>();
  private readonly failures = new Map<string, { message: string; canTurnOff: boolean }>();
  /** The actions under way, for quitting to wait for. */
  private readonly actions = new Set<Promise<void>>();
  /** The VMs a dialog asks about now: one dialog each. */
  private readonly asking = new Set<string>();
  /** Aborted while the app waits to quit. */
  private quitting = new AbortController();
  private readonly vmsLog = new RotatingLog("macos-vms");
  private emitTimer: NodeJS.Timeout | null = null;
  private emitted = "";

  constructor(
    private readonly deps: MacosVmsDeps,
    private readonly cli: MacosVmCli,
    private readonly setup: MacosVmSetup,
  ) {
    super();
    // The setup's progress is part of what the page shows; once it ends, its VM may be new.
    let running = setup.running();
    setup.on("view", () => {
      if (running && !setup.running()) void this.read();
      running = setup.running();
      this.changed();
    });
  }

  /** Whether a VM is being started, stopped or deleted. */
  busy(): boolean {
    return this.actions.size > 0;
  }

  /** What the app does with `name` now, in words, or null. */
  busyWith(name: string): string | null {
    const activity = this.activities.get(name);
    return activity ? `${name} is being ${{ start: "started", stop: "stopped", delete: "deleted" }[activity.action]}: wait until that's done.` : null;
  }

  /** The app quits: resolves once what is under way is done, and calls off what only waits for a server. */
  async settle(): Promise<void> {
    this.quitting.abort();
    await Promise.allSettled(this.actions);
    // An update that then doesn't install leaves the app running.
    this.quitting = new AbortController();
  }

  // What the page sees

  /** The VMs as the shown server's web app may see them. */
  view(): MacosVmsView {
    const origin = this.deps.shownServer();
    return { ready: this.ready, vms: this.vms.map((vm) => this.vmView(vm, origin)), setup: this.setupView(origin), error: this.problem ? this.pageText(this.problem) : null };
  }

  /** The same, and a new look at the VMs when the last one is a few seconds old; an event follows what it finds. */
  checked(): MacosVmsView {
    // Not while the app runs a command of its own on one: the list is read again once that is done.
    if (!this.reading && !this.actions.size && performance.now() - this.readAt > FRESH_MS) void this.read();
    return this.view();
  }

  private setupView(origin: string | null): MacosVmsView["setup"] {
    const progress = this.setup.progress(origin);
    return progress ? { ...progress, message: progress.message ? this.pageText(progress.message) : null } : null;
  }

  private vmView(vm: StoredVm, origin: string | null): MacosVm {
    const setUp = !vm.setup ? "by-hand" : origin && sameOrigin(vm.setup.server, origin) ? "this-server" : "another-server";
    const elsewhere = setUp === "another-server" ? vm.setup!.server : null;
    const activity = this.activities.get(vm.name);
    const failure = this.failures.get(vm.name);
    return {
      name: vm.name,
      state: vm.state,
      setUp,
      unfinished: setUp === "this-server" && !vm.setup!.finished,
      workerLabel: elsewhere === null ? vm.workerLabel : null,
      macOS: vm.macOS,
      cpuCount: vm.cpuCount,
      memoryBytes: vm.memoryBytes,
      diskUsedBytes: vm.diskUsedBytes,
      activity: activity ? { action: activity.action, message: activity.message ? this.pageText(activity.message, elsewhere) : null } : null,
      error: failure ? this.pageText(failure.message, elsewhere) : null,
      canTurnOff: failure?.canTurnOff === true,
    };
  }

  /** Words for the page: this computer's folders shortened, and a VM's other server not named. */
  private pageText(text: string, elsewhere: string | null = null): string {
    let words = text.replaceAll(os.homedir(), "~");
    if (elsewhere) for (const name of [elsewhere, hostOf(elsewhere)]) if (name) words = words.replaceAll(name, "its server");
    return words.slice(0, 2_000);
  }

  /** Tells the page when what it sees changed. */
  changed(): void {
    if (this.emitTimer) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      const view = this.view();
      const json = JSON.stringify(view);
      if (json === this.emitted) return;
      this.emitted = json;
      this.emit("changed", view);
    }, EMIT_MS);
  }

  /** Reads the VMs: from otti-macos-vm when the shown server's is here, else from their folders. */
  private read(): Promise<void> {
    this.reading ??= (async () => {
      const origin = this.deps.shownServer();
      const folder = () => vmsInFolder(this.cli.overrides.stateRoot);
      let vms: StoredVm[];
      let problem: string | null = null;
      try {
        const cli = origin ? await this.cli.installed(origin) : null;
        vms = cli ? await this.cli.list(cli, { log: null, timeoutMs: 60_000 }) : await folder();
      } catch (error) {
        problem = describeError(error);
        vms = await folder().catch(() => this.vms);
      }
      if (problem && problem !== this.problem) log.warn("Can't list this Mac's macOS VMs:", problem);
      this.problem = problem;
      this.vms = vms;
      this.ready = true;
      for (const name of this.failures.keys()) if (!vms.some((vm) => vm.name === name)) this.failures.delete(name);
    })().finally(() => {
      this.reading = null;
      this.readAt = performance.now();
      this.changed();
    });
    return this.reading;
  }

  /** Reads them again after something changed: a read under way may have begun before it. */
  async refresh(): Promise<void> {
    await this.reading;
    await this.read();
  }

  // What the page asks for. `clicked`: a click of the person's asked for it (`GetOptions.clicked`).

  async start(name: string, clicked: boolean): Promise<void> {
    const vm = this.pick(name);
    if (!(await this.allowedElsewhere(vm, "start"))) return;
    await this.act(vm, "start", async (origin, say) => {
      const cli = await this.control(origin, vm, "start", say, clicked);
      await this.command(cli, ["start", vm.name, "--detach"], say, 10 * 60_000);
    });
  }

  async stop(name: string, turnOff: boolean, clicked: boolean): Promise<void> {
    const vm = this.pick(name);
    if (turnOff) {
      const answer = await this.askOnce(vm, {
        message: `Turn off ${vm.name}?`,
        detail: "This is like pulling its plug: anything not saved in the VM is lost, and agents working there are stopped.",
        buttons: ["Turn Off", "Cancel"],
      });
      if (answer?.response !== 0) return;
    } else if (!(await this.allowedElsewhere(vm, "stop"))) return;
    await this.act(vm, "stop", async (origin, say) => {
      const cli = await this.control(origin, vm, "stop", say, clicked);
      say(turnOff ? "Turning it off…" : "Shutting macOS down…");
      await this.shutDown(cli, vm, turnOff ? "force" : STOP_SECONDS, say);
    });
  }

  /** Asks how to delete the VM, then does: its worker leaves the account first, while it can still publish what it has,
   * then macOS shuts down, then the VM goes. */
  async delete(name: string, clicked: boolean): Promise<void> {
    const vm = this.pick(name);
    const choice = await this.askDelete(vm);
    if (!choice) return;
    await this.act(vm, "delete", async (origin, say) => {
      const cli = await this.control(origin, vm, "delete", say, clicked);
      // It may have started or stopped while the dialog was open.
      const runs = () => RUNNING_STATES.has(this.vms.find((item) => item.name === vm.name)?.state ?? "stopped");
      await this.refresh();
      if (choice.account.kind === "worker") {
        const removed = await removeVmWorker(choice.account, this.tokenFor(choice.account.server), {
          vmRuns: runs(),
          deleteFiles: choice.permanent,
          say,
          loses: (unpublished) => this.askLoses(vm, unpublished),
          signal: this.quitting.signal,
        });
        if (!removed) throw new Cancelled();
      } else if (choice.account.kind === "sign-in") {
        say("Ending its sign-in…");
        await endVmSignIn(choice.account, this.tokenFor(choice.account.server));
      }
      if (this.quitting.signal.aborted) throw new Error("The app quit before the VM was deleted.");
      if (runs()) {
        say("Shutting macOS down…");
        try {
          await this.shutDown(cli, vm, DELETE_STOP_SECONDS, say);
        } catch (error) {
          // The person deletes it: it doesn't get to refuse.
          log.warn(`${vm.name} didn't shut down (${describeError(error)}): turning it off to delete it.`);
          await this.shutDown(cli, vm, "force", say);
        }
      }
      say(choice.permanent ? "Deleting it…" : "Moving it to the Trash…");
      await this.command(cli, ["delete", vm.name, "--yes", ...(choice.permanent ? ["--purge"] : [])], say, 10 * 60_000);
      log.info(`${choice.permanent ? "Deleted" : "Moved to the Trash"}: the macOS VM ${vm.name}.`);
      this.setup.forget(vm.name);
    });
  }

  /** Whether `name` is a VM whose setup for the shown server can go on: the setup window then opens for it. */
  unfinished(name: string): boolean {
    const origin = this.deps.shownServer();
    return this.vms.some((vm) => vm.name === name && this.vmView(vm, origin).unfinished);
  }

  // How

  /** The VM the page names, among the ones the app listed. */
  private pick(name: string): StoredVm {
    const vm = this.vms.find((item) => item.name === name);
    if (!vm) throw new Error("This Mac has no such macOS VM.");
    if (vm.state === "not moved") throw new Error(`An earlier version of the macOS VM tool runs ${vm.name}: close its window first.`);
    if (this.setup.runningVm() === name) throw new Error(`${vm.name} is being set up: the setup window shows how far it is.`);
    return vm;
  }

  /** One action at a time on a VM: runs it, says what it does, and keeps why it failed. */
  private async act(vm: StoredVm, action: MacosVmAction, run: (origin: string, say: (message: string) => void) => Promise<void>): Promise<void> {
    const origin = this.deps.shownServer();
    if (!origin) throw new Error("Choose a server first.");
    // A second click joins the first.
    if (this.activities.has(vm.name)) return;
    const say = (message: string) => {
      this.activities.set(vm.name, { action, message });
      this.changed();
    };
    this.activities.set(vm.name, { action, message: null });
    this.failures.delete(vm.name);
    this.changed();
    // The setup window waits for it too (`busyWith`).
    this.setup.changed();
    const work = (async () => {
      try {
        await run(origin, say);
      } catch (error) {
        if (error instanceof Cancelled || (error instanceof InstallDeclined && error.asked)) return;
        const message = describeError(error);
        log.warn(`Can't ${action} the macOS VM ${vm.name}:`, message);
        this.vmsLog.write(`${new Date().toISOString()} [otti-desktop] ${action} ${vm.name} failed: ${message}\n`);
        this.failures.set(vm.name, { message, canTurnOff: error instanceof CommandFailure && error.canTurnOff });
      }
    })().finally(async () => {
      await this.refresh().catch(() => undefined);
      this.activities.delete(vm.name);
      this.changed();
      this.setup.changed();
    });
    this.actions.add(work);
    try {
      await work;
    } finally {
      this.actions.delete(work);
    }
  }

  /** otti-macos-vm for an action on `vm`, from the shown server: a start also looks for a newer one now and then. */
  private async control(origin: string, vm: StoredVm, action: MacosVmAction, say: (message: string) => void, clicked: boolean): Promise<Cli> {
    const cli = await this.cli.get(origin, {
      minimum: FIRST_CONTROL_RELEASE,
      does: "starts and stops VMs for the desktop app",
      purpose: `To ${action} the macOS VM ${vm.name}`,
      explains: "It runs this Mac's macOS VMs.",
      update: action === "start" ? "sometimes" : "never",
      clicked,
      confirm: async (message, detail) => (await this.ask({ type: "question", buttons: ["Allow", "Cancel"], message, detail })).response === 0,
      progress: say,
      log: this.vmsLog,
      stopped: () => this.quitting.signal.aborted,
    });
    if (!cli) throw new Error("The app quit meanwhile.");
    return cli;
  }

  /** Runs a command on a VM, passing on what it says; resolves once it is done, throws in its words when it fails. */
  private async command(cli: Cli, args: string[], say: (message: string) => void, timeoutMs: number): Promise<void> {
    const stderr: string[] = [];
    let failure: CliEvent | null = null;
    const code = await this.cli.run(cli, [...args, "--json", ...this.cli.stateRootArgs()], {
      onEvent: (event) => {
        if (event.event === "error") failure = event;
        else if (event.event === "state" || event.event === "progress") {
          const message = typeof event.message === "string" && event.message ? event.message : typeof event.state === "string" ? STATE_WORDS[event.state] : undefined;
          if (message) say(message);
        }
      },
      onStderr: (line) => {
        stderr.push(line);
        if (stderr.length > 20) stderr.shift();
      },
      log: this.vmsLog,
      timeoutMs,
    });
    const said = failure as CliEvent | null;
    if (code === 0 && !said) return;
    const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
    const timedOut = said?.code === STOP_TIMED_OUT;
    // Its message also says what to do about it in a terminal; here Turn Off… does.
    const words = timedOut && text(said?.reason) ? `It didn't shut down in time. ${text(said?.reason)}` : text(said?.message) || lastWords(stderr);
    throw new CommandFailure(words || `The macOS VM tool's ${args[0]} ended (${code ?? "stopped"}) without saying why.`, timedOut);
  }

  /** Shuts macOS in the VM down, waiting at most `seconds` for it, or turns the VM off (`force`). */
  private async shutDown(cli: Cli, vm: StoredVm, seconds: number | "force", say: (message: string) => void): Promise<void> {
    const args = seconds === "force" ? ["--force"] : ["--timeout", String(seconds)];
    await this.command(cli, ["stop", vm.name, ...args], say, (seconds === "force" ? 60 : seconds + 60) * 1000);
  }

  private tokenFor(server: string): string {
    const token = this.deps.fullAccessToken(server);
    if (!token) throw new Error(`The app isn't signed in to ${hostOf(server)} with Full access any more, so it can't remove the VM's worker there.`);
    return token;
  }

  // What the app asks the person

  /** A native dialog whose last button is Cancel, the default; quitting the app cancels it. */
  private async ask(options: MessageBoxOptions & { buttons: string[] }): Promise<{ response: number; checkboxChecked: boolean }> {
    const cancel = options.buttons.length - 1;
    // A signal of its own: Electron would try to close an answered dialog too.
    const open = new AbortController();
    const quitting = this.quitting.signal;
    const close = () => open.abort();
    quitting.addEventListener("abort", close, { once: true });
    try {
      return await this.deps.ask({ type: "warning", ...options, defaultId: cancel, cancelId: cancel, signal: open.signal });
    } finally {
      quitting.removeEventListener("abort", close);
    }
  }

  /** A dialog about what to do with a VM; null while another about it is open. */
  private async askOnce(vm: StoredVm, options: MessageBoxOptions & { buttons: string[] }): Promise<{ response: number; checkboxChecked: boolean } | null> {
    if (this.asking.has(vm.name) || this.activities.has(vm.name)) return null;
    this.asking.add(vm.name);
    try {
      return await this.ask(options);
    } finally {
      this.asking.delete(vm.name);
    }
  }

  /** A VM that is set up for another server: the shown server's page may not start or stop it by itself. */
  private async allowedElsewhere(vm: StoredVm, action: "start" | "stop"): Promise<boolean> {
    const origin = this.deps.shownServer();
    if (!vm.setup || !origin || sameOrigin(vm.setup.server, origin)) return true;
    const answer = await this.askOnce(vm, {
      message: `${action === "start" ? "Start" : "Stop"} the macOS VM ${vm.name}?`,
      detail: `It is set up for another server than the one that asks.${action === "stop" ? " Agents working in it are stopped." : ""}\n\nSet up for: ${vm.setup.server ? hostOf(vm.setup.server) : "a server the app can't tell"}\nAsked by: ${hostOf(origin)}`,
      buttons: [action === "start" ? "Start" : "Stop", "Cancel"],
    });
    return answer?.response === 0;
  }

  /** The worker and sign-in the VM holds, on the server it is set up for, or for one made by hand, the shown one. */
  private async accountOf(vm: StoredVm): Promise<VmAccount> {
    const server = vm.setup ? vm.setup.server : this.deps.shownServer();
    if (!server) return { kind: "unknown", server: null, why: "The app can't tell which server it is set up for" };
    const token = this.deps.fullAccessToken(server);
    if (!token) return vm.setup ? { kind: "unknown", server, why: `The app isn't signed in to ${hostOf(server)} with Full access` } : { kind: "none" };
    return await findVmAccount(vm, server, token);
  }

  private async askDelete(vm: StoredVm): Promise<{ permanent: boolean; account: VmAccount } | null> {
    if (this.asking.has(vm.name) || this.activities.has(vm.name)) return null;
    this.asking.add(vm.name);
    let account: VmAccount;
    try {
      account = await this.accountOf(vm);
    } finally {
      this.asking.delete(vm.name);
    }
    const size = vm.diskUsedBytes ? ` frees ${sizeText(vm.diskUsedBytes)} and` : "";
    const runs = RUNNING_STATES.has(this.vms.find((item) => item.name === vm.name)?.state ?? vm.state);
    const answer = await this.askOnce(vm, {
      message: `Delete the macOS VM ${vm.name}?`,
      detail: [
        ...(runs ? ["It is running: macOS in it shuts down first, and agents working there are stopped."] : []),
        `Files and changes that exist only in the VM go with it. The Trash keeps them, so you can put the VM back; deleting it permanently${size} can't be undone.`,
        ...(account.kind === "unknown" && account.server
          ? [`Its disk holds a sign-in to ${hostOf(account.server)} with Full access, which stays valid: ${account.why}. End it there, in Settings → CLI & API (“macOS VM (${vm.name})”).`]
          : account.kind === "none" && !vm.setup
            ? ["If you signed a worker in there, its sign-in stays valid: end it in the server's Settings → CLI & API."]
            : []),
      ].join("\n\n"),
      buttons: ["Move to Trash", "Delete Permanently", "Cancel"],
      ...(account.kind === "worker"
        ? { checkboxLabel: `Remove its worker ${account.label} from ${hostOf(account.server)} and sign it out`, checkboxChecked: true }
        : account.kind === "sign-in"
          ? { checkboxLabel: `Sign it out of ${hostOf(account.server)}`, checkboxChecked: true }
          : {}),
    });
    if (!answer || answer.response > 1) return null;
    const ends = account.kind === "worker" || account.kind === "sign-in";
    return { permanent: answer.response === 1, account: ends && answer.checkboxChecked ? account : { kind: "none" } };
  }

  /** The VM's worker has changes it couldn't publish: they would go with the VM's disk. Nothing has changed yet. */
  private async askLoses(vm: StoredVm, unpublished: string[]): Promise<boolean> {
    const shown = unpublished.slice(0, 8);
    const more = unpublished.length - shown.length;
    const answer = await this.ask({
      message: `Delete ${vm.name} with changes that exist only there?`,
      detail: `Its worker couldn't publish everything, and deleting the VM permanently deletes this:\n\n${shown.join("\n")}${more > 0 ? `\nand ${more} more` : ""}\n\nNothing has changed yet.`,
      buttons: ["Delete Anyway", "Cancel"],
    });
    return answer.response === 0;
  }
}
