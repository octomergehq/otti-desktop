/**
 * Setting up a macOS VM on an Apple-silicon Mac (`otti-macos-vm setup`), as the app's own setup window shows it. The
 * main process runs the setup (src/main/macos-vm.ts) and tells the window what it does; the window's page
 * (src/shell/macos-vm.ts) reaches it through its own small preload (src/preload/setup.ts), never through the bridge
 * that the server's web app uses.
 */

/** The rows of the setup window, in order: the app's own first (getting otti-macos-vm), then the steps that
 * `otti-macos-vm setup --json` reports. */
export const MACOS_VM_STEPS = [
  "cli",
  "check",
  "download",
  "install",
  "first-boot",
  "account",
  "start",
  "system",
  "tools",
  "permissions",
  "sign-in",
  "worker",
] as const;

export type MacosVmStepId = (typeof MACOS_VM_STEPS)[number];

/** What each row is called until setup names it itself (its step events carry their titles). */
export const MACOS_VM_STEP_TITLES: Record<MacosVmStepId, string> = {
  cli: "Get otti-macos-vm",
  check: "Check this Mac",
  download: "Download macOS",
  install: "Install macOS",
  "first-boot": "Start macOS for the first time",
  account: "Create the account",
  start: "Start the VM",
  system: "Prepare macOS",
  tools: "Install the tools",
  permissions: "Check the privacy permissions",
  "sign-in": "Sign the worker in",
  worker: "Start the worker",
};

export type MacosVmStepState = "pending" | "running" | "done" | "skipped" | "failed";

export interface MacosVmStep {
  id: MacosVmStepId;
  title: string;
  state: MacosVmStepState;
  /** What the step does or did, in setup's words; null for none. */
  message: string | null;
  /** How far a running step is, from 0 to 1, when setup knows; null otherwise. */
  fraction: number | null;
}

/** The VM's worker signing in: the code it shows, and whether the app approved it. */
export interface MacosVmSignIn {
  userCode: string;
  /** The approval page with the code filled in. */
  verificationUriComplete: string;
  expiresAt: string | null;
  /** "approving": the app is approving it with its own sign-in; "approved": it did; "manual": it didn't (`reason`
   * says why), so the person approves the code in the browser. */
  approval: "approving" | "approved" | "manual";
  reason: string | null;
}

/** What Start would do: the server, the VM and its worker, or why setup can't start. */
export interface MacosVmPlan {
  /** The server the VM's worker serves: the one the app's window shows. */
  server: string;
  host: string;
  /** Why Start can't go ahead now, in words (not signed in, a server without https); null when it can. */
  blocked: string | null;
  /** The VM setup makes, or goes on with. */
  vm: string;
  /** Setup made this VM before, for this server: Start goes on where it stopped (`finished`: it finished). */
  resume: boolean;
  finished: boolean;
  /** Why the VM isn't `otti-macos` (that name is taken), or that setup goes on with it; null otherwise. */
  note: string | null;
  workerLabel: string;
  account: string;
  /** Whether the app approves the worker's sign-in itself, or the person does in the browser (the app's sign-in can't
   * approve Full access). */
  approval: "automatic" | "manual";
}

/** A setup the app started (in this run of the app): under way, or how it ended. */
export interface MacosVmRun {
  server: string;
  host: string;
  vm: string;
  workerLabel: string;
  account: string;
  state: "running" | "done" | "failed" | "stopped";
  steps: MacosVmStep[];
  warnings: string[];
  /** The last lines setup and the commands in the VM printed. */
  output: string[];
  signIn: MacosVmSignIn | null;
  /** Once done: the VM's account, its worker's label and its address. */
  result: { account: string; workerLabel: string; address: string | null } | null;
  /** Once failed or stopped: why, and the step it stopped in. */
  error: { step: MacosVmStepId | null; message: string } | null;
  /** The otti-macos-vm release that runs the setup. */
  cliVersion: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface MacosVmSetupView {
  /** Whether this computer can run macOS VMs (a Mac with Apple silicon). */
  supported: boolean;
  /** The setup under way, or the last one; null before the first. */
  run: MacosVmRun | null;
  /** What Start would do; null while a setup runs or once one is done. */
  plan: MacosVmPlan | null;
}

/** What the setup window's page may ask of the main process (`window.ottiSetup`). */
export interface OttiSetupBridge {
  view(): Promise<MacosVmSetupView>;
  /** Starts the setup, or (after it failed or stopped) starts it again, which goes on where it stopped. */
  start(): Promise<MacosVmSetupView>;
  /** Opens the worker's approval page in the browser (when the app didn't approve it). */
  openApproval(): Promise<void>;
  /** Copies the worker's sign-in code. */
  copyCode(): Promise<void>;
  /** Closes the window; setup goes on. */
  close(): Promise<void>;
  /** Subscribes to the setup's changes; returns the unsubscribe function. */
  on(listener: (view: MacosVmSetupView) => void): () => void;
}

/** The IPC channels of the setup window: its calls, and the changes the main process sends it. */
export const SETUP_INVOKE_CHANNEL = "otti-setup:invoke";
export const SETUP_EVENT_CHANNEL = "otti-setup:view";

declare global {
  interface Window {
    ottiSetup?: OttiSetupBridge;
  }
}
