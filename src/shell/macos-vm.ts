/**
 * The macOS VM setup window's page: what setup will do before Start, then each step as setup reports it, the worker's
 * sign-in, and how setup ended. The main process runs the setup (src/main/macos-vm.ts); this page only shows it, and
 * reaches the app through `window.ottiSetup` (src/preload/setup.ts).
 */
import { MACOS_VM_STEPS, type MacosVmPlan, type MacosVmRun, type MacosVmSetupView, type MacosVmSignIn, type MacosVmStep, type MacosVmStepId } from "../shared/macos-vm";

const setup = window.ottiSetup;

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const title = element<HTMLHeadingElement>("title");
const subtitle = element<HTMLParagraphElement>("subtitle");
const scroller = element<HTMLDivElement>("scroll");
const planSection = element<HTMLElement>("plan");
const planLead = element<HTMLParagraphElement>("plan-lead");
const planNote = element<HTMLParagraphElement>("plan-note");
const planBlocked = element<HTMLParagraphElement>("plan-blocked");
const factVmTitle = element<HTMLElement>("fact-vm-title");
const factVm = element<HTMLSpanElement>("fact-vm");
const factDisk = element<HTMLLIElement>("fact-disk");
const factTime = element<HTMLElement>("fact-time");
const factWorkerTitle = element<HTMLElement>("fact-worker-title");
const factWorker = element<HTMLSpanElement>("fact-worker");
const runSection = element<HTMLElement>("run");
const signInBox = element<HTMLDivElement>("sign-in");
const signInWhat = element<HTMLParagraphElement>("sign-in-what");
const signInReason = element<HTMLParagraphElement>("sign-in-reason");
const signInCode = element<HTMLElement>("sign-in-code");
const signInExpiry = element<HTMLParagraphElement>("sign-in-expiry");
const openApproval = element<HTMLButtonElement>("open-approval");
const copyCode = element<HTMLButtonElement>("copy-code");
const stepList = element<HTMLOListElement>("steps");
const warningsBox = element<HTMLDivElement>("warnings");
const warningList = element<HTMLUListElement>("warning-list");
const failureBox = element<HTMLDivElement>("failure");
const failureTitle = element<HTMLParagraphElement>("failure-title");
const failureMessage = element<HTMLParagraphElement>("failure-message");
const doneBox = element<HTMLDivElement>("done");
const doneTitle = element<HTMLParagraphElement>("done-title");
const doneMessage = element<HTMLParagraphElement>("done-message");
const logLines = element<HTMLPreElement>("log-lines");
const errorBox = element<HTMLParagraphElement>("error");
const footerNote = element<HTMLParagraphElement>("footer-note");
const primary = element<HTMLButtonElement>("primary");
const secondary = element<HTMLButtonElement>("secondary");

