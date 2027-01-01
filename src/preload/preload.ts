/**
 * The preload script: exposes the bridge (`window.otti`) to the page with contextBridge. It runs
 * sandboxed, in the main frame only (never in iframes), so it only forwards calls to the main
 * process over one IPC channel and passes the main process's events on. The main process checks
 * every call's sender.
 */
import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type { DesktopEvent, OttiDesktopBridge } from "../shared/bridge";

const METHODS = [
  "info",
  "account",
  "setServer",
  "signIn",
  "cancelSignIn",
  "signOut",
  "chooseServer",
  "clients",
  "startClient",
  "stopClient",
  "setClientAutoStart",
  "chooseWorkerFolder",
  "chooseClientPlace",
  "clientLog",
  "keepAwake",
  "setKeepAwake",
  "macosVms",
  "startMacosVm",
  "stopMacosVm",
  "deleteMacosVm",
  "openMacosVmSetup",
  "openExternal",
  "openWeb",
  "contextMenu",
  "notify",
  "copyText",
  "openPath",
  "openInEditor",
  "chooseEditor",
  "uiSource",
  "setUiSource",
  "appSettings",
  "setAppSettings",
  "revokeClientConsent",
  "updateStatus",
  "checkForUpdates",
  "installUpdate",
] as const satisfies ReadonlyArray<Exclude<keyof OttiDesktopBridge, "on">>;

/** Every call of the bridge is forwarded: this fails to compile when one is missing above. */
type Missing = Exclude<Exclude<keyof OttiDesktopBridge, "on">, (typeof METHODS)[number]>;
const complete: [Missing] extends [never] ? true : Missing = true;
void complete;

const bridge: Record<string, unknown> = {};
for (const method of METHODS) bridge[method] = (...args: unknown[]) => ipcRenderer.invoke("otti:invoke", method, args);

/** Calls that may install software, or bring up the app's dialog about it, with how many arguments each takes. After them
 * the main process gets whether a click or key press of the person's asked for it, which is what lets a program in that
 * they never started here. The page can't make it up: this script reads the frame's own activation, and drops what the
 * page adds. */
const MAY_INSTALL = { signIn: 1, startClient: 2, setClientAutoStart: 2, chooseClientPlace: 2, startMacosVm: 1, stopMacosVm: 2, deleteMacosVm: 1 } as const satisfies Partial<Record<(typeof METHODS)[number], number>>;
for (const [method, count] of Object.entries(MAY_INSTALL))
  bridge[method] = (...args: unknown[]) => ipcRenderer.invoke("otti:invoke", method, [...Array.from({ length: count }, (_, index) => args[index]), navigator.userActivation.isActive]);
bridge.on = (listener: (event: DesktopEvent) => void) => {
  if (typeof listener !== "function") throw new TypeError("on() takes a function");
  const wrapped = (_event: IpcRendererEvent, event: DesktopEvent) => listener(event);
  ipcRenderer.on("otti:event", wrapped);
  return () => {
    ipcRenderer.removeListener("otti:event", wrapped);
  };
};

contextBridge.exposeInMainWorld("otti", bridge as unknown as OttiDesktopBridge);
