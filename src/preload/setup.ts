/**
 * The setup window's preload script: exposes the macOS VM setup's few calls to the app's own setup page as
 * `window.ottiSetup`, with contextBridge, in the main frame only. It only forwards them to the main process, which
 * answers them for that page alone. It is not the bridge of the server's web app (preload.ts), and the setup page
 * gets nothing else.
 */
import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import { SETUP_EVENT_CHANNEL, SETUP_INVOKE_CHANNEL, type MacosVmSetupView, type OttiSetupBridge } from "../shared/macos-vm";

const call = (method: Exclude<keyof OttiSetupBridge, "on">) => () => ipcRenderer.invoke(SETUP_INVOKE_CHANNEL, method);

const bridge: OttiSetupBridge = {
  view: call("view"),
  start: call("start"),
  openApproval: call("openApproval"),
  copyCode: call("copyCode"),
  close: call("close"),
  on(listener) {
    if (typeof listener !== "function") throw new TypeError("on() takes a function");
    const wrapped = (_event: IpcRendererEvent, view: MacosVmSetupView) => listener(view);
    ipcRenderer.on(SETUP_EVENT_CHANNEL, wrapped);
    return () => {
      ipcRenderer.removeListener(SETUP_EVENT_CHANNEL, wrapped);
    };
  },
};

contextBridge.exposeInMainWorld("ottiSetup", bridge);
