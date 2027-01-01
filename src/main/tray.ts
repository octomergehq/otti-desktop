import path from "node:path";
import { app, Menu, nativeImage, Tray, type MenuItemConstructorOptions, type NativeImage } from "electron";
import { APP_NAME } from "../shared/app-name";
import type { LocalClientKind, LocalClientStatus } from "../shared/bridge";
import { appPath } from "./build-info";
import type { NeedsYou } from "./feed";
import { hostOf, serverLabel, serverMenuItems, type ServerChoice, type ServerMenuActions } from "./server-menu";

/** Where the app's icon stays while its window is closed, as people on this system call it. */
export const TRAY_NAME = process.platform === "darwin" ? "menu bar" : "tray";

export interface TrayActions extends ServerMenuActions {
  startClient(origin: string, kind: LocalClientKind): void;
  stopClient(origin: string, kind: LocalClientKind): void;
  /** Opens the page of the server's web app with this computer's clients. */
  showThisComputer(origin: string): void;
  /** Opens a chat of the server (showing that server first when the window shows another). */
  openSession(origin: string, sessionId: string): void;
  newChat(): void;
  showWindow(): void;
  openServerInBrowser(): void;
  /** Opens the newest version's download in the browser (an update installed by hand). */
  openUpdate(): void;
  /** Restarts into the downloaded version. */
  installUpdate(): void;
  /** Opens the macOS VM's setup window. */
  setUpMacosVm(): void;
  quit(): void;
}

/** A server's part of the tray's menu. */
export interface TrayServer {
  origin: string;
  /** Who is signed in there (their email). */
  user: string | null;
  signedIn: boolean;
  clients: LocalClientStatus[];
  needsYou: NeedsYou;
}

