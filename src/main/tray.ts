import path from "node:path";
import { app, Menu, nativeImage, Tray, type MenuItemConstructorOptions, type NativeImage } from "electron";
import type { LocalClientKind, LocalClientStatus } from "../shared/bridge";
import { appPath } from "./build-info";
import type { NeedsYou } from "./feed";

export interface TrayActions {
  startClient(kind: LocalClientKind): void;
  stopClient(kind: LocalClientKind): void;
  openSession(sessionId: string): void;
  newChat(): void;
  showWindow(): void;
  openServerInBrowser(): void;
  /** Opens the newest version's download in the browser (an update installed by hand). */
  openUpdate(): void;
  /** Restarts into the downloaded version. */
  installUpdate(): void;
  quit(): void;
}

export interface TrayState {
  server: string | null;
  signedIn: boolean;
  clients: LocalClientStatus[];
  needsYou: NeedsYou;
  /** A newer version: downloaded and ready to install, or to download by hand; null for none. */
  update: { version: string; ready: boolean } | null;
  /** Whether the icon shows the count (the app's badge setting). */
  badge: boolean;
}

const STATE_WORDS: Record<LocalClientStatus["state"], string> = {
  unavailable: "unavailable",
  "not-installed": "not installed",
  installing: "installing…",
  stopped: "stopped",
  starting: "starting…",
  running: "running",
  stopping: "stopping…",
  failed: "failed",
  external: "running outside the app",
};

export function assetsDirectory(): string {
  return appPath("assets");
}

function trayImage(badge: boolean): NativeImage {
  const directory = path.join(assetsDirectory(), "tray");
  if (process.platform === "darwin") {
    const image = nativeImage.createFromPath(path.join(directory, badge ? "trayBadgeTemplate.png" : "trayTemplate.png"));
    image.setTemplateImage(true);
    return image;
  }
  return nativeImage.createFromPath(path.join(directory, process.platform === "win32" ? (badge ? "tray-badge.ico" : "tray.ico") : badge ? "tray-badge.png" : "tray.png"));
}

/** The tray icon: the count of what needs the person, the local clients, and quick actions. */
export class AppTray {
  private tray: Tray | null = null;
  private state: TrayState = { server: null, signedIn: false, clients: [], needsYou: { count: 0, sessions: [] }, update: null, badge: true };
  private badge = false;

  constructor(private readonly actions: TrayActions) {}

  create(): void {
    if (this.tray) return;
    this.tray = new Tray(trayImage(false));
    this.tray.setToolTip("Otti Desktop");
    // Windows and Linux: a click shows the window; the menu is on the right click (and on Linux, always).
    this.tray.on("click", () => {
      if (process.platform !== "darwin") this.actions.showWindow();
    });
    this.render();
  }

  destroy(): void {
    this.tray?.destroy();
    this.tray = null;
  }

  isCreated(): boolean {
    return !!this.tray && !this.tray.isDestroyed();
  }

  update(change: Partial<TrayState>): void {
    this.state = { ...this.state, ...change };
    this.render();
  }

  private clientItems(kind: "worker" | "browser", title: string): MenuItemConstructorOptions[] {
    const status = this.state.clients.find((client) => client.kind === kind);
    const state = status?.state ?? "not-installed";
    // Another process, started outside the app, holds the app's worker's state: the app neither starts a second copy
    // nor stops it.
    if (state === "external")
      return [{ label: `${status?.label ? `${title} ${status.label}` : `A ${title.toLowerCase()}`} runs on this computer (started outside the app)`, enabled: false }];
    // A client whose process is up can be stopped, also while its start fails and its life vest retries.
    const running = state === "running" || state === "starting" || state === "installing" || (status?.pid ?? null) !== null;
    const label = `${title}: ${STATE_WORDS[state]}${status?.label && running ? ` (${status.label})` : ""}`;
    return [
      { label, enabled: false },
      running
        ? { label: `Stop ${title.toLowerCase()}`, click: () => this.actions.stopClient(kind) }
        : {
            label: `Start ${title.toLowerCase()}`,
            enabled: this.state.signedIn && state !== "stopping" && state !== "unavailable",
            click: () => this.actions.startClient(kind),
          },
    ];
  }

  private render(): void {
    const tray = this.tray;
    if (!tray || tray.isDestroyed()) return;
    const { needsYou, server, update } = this.state;
    const host = server ? new URL(server).host : null;
    const sessions: MenuItemConstructorOptions[] = needsYou.sessions.slice(0, 10).map((session) => ({
      label: `${session.name.slice(0, 60)}${session.asks ? ` — ${session.asks.text.slice(0, 50)}` : ""}`,
      click: () => this.actions.openSession(session.id),
    }));
    const template: MenuItemConstructorOptions[] = [
      ...this.clientItems("worker", "Worker"),
      ...this.clientItems("browser", "Browser"),
      { type: "separator" },
      needsYou.count > 0
        ? { label: `Needs you (${needsYou.count})`, submenu: sessions.length ? sessions : [{ label: "Open the app to see them", click: () => this.actions.showWindow() }] }
        : { label: "Needs you (0)", enabled: false },
      { type: "separator" },
      { label: "New Chat", enabled: this.state.signedIn, click: () => this.actions.newChat() },
      { label: "Open Otti Desktop", click: () => this.actions.showWindow() },
      ...(host ? [{ label: `Open ${host} in browser`, click: () => this.actions.openServerInBrowser() }] : []),
      ...(update
        ? [
            { type: "separator" as const },
            update.ready
              ? { label: `Restart to Update (${update.version})`, click: () => this.actions.installUpdate() }
              : { label: `Download Otti Desktop ${update.version}…`, click: () => this.actions.openUpdate() },
          ]
        : []),
      { type: "separator" },
      { label: "Quit Otti Desktop", click: () => this.actions.quit() },
    ];
    tray.setContextMenu(Menu.buildFromTemplate(template));
    const count = needsYou.count;
    tray.setToolTip(count > 0 ? `Otti Desktop — ${count} need${count === 1 ? "s" : ""} you` : "Otti Desktop");
    const shown = this.state.badge ? count : 0;
    if (process.platform === "darwin") tray.setTitle(shown > 0 ? String(shown) : "", { fontType: "monospacedDigit" });
    const badge = shown > 0;
    if (badge !== this.badge) {
      this.badge = badge;
      tray.setImage(trayImage(badge));
    }
    if (process.platform === "darwin" || process.platform === "linux") app.setBadgeCount(shown);
  }
}