/** A failed call's words, without Electron's prefix. */
const reason = (failure: unknown) => (failure instanceof Error ? failure.message : String(failure)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");

function showError(text: string | null): void {
  errorBox.textContent = text ?? "";
  errorBox.hidden = !text;
}

/** Puts `text` into `node` and shows it, or hides it without text. */
function fill(node: HTMLElement, text: string | null): void {
  node.textContent = text ?? "";
  node.hidden = !text;
}

/** What each footer button does now. */
let primaryAction: (() => Promise<unknown>) | null = null;
let secondaryAction: (() => Promise<unknown>) | null = null;

function button(node: HTMLButtonElement, label: string | null, action: (() => Promise<unknown>) | null, enabled = true): void {
  node.hidden = !label;
  node.textContent = label ?? "";
  node.disabled = !enabled;
  if (node === primary) primaryAction = action;
  else secondaryAction = action;
}

/** Runs a button's action; the button waits meanwhile, and a failure shows below. */
function wire(node: HTMLButtonElement, action: () => (() => Promise<unknown>) | null): void {
  node.addEventListener("click", async () => {
    const run = action();
    if (!run) return;
    node.disabled = true;
    showError(null);
    try {
      await run();
    } catch (failure) {
      showError(reason(failure));
    } finally {
      node.disabled = false;
    }
  });
}

wire(primary, () => primaryAction);
wire(secondary, () => secondaryAction);
wire(openApproval, () => (setup ? () => setup.openApproval() : null));
wire(copyCode, () =>
  setup
    ? async () => {
        await setup.copyCode();
        copyCode.textContent = "Copied";
        window.setTimeout(() => (copyCode.textContent = "Copy Code"), 1_500);
      }
    : null,
);

const close = () => setup?.close() ?? Promise.resolve();
const start = async () => {
  if (setup) render(await setup.start());
};

// A row per step, made once and kept up to date.
const rows = new Map<MacosVmStepId, { row: HTMLLIElement; title: HTMLDivElement; message: HTMLDivElement; bar: HTMLDivElement; fill: HTMLDivElement; percent: HTMLSpanElement }>();
for (const id of MACOS_VM_STEPS) {
  const row = document.createElement("li");
  row.className = "step";
  row.dataset.state = "pending";
  const icon = document.createElement("span");
  icon.className = "step-icon";
  icon.setAttribute("aria-hidden", "true");
  const body = document.createElement("div");
  body.className = "step-body";
  const stepTitle = document.createElement("div");
  stepTitle.className = "step-title";
  const message = document.createElement("div");
  message.className = "step-message";
  const bar = document.createElement("div");
  bar.className = "bar";
  bar.setAttribute("role", "progressbar");
  bar.setAttribute("aria-valuemin", "0");
  bar.setAttribute("aria-valuemax", "100");
  const barFill = document.createElement("div");
  barFill.className = "bar-fill";
  bar.append(barFill);
  body.append(stepTitle, message, bar);
  const percent = document.createElement("span");
  percent.className = "step-percent";
  row.append(icon, body, percent);
  stepList.append(row);
  rows.set(id, { row, title: stepTitle, message, bar, fill: barFill, percent });
}

const STATE_WORDS: Record<MacosVmStep["state"], string> = { pending: "waiting", running: "under way", done: "done", skipped: "already done", failed: "failed" };

/** The words a step's row shows under its title. */
function stepWords(step: MacosVmStep, run: MacosVmRun): string | null {
  if (step.id === "sign-in" && step.state === "running" && run.signIn) return approvalWords(run.signIn);
  if (step.message) return step.message;
  return step.state === "skipped" ? "Already done" : null;
}

function approvalWords(signIn: MacosVmSignIn): string {
  if (signIn.approval === "approving") return `Approving code ${signIn.userCode} with this app's sign-in…`;
  if (signIn.approval === "approved") return `Otti Desktop approved code ${signIn.userCode}: the worker is signing in…`;
  return `Waiting for you to approve code ${signIn.userCode}`;
}

let lastRunning: MacosVmStepId | null = null;
/** What the window showed last at its top: an approval the person makes, or how setup ended. */
let lastTop: string | null = null;

function renderSteps(run: MacosVmRun, follow: boolean): void {
  let running: MacosVmStepId | null = null;
  for (const step of run.steps) {
    const parts = rows.get(step.id);
    if (!parts) continue;
    parts.row.dataset.state = step.state;
    parts.row.setAttribute("aria-label", `${step.title}: ${STATE_WORDS[step.state]}`);
    parts.title.textContent = step.title;
    fill(parts.message, stepWords(step, run));
    const fraction = step.state === "running" ? step.fraction : null;
    parts.bar.hidden = fraction === null;
    parts.fill.style.width = `${Math.round((fraction ?? 0) * 1000) / 10}%`;
    parts.bar.setAttribute("aria-valuenow", String(Math.floor((fraction ?? 0) * 100)));
    parts.percent.textContent = fraction === null ? "" : `${Math.floor(fraction * 100)}%`;
    if (step.state === "running") running = step.id;
  }
  // A step that starts shows itself, unless the top of the window asks something of the person.
  if (follow && running && running !== lastRunning) rows.get(running)?.row.scrollIntoView({ block: "nearest" });
  lastRunning = running;
}

/** Whether the manual approval of the worker's sign-in is up to the person now. */
function approvalWaits(run: MacosVmRun): boolean {
  return !!run.signIn && run.signIn.approval === "manual" && run.state === "running" && run.steps.some((step) => step.id === "sign-in" && step.state === "running");
}

function renderSignIn(run: MacosVmRun): void {
  const signIn = run.signIn;
  const waiting = approvalWaits(run);
  signInBox.hidden = !waiting;
  if (!waiting || !signIn) return;
  signInWhat.textContent = `Setup waits until you approve this code with Full access on ${run.host}, in your browser.`;
  fill(signInReason, signIn.reason);
  signInCode.textContent = signIn.userCode;
  const expires = signIn.expiresAt ? new Date(signIn.expiresAt) : null;
  fill(signInExpiry, expires && !Number.isNaN(expires.getTime()) ? `The code expires at ${expires.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.` : null);
}

function renderLog(run: MacosVmRun): void {
  const atEnd = logLines.scrollTop + logLines.clientHeight >= logLines.scrollHeight - 8;
  const text = run.output.join("\n");
  if (logLines.textContent !== text) {
    logLines.textContent = text || "Nothing yet.";
    if (atEnd) logLines.scrollTop = logLines.scrollHeight;
  }
}

function renderRun(run: MacosVmRun): void {
  planSection.hidden = true;
  runSection.hidden = false;
  const vm = run.vm;
  title.textContent = run.state === "running" ? `Setting up ${vm}` : run.state === "done" ? `${vm} is ready` : `Setup of ${vm} stopped`;
  subtitle.textContent = `For ${run.host} · worker ${run.workerLabel}`;
  // An approval to make, or how setup ended, shows at the top of the window, which scrolls there once.
  const top = approvalWaits(run) ? `approve:${run.signIn?.userCode}` : run.state !== "running" ? `ended:${run.state}:${run.finishedAt}` : null;
  renderSignIn(run);
  renderSteps(run, !top);
  warningsBox.hidden = run.warnings.length === 0;
  warningList.replaceChildren(
    ...run.warnings.map((warning) => {
      const item = document.createElement("li");
      item.textContent = warning;
      return item;
    }),
  );
  const ended = run.state === "failed" || run.state === "stopped";
  failureBox.hidden = !ended;
  if (ended) {
    const step = run.error?.step ? run.steps.find((item) => item.id === run.error?.step) : null;
    failureTitle.textContent = run.state === "stopped" ? "Setup stopped" : step ? `Setup failed at “${step.title}”` : "Setup failed";
    failureMessage.textContent = run.error?.message ?? "Setup ended without saying why.";
  }
  doneBox.hidden = run.state !== "done";
  if (run.state === "done") {
    const result = run.result;
    doneTitle.textContent = `${vm} is set up`;
    doneMessage.textContent =
      `Its worker ${result?.workerLabel ?? run.workerLabel} runs in the VM, signed in to ${run.host}, for your agents to use.` +
      ` The VM's administrator is ${result?.account ?? run.account}${result?.address ? `, at ${result.address} from this Mac` : ""}; its password is in this Mac's login keychain.`;
  }
  renderLog(run);
  if (top && top !== lastTop) scroller.scrollTop = 0;
  lastTop = top;
  if (run.state === "running") {
    fill(footerNote, "Setup goes on when you close this window.");
    button(primary, null, null);
    button(secondary, "Close", close);
  } else if (ended) {
    fill(footerNote, null);
    button(primary, "Try Again", start);
    button(secondary, "Close", close);
  } else {
    fill(footerNote, null);
    button(primary, "Done", close);
    button(secondary, null, null);
  }
}

function renderPlan(plan: MacosVmPlan): void {
  runSection.hidden = true;
  planSection.hidden = false;
  title.textContent = !plan.resume ? "Set up a macOS VM" : plan.finished ? `Check ${plan.vm}` : `Continue setting up ${plan.vm}`;
  subtitle.textContent = `On this Mac, for ${plan.host}`;
  planLead.textContent = !plan.resume
    ? `Otti Desktop creates a macOS virtual machine on this Mac for your agents, and connects it to ${plan.host} as a worker.`
    : `${plan.vm} is a macOS virtual machine on this Mac for your agents, a worker of ${plan.host}${plan.finished ? "." : " once its setup is done."}`;
  fill(planNote, plan.note);
  factVmTitle.textContent = plan.resume ? "The macOS VM" : "A new macOS VM";
  factVm.replaceChildren(...words(plan.resume ? [["code", plan.vm], ["", ", which has its disk and macOS already."]] : [["", "named "], ["code", plan.vm], ["", "."]]));
  factDisk.hidden = plan.resume;
  factTime.textContent = !plan.resume ? "About 20 minutes." : plan.finished ? "A minute or two." : "Up to 10 minutes.";
  factWorkerTitle.replaceChildren(...words([["", "Its worker, "], ["code", plan.workerLabel], ["", ","]]));
  factWorker.textContent =
    plan.approval === "automatic"
      ? `signs in to ${plan.host} by itself: Otti Desktop approves its sign-in with yours.`
      : `signs in to ${plan.host}: approve its sign-in in your browser when setup asks, since this app's sign-in can't approve Full access.`;
  fill(planBlocked, plan.blocked);
  fill(footerNote, null);
  button(primary, plan.resume ? (plan.finished ? "Check" : "Continue") : "Start", start, !plan.blocked);
  button(secondary, "Cancel", close);
}

/** Text with `code` parts, as nodes. */
function words(parts: Array<[string, string]>): Node[] {
  return parts.map(([tag, text]) => {
    if (!tag) return document.createTextNode(text);
    const node = document.createElement(tag);
    node.textContent = text;
    return node;
  });
}

function render(view: MacosVmSetupView): void {
  if (view.run) renderRun(view.run);
  else if (view.plan) renderPlan(view.plan);
  else {
    planSection.hidden = true;
    runSection.hidden = true;
    title.textContent = "Set up a macOS VM";
    subtitle.textContent = "";
    showError(view.supported ? "Choose a server in Otti Desktop first." : "Setting up a macOS VM takes a Mac with Apple silicon.");
    button(primary, null, null);
    button(secondary, "Close", close);
  }
}

if (!setup) {
  title.textContent = "Otti Desktop";
  subtitle.textContent = "This page is part of Otti Desktop.";
  button(primary, null, null);
  button(secondary, null, null);
} else {
  setup.on(render);
  void setup
    .view()
    .then(render)
    .catch((failure) => showError(reason(failure)));
  // Keyboard: Escape closes the window, as a sheet's Cancel does; setup goes on.
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") void close();
  });
}