export interface TrayState {
  /** The server the window shows. */
  shown: TrayServer | null;
  /** The other servers the app keeps that are signed in: the clients it runs for them and what needs the person there. */
  others: TrayServer[];
  /** The Server menu's servers. */
  servers: ServerChoice[];
  /** A newer version: downloaded and ready to install, or to download by hand; null for none. */
  update: { version: string; ready: boolean } | null;
  /** Whether the icon shows the count (the app's badge setting). */
  badge: boolean;
  /** Whether this computer is kept from going to sleep by itself now, because agents work on it. */
  keptAwake: boolean;
  /** The macOS VM's setup item (what it says: Set Up a macOS VM…, or where a setup is); null where this computer
   * can't run macOS VMs. */
  macosVm: { label: string } | null;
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

/** A stopped client's words when its account's settings stopped it. */
const STOPPED_FROM_ACCOUNT_WORDS: Record<NonNullable<LocalClientStatus["stoppedFromAccount"]>, string> = {
  shutdown: "shut down from its settings",
  removal: "removed from your account",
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

/** The tray icon: the count of what needs the person, the local clients, and quick actions: first for the server the
 * window shows, then a submenu for each other server the app keeps, and the Server menu. */
export class AppTray {
  private tray: Tray | null = null;
  private state: TrayState = { shown: null, others: [], servers: [], update: null, badge: true, keptAwake: false, macosVm: null };
  private badge = false;

  constructor(private readonly actions: TrayActions) {}

  create(): void {
    if (this.tray) return;
    this.tray = new Tray(trayImage(false));
    this.tray.setToolTip(APP_NAME);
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

  private clientItems(server: TrayServer | null, kind: "worker" | "remote" | "browser"): MenuItemConstructorOptions[] {
    const title = kind.charAt(0).toUpperCase() + kind.slice(1);
    const status = server?.clients.find((client) => client.kind === kind);
    const state = status?.state ?? "not-installed";
    // The remote beside the worker is for those who use one: it has its place here once it was started in the window.
    if (kind === "remote" && state === "not-installed") return [];
    // Another process, started outside the app, holds the app's worker's state: the app neither starts a second copy
    // nor stops it.
    if (state === "external")
      return [{ label: `${status?.label ? `${title} ${status.label}` : `A ${kind}`} runs on this computer (started outside the app)`, enabled: false }];
    // A client whose process is up can be stopped, also while its start fails and its life vest retries.
    const running = state === "running" || state === "starting" || state === "installing" || (status?.pid ?? null) !== null;
    const words = state === "stopped" && status?.stoppedFromAccount ? STOPPED_FROM_ACCOUNT_WORDS[status.stoppedFromAccount] : STATE_WORDS[state];
    // Before the worker's first start the person can choose the folder for their projects, which the window shows.
    const folderFirst = status?.folder?.used === false;
    const label = `${title}: ${words}${status?.label && running ? ` (${status.label})` : ""}`;
    return [
      { label, enabled: false },
      running
        ? { label: `Stop ${kind}`, click: () => server && this.actions.stopClient(server.origin, kind) }
        : {
            label: `Start ${kind}${folderFirst ? "…" : ""}`,
            enabled: !!server?.signedIn && state !== "stopping" && state !== "unavailable",
            click: () => server && (folderFirst ? this.actions.showThisComputer(server.origin) : this.actions.startClient(server.origin, kind)),
          },
    ];
  }

  /** What needs the person at the server: its chats open there, showing that server first. */
  private needsYouItem(server: TrayServer | null): MenuItemConstructorOptions {
    const needsYou = server?.needsYou ?? { count: 0, sessions: [] };
    if (!server || needsYou.count === 0) return { label: "Needs you (0)", enabled: false };
    const sessions: MenuItemConstructorOptions[] = needsYou.sessions.slice(0, 10).map((session) => ({
      label: `${session.name.slice(0, 60)}${session.asks ? ` — ${session.asks.text.slice(0, 50)}` : ""}`,
      click: () => this.actions.openSession(server.origin, session.id),
    }));
    return { label: `Needs you (${needsYou.count})`, submenu: sessions.length ? sessions : [{ label: "Open the app to see them", click: () => this.actions.switchServer(server.origin) }] };
  }

  /** Another server the app keeps: Show switches the window to it; its clients and what needs the person there. */
  private otherServer(server: TrayServer): MenuItemConstructorOptions {
    const host = hostOf(server.origin);
    const count = server.needsYou.count;
    return {
      label: count > 0 ? `${host} — ${count} need${count === 1 ? "s" : ""} you` : host,
      submenu: [
        { label: `Show ${host}`, click: () => this.actions.switchServer(server.origin) },
        { type: "separator" },
        ...this.clientItems(server, "worker"),
        ...this.clientItems(server, "remote"),
        ...this.clientItems(server, "browser"),
        { type: "separator" },
        this.needsYouItem(server),
      ],
    };
  }

  /** What needs the person on every server the app keeps. */
  private count(): number {
    return (this.state.shown?.needsYou.count ?? 0) + this.state.others.reduce((sum, server) => sum + server.needsYou.count, 0);
  }

  private render(): void {
    const tray = this.tray;
    if (!tray || tray.isDestroyed()) return;
    const { shown, others, update, keptAwake, macosVm } = this.state;
    const host = shown ? hostOf(shown.origin) : null;
    const template: MenuItemConstructorOptions[] = [
      // With other servers below it, the first part names the server the window shows.
      ...(shown && others.length ? [{ label: serverLabel(shown), enabled: false }] : []),
      ...this.clientItems(shown, "worker"),
      ...this.clientItems(shown, "remote"),
      ...this.clientItems(shown, "browser"),
      ...(keptAwake ? [{ label: "Keeping this computer awake", enabled: false }] : []),
      { type: "separator" },
      this.needsYouItem(shown),
      ...(others.length ? [{ type: "separator" as const }, ...others.map((server) => this.otherServer(server))] : []),
      { type: "separator" },
      { label: "New Chat", enabled: !!shown?.signedIn, click: () => this.actions.newChat() },
      { label: `Open ${APP_NAME}`, click: () => this.actions.showWindow() },
      ...(host ? [{ label: `Open ${host} in browser`, click: () => this.actions.openServerInBrowser() }] : []),
      ...(macosVm ? [{ label: macosVm.label, click: () => this.actions.setUpMacosVm() }] : []),
      { label: "Server", submenu: serverMenuItems(this.state.servers, this.actions) },
      ...(update
        ? [
            { type: "separator" as const },
            update.ready
              ? { label: `Restart to Update (${update.version})`, click: () => this.actions.installUpdate() }
              : { label: `Download ${APP_NAME} ${update.version}…`, click: () => this.actions.openUpdate() },
          ]
        : []),
      { type: "separator" },
      { label: `Quit ${APP_NAME}`, click: () => this.actions.quit() },
    ];
    tray.setContextMenu(Menu.buildFromTemplate(template));
    const count = this.count();
    tray.setToolTip(count > 0 ? `${APP_NAME} — ${count} need${count === 1 ? "s" : ""} you` : APP_NAME);
    const counted = this.state.badge ? count : 0;
    if (process.platform === "darwin") tray.setTitle(counted > 0 ? String(counted) : "", { fontType: "monospacedDigit" });
    const badge = counted > 0;
    if (badge !== this.badge) {
      this.badge = badge;
      tray.setImage(trayImage(badge));
    }
    if (process.platform === "darwin" || process.platform === "linux") app.setBadgeCount(counted);
  }
}
