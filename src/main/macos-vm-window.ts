import { app, BrowserWindow, ipcMain, nativeTheme, session, type IpcMainInvokeEvent, type Session } from "electron";
import { SETUP_EVENT_CHANNEL, SETUP_INVOKE_CHANNEL, type MacosVmSetupView } from "../shared/macos-vm";
import { APP_SCHEME, isDevelopment, isOfficial, SHELL_ORIGIN } from "./build-info";
import { log } from "./log";
import type { MacosVmSetup } from "./macos-vm";
import { serveShellPage } from "./protocol";

/** The setup window's page, built with the shell page (src/shell/macos-vm.html). */
const SETUP_PAGE = `${SHELL_ORIGIN}/macos-vm.html`;
/** The window's session: of its own, in memory, serving only the app's own pages, with no network. */
const SETUP_PARTITION = "otti-setup";

/** Whether `url` is the setup window's page. */
function isSetupPage(url: string | undefined): boolean {
  try {
    const parsed = new URL(url ?? "");
    return parsed.protocol === `${APP_SCHEME}:` && parsed.host === "app" && parsed.pathname === "/macos-vm.html";
  } catch {
    return false;
  }
}

/**
 * The window of the macOS VM's setup (macos-vm.ts): Set Up a macOS VM… in the tray's and the app's menus opens it. Its
 * page is the app's own and reaches the main process only through its own few calls (src/preload/setup.ts), which
 * the main process answers only for this window's page; the server's web app and its bridge play no part. Closing it
 * leaves the setup running; opening it again shows where the setup is.
 */
export class MacosVmWindow {
  window: BrowserWindow | null = null;
  private readonly ses: Session;

  constructor(
    private readonly setup: MacosVmSetup,
    private readonly preload: string,
    private readonly icon: string | undefined,
  ) {
    this.ses = session.fromPartition(SETUP_PARTITION);
    serveShellPage(this.ses);
    // The page talks to the app only: nothing it loads leaves for the network.
    this.ses.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] }, (_details, callback) => callback({ cancel: true }));
    this.ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    this.ses.setPermissionCheckHandler(() => false);
    this.ses.setDevicePermissionHandler(() => false);
    this.ses.on("will-download", (_event, item) => item.cancel());
    setup.on("view", (view) => this.send(view));
    ipcMain.handle(SETUP_INVOKE_CHANNEL, (event, method: unknown) => this.invoke(event, method));
  }

  /** Shows the window, opening it when it is closed. `vm`: for that VM, one whose setup didn't finish. */
  show(vm: string | null = null): void {
    this.setup.show(vm);
    const open = this.window && !this.window.isDestroyed() ? this.window : null;
    if (open) {
      if (open.isMinimized()) open.restore();
      open.show();
      open.focus();
      if (process.platform === "darwin") app.focus({ steal: true });
      return;
    }
    const window = new BrowserWindow({
      width: 560,
      height: 780,
      minWidth: 460,
      minHeight: 560,
      show: false,
      title: "Set Up a macOS VM",
      fullscreenable: false,
      maximizable: false,
      backgroundColor: nativeTheme.shouldUseDarkColors ? "#030712" : "#ffffff",
      ...(process.platform === "darwin" ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 16, y: 18 } } : {}),
      ...(this.icon && process.platform !== "darwin" ? { icon: this.icon } : {}),
      autoHideMenuBar: process.platform !== "darwin",
      webPreferences: {
        preload: this.preload,
        partition: SETUP_PARTITION,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
        navigateOnDragDrop: false,
        safeDialogs: true,
        spellcheck: false,
        devTools: !isOfficial || !app.isPackaged,
      },
    });
    this.window = window;
    const contents = window.webContents;
    // The page stays the page: no navigation, no other windows, no frames of the app's.
    contents.on("will-navigate", (event) => event.preventDefault());
    contents.on("will-redirect", (event) => event.preventDefault());
    contents.on("will-frame-navigate", (event) => {
      if (!event.isMainFrame) event.preventDefault();
    });
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-attach-webview", (event) => event.preventDefault());
    contents.on("console-message", (details) => {
      if (details.level === "error") log.warn(`[setup page] ${details.message} (${details.sourceId}:${details.lineNumber})`);
    });
    if (isDevelopment) contents.on("before-input-event", (_event, input) => input.type === "keyDown" && input.key === "F12" && contents.toggleDevTools());
    window.once("ready-to-show", () => {
      window.show();
      window.focus();
    });
    window.on("closed", () => {
      if (this.window === window) this.window = null;
      this.setup.closed();
    });
    void window.loadURL(SETUP_PAGE).catch((error: unknown) => log.error("The setup window's page didn't load:", error instanceof Error ? error.message : String(error)));
  }

  /** Whether the window is in front, where the person sees what setup does. */
  isFocused(): boolean {
    return !!this.window && !this.window.isDestroyed() && this.window.isVisible() && this.window.isFocused();
  }

  /** The open window, for dialogs about the setup. */
  openWindow(): BrowserWindow | null {
    return this.window && !this.window.isDestroyed() && this.window.isVisible() ? this.window : null;
  }

  /** Development builds: the page's build changed. */
  reload(): void {
    if (this.window && !this.window.isDestroyed()) this.window.webContents.reloadIgnoringCache();
  }

  private send(view: MacosVmSetupView): void {
    const window = this.window;
    if (!window || window.isDestroyed() || !isSetupPage(window.webContents.getURL())) return;
    window.webContents.send(SETUP_EVENT_CHANNEL, view);
  }

  private async invoke(event: IpcMainInvokeEvent, method: unknown): Promise<unknown> {
    const window = this.window;
    const frame = event.senderFrame;
    if (!window || window.isDestroyed() || event.sender !== window.webContents || !frame || frame !== window.webContents.mainFrame || !isSetupPage(frame.url)) {
      log.warn(`Refused a setup call from ${frame?.url ?? "an unknown frame"}`);
      throw new Error("This page may not use the setup's calls.");
    }
    switch (method) {
      case "view":
        return this.setup.view();
      case "start":
        return this.setup.start();
      case "openApproval":
        return this.setup.openApproval();
      case "copyCode":
        return this.setup.copyCode();
      case "close":
        window.close();
        return;
      default:
        throw new Error("Unknown setup call.");
    }
  }
}
