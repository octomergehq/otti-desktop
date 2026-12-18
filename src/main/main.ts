import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, Notification, powerMonitor, session, shell, type MenuItemConstructorOptions } from "electron";
import {
  BRIDGE_VERSION,
  type AppSettings,
  type DesktopCapability,
  type DesktopEvent,
  type DesktopInfo,
  type LocalClientKind,
  type MenuItem,
  type NotificationRequest,
  type ServerAccount,
  type UiSource,
  type UpdateStatus,
} from "../shared/bridge";
import { AccountService } from "./auth";
import { APP_SCHEME, appPath, appVersion, BUILD, isDevelopment, isOfficial, UPDATE_FEED } from "./build-info";
import { ChangeFeed, type NeedsYouSession } from "./feed";
import { describeError, normalizeServerOrigin } from "./http";
import { chooseEditorApplication, editorSettings, openFolderInEditor, revealPath } from "./local-folders";
import { log } from "./log";
import { installAppMenu } from "./menu";
import { registerAppScheme, serveShellPage, shellDirectory } from "./protocol";
import { fetchBootstrap, resolveClientRelease, type DesktopBootstrap } from "./server-info";
import { settings, updateSettings } from "./settings";
import { Supervisor } from "./supervisor";
import { AppTray, assetsDirectory } from "./tray";
import { parseUiHostSource, UiHost } from "./ui-host";
import { installUiSession } from "./ui-session";
import { acceptedDownloadUrl, Updates } from "./updates";
import { externalUrl, MainWindow, shellTarget, type UiTarget } from "./window";

const CAPABILITIES: DesktopCapability[] = [
  "local-clients",
  "context-menu",
  "notifications",
  "local-files",
  "app-settings",
  "updates",
  "update-install",
  "editor",
  ...(isOfficial ? [] : (["ui-source"] as const)),
];
const CLIENT_KINDS = new Set<LocalClientKind>(["worker", "browser", "connect"]);

registerAppScheme();

// Development runs keep their own profile, so they never share state with an installed app.
if (isDevelopment) app.setPath("userData", path.join(app.getPath("appData"), "Otti Desktop (development)"));

/** Started at login: only the tray, no window. */
const startHidden = () => process.argv.includes("--hidden") || (process.platform === "darwin" && app.getLoginItemSettings().wasOpenedAtLogin === true);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  void main();
}

async function main() {
  const account = new AccountService();
  const feed = new ChangeFeed(account);
  let bootstrap: DesktopBootstrap | null = null;
  const supervisor = new Supervisor(
    account,
    async (origin, token) => {
      // The release moves with the server's deploys: read it anew, and keep the last answer when it is out of reach.
      const fresh = await fetchBootstrap(origin, token);
      if (fresh && origin === account.server) bootstrap = fresh;
      return resolveClientRelease(origin, token, fresh ?? (origin === account.server ? bootstrap : null));
    },
    async (message, detail) => {
      const options = { type: "question" as const, buttons: ["Allow", "Cancel"], defaultId: 1, cancelId: 1, noLink: true, title: "Otti Desktop", message, detail };
      const window = mainWindow.window && !mainWindow.window.isDestroyed() ? mainWindow.window : null;
      if (window) mainWindow.show();
      const answer = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
      return answer.response === 0;
    },
  );
  const updates = new Updates();
  let pendingNavigation: DesktopEvent | null = null;
  // A fork's UI (builds from source): served on this computer, its API requests passed to the connected server.
  const uiHost = new UiHost(() => {
    const origin = account.server;
    return origin ? { origin, token: account.token(origin) } : null;
  });

  const preload = appPath("dist", "preload", "preload.cjs");
  const iconFile = path.join(assetsDirectory(), "icons", "icon.png");
  const mainWindow = new MainWindow(preload, fs.existsSync(iconFile) ? iconFile : undefined, () => {
    if (settings().trayHintShown) return;
    updateSettings((current) => {
      current.trayHintShown = true;
    });
    notify({ title: "Otti Desktop is still running", body: "It stays in the tray (menu bar on macOS) so your worker, browser and notifications keep going. Quit it from the tray's menu." });
  });
  const tray = new AppTray({
    startClient: (kind) => void supervisor.start(kind, {}, true),
    stopClient: (kind) => void supervisor.stop(kind),
    openSession: (sessionId) => navigate({ view: "session", sessionId }),
    newChat: () => navigate({ view: "new-chat" }),
    showWindow: () => mainWindow.show(),
    openServerInBrowser: () => {
      const url = externalUrl(bootstrap?.server.webOrigin ?? account.server ?? "");
      if (url) void shell.openExternal(url);
    },
    openUpdate: () => {
      const download = updates.status().downloadUrl;
      const url = download ? externalUrl(download) : null;
      if (url) void shell.openExternal(url);
    },
    installUpdate: () => void installUpdate().catch((error) => log.warn("Can't install the update:", describeError(error))),
    quit: () => app.quit(),
  });

  /** What the main window shows: the connected server's web app (official builds always), or a fork's UI from the
   * settings (builds from source). */
  async function chooseUi(): Promise<UiTarget> {
    const server = settings().server;
    const chosen = settings().ui;
    if (!isOfficial && chosen.source === "local") {
      const source = parseUiHostSource(chosen.local);
      if (!source)
        return shellTarget({ state: "local", detail: "The local UI in Settings can't be used: it must be a folder with index.html, an http://localhost address, or a server's https:// address." });
      try {
        const origin = await uiHost.start(source);
        return { kind: "local", url: `${origin}/`, origin, notice: null };
      } catch (error) {
        return shellTarget({ state: "local", detail: `The local UI couldn't be served: ${describeError(error)}` });
      }
    }
    uiHost.stop();
    return { kind: "server", url: `${server}/`, origin: server, notice: null };
  }

  /** The page of the UI the server picker replaced, to show again when the person keeps the server (Cancel). */
  let pickerReturnUrl: string | null = null;

  /** Chooses the UI again (a new server, new settings, a retry) and loads it when it changed (always with `force`).
   * `returnTo` is a page of that UI to show instead of its start, when it is on the chosen UI's own origin. */
  async function reloadUi(force = false, returnTo: string | null = null): Promise<void> {
    let next = await chooseUi();
    if (returnTo && next.kind !== "shell" && sameOrigin(returnTo, next.origin)) next = { ...next, url: returnTo };
    if (!force && next.url === mainWindow.target.url) return;
    await mainWindow.load(next);
  }

  /** The server picker: the shell page's, which lists the servers this computer used (a server's web app sees only its
   * own). The app menu's Change Server… opens it, and so does the web app (`chooseServer`: a long press on the sign-in's
   * logo, Settings → This computer). The UI showing loses the bridge and the sign-in first; keeping the server shows
   * it again. */
  async function showServerPicker(): Promise<void> {
    mainWindow.show();
    if (mainWindow.showsShell("choose")) return;
    if (mainWindow.target.kind !== "shell") {
      // Cancel shows this page again, rather than the UI's start.
      const current = mainWindow.window && !mainWindow.window.isDestroyed() ? mainWindow.window.webContents.getURL() : "";
      pickerReturnUrl = current && sameOrigin(current, mainWindow.target.origin) ? current : null;
      mainWindow.dropTrust();
    }
    await mainWindow.load(shellTarget({ state: "choose", server: account.server ?? "" }));
  }

  function sameOrigin(url: string, origin: string): boolean {
    try {
      return new URL(url).origin === new URL(origin).origin;
    } catch {
      return false;
    }
  }

  // While the server can't be reached, the app tries again, waiting longer each time (at most five minutes).
  let unreachableTimer: NodeJS.Timeout | null = null;
  let unreachableDelayMs = 15_000;
  function retryWhileUnreachable() {
    if (unreachableTimer) return;
    unreachableTimer = setTimeout(() => {
      unreachableTimer = null;
      if (!mainWindow.showsShell("unreachable")) {
        unreachableDelayMs = 15_000;
        return;
      }
      unreachableDelayMs = Math.min(unreachableDelayMs * 2, 300_000);
      void reloadUi(true).then(() => retryWhileUnreachable());
    }, unreachableDelayMs);
  }

  function send(event: DesktopEvent) {
    mainWindow.send(event);
  }

  function navigate(to: Extract<DesktopEvent, { type: "navigate" }>["to"]) {
    const event: DesktopEvent = { type: "navigate", to };
    mainWindow.show();
    // The UI may still be loading (the window was closed): deliver once it has.
    pendingNavigation = event;
    mainWindow.whenLoaded(() => {
      if (pendingNavigation === event) {
        pendingNavigation = null;
        send(event);
      }
    });
  }

  const notifications = new Map<string, Notification>();
  function notify(request: NotificationRequest, onClick?: () => void) {
    if (!Notification.isSupported()) {
      log.info(`Notifications aren't supported here; skipped "${String(request.title).slice(0, 80)}"`);
      return;
    }
    log.info(`Notification: ${String(request.title).slice(0, 80)}`);
    const notification = new Notification({
      title: String(request.title).slice(0, 200),
      body: String(request.body).slice(0, 500),
      ...(process.platform === "linux" && fs.existsSync(iconFile) ? { icon: nativeImage.createFromPath(iconFile) } : {}),
    });
    if (onClick) notification.on("click", onClick);
    else if (request.sessionId) {
      const sessionId = request.sessionId;
      notification.on("click", () => navigate({ view: "session", sessionId }));
    } else notification.on("click", () => mainWindow.show());
    if (request.tag) {
      const tag = String(request.tag).slice(0, 200);
      notifications.get(tag)?.close();
      notifications.set(tag, notification);
      notification.on("close", () => notifications.get(tag) === notification && notifications.delete(tag));
    }
    notification.show();
  }

  function setBadge(count: number) {
    const value = settings().badge ? Math.max(0, Math.min(9999, Math.floor(count) || 0)) : 0;
    if (process.platform === "darwin" || process.platform === "linux") app.setBadgeCount(value);
    if (process.platform === "win32" && mainWindow.window && !mainWindow.window.isDestroyed()) {
      const overlay = path.join(assetsDirectory(), "tray", "badge-overlay.png");
      mainWindow.window.setOverlayIcon(value > 0 && fs.existsSync(overlay) ? nativeImage.createFromPath(overlay) : null, value > 0 ? `${value} need you` : "");
    }
  }

  function info(): DesktopInfo {
    return {
      bridgeVersion: BRIDGE_VERSION,
      capabilities: CAPABILITIES,
      appVersion: appVersion(),
      build: BUILD,
      platform: process.platform as DesktopInfo["platform"],
      arch: process.arch,
      ui: { kind: mainWindow.target.kind, notice: mainWindow.target.notice },
      updates: UPDATE_FEED !== null,
      hostname: os.hostname(),
    };
  }

  function appSettings(): AppSettings {
    const current = settings();
    return {
      openAtLogin: current.openAtLogin,
      openAtLoginSupported: openAtLoginSupported(),
      notifyQuestions: current.notifyQuestions,
      badge: current.badge,
      clientConsent: Object.entries(current.clientConsent).map(([server, given]) => ({ server, registry: given.registry, packages: given.packages })),
      editor: editorSettings(current.editor),
    };
  }

  /** The account as the UI showing may see it: a server's own web app doesn't learn which other servers this computer uses. */
  function visibleAccount(value: ServerAccount): ServerAccount {
    return mainWindow.target.kind === "server" ? { ...value, recentServers: value.baseUrl ? [value.baseUrl] : [] } : value;
  }

  /** The app settings as the UI showing may see them: a server's own web app only its own server's permission. */
  function visibleAppSettings(): AppSettings {
    const all = appSettings();
    return mainWindow.target.kind === "server" ? { ...all, clientConsent: all.clientConsent.filter((entry) => entry.server === account.server) } : all;
  }

  /** Reads what the server says once signed in: the client release and the newest app version. */
  async function loadBootstrap() {
    const origin = account.server;
    const token = account.token(origin);
    if (!origin || !token) return;
    bootstrap = await fetchBootstrap(origin, token);
    // Until the update feed answers, the server's word on the newest version. Its download opens only
    // from the server's own origins or the official releases' folder, never from a host it merely names.
    if (UPDATE_FEED && bootstrap)
      updates.serverSays(bootstrap.desktop.latestAppVersion, acceptedDownloadUrl(bootstrap.desktop.downloadUrl, [origin, bootstrap.server.webOrigin]));
    void supervisor.currentRelease(true);
  }

  /** The tray's update item: a downloaded version to restart into, or one to download by hand. */
  function trayUpdate(status: UpdateStatus): { version: string; ready: boolean } | null {
    if (status.state === "ready" && status.ready) return { version: status.ready, ready: true };
    if (status.available && status.latest && status.downloadUrl && (status.mode !== "automatic" || status.state === "error")) return { version: status.latest, ready: false };
    return null;
  }
  updates.on("status", (status) => {
    send({ type: "update", update: status });
    tray.update({ update: trayUpdate(status) });
  });
  // Each version is announced once: when it is ready to install, or when it is to be downloaded by hand.
  const announceUpdate = (version: string, ready: boolean) => {
    if (settings().updateNotified === version) return;
    updateSettings((current) => {
      current.updateNotified = version;
    });
    notify(
      ready
        ? { title: `Otti Desktop ${version} is ready`, body: "Restart to update: from the tray's menu, or in Settings → This computer." }
        : { title: `Otti Desktop ${version} is available`, body: "Download it from Settings → This computer, or from the tray's menu." },
      () => navigate({ view: "settings", section: "about" }),
    );
  };
  updates.on("ready", (version) => announceUpdate(version, true));
  updates.on("available", (version) => announceUpdate(version, false));

  async function signedInChanged() {
    const current = account.account();
    tray.update({ server: account.server, signedIn: current.signedIn });
    // This computer's workers, as the server lists them for this sign-in, and what holds the app's worker's state.
    void supervisor.checkThisComputer(true);
    if (current.signedIn) {
      feed.restart();
      await loadBootstrap();
      void supervisor.autoStart();
    } else {
      feed.stop();
      bootstrap = null;
      setBadge(0);
      tray.update({ needsYou: { count: 0, sessions: [] } });
    }
  }

  // Events from the services, to the UI, the tray and the badge.
  let wasSignedIn = false;
  let signedInFlips = 0;
  account.on("account", (value) => {
    send({ type: "account", account: visibleAccount(value) });
    tray.update({ server: value.baseUrl || null, signedIn: value.signedIn });
    if (value.signedIn !== wasSignedIn) {
      wasSignedIn = value.signedIn;
      signedInFlips += 1;
      void signedInChanged();
    }
    // The server answers again: show its web app instead of the page that says it can't be reached.
    if (!value.problem && value.signedIn && mainWindow.showsShell("unreachable")) void reloadUi(true);
  });
  account.on("sign-in", (signIn) => {
    send({ type: "sign-in", signIn: signIn.state === "approved" ? { ...signIn, account: visibleAccount(signIn.account) } : signIn });
    if (signIn.state === "approved") mainWindow.show();
  });
  let unauthorizedTimer: NodeJS.Timeout | null = null;
  account.on("unauthorized", () => {
    if (unauthorizedTimer) return;
    unauthorizedTimer = setTimeout(() => {
      unauthorizedTimer = null;
      void account.refresh();
    }, 2_000);
  });
  // The main process's own change feed: the tray, the badge and the notifications work while the window is closed.
  feed.on("needs-you", (needsYou) => {
    setBadge(needsYou.count);
    tray.update({ needsYou });
  });
  feed.on("asked", (asked: NeedsYouSession) => {
    if (!settings().notifyQuestions || (mainWindow.isShown() && mainWindow.window?.isFocused())) return;
    notify({ title: asked.name, body: asked.asks ? `Asks: ${asked.asks.text}` : "Needs you", sessionId: asked.id, tag: `asks:${asked.id}` });
  });
  supervisor.on("clients", (clients) => {
    send({ type: "clients", clients });
    tray.update({ clients });
  });

  // The bridge: one IPC channel, accepted only from the main frame of an app window showing the trusted UI.
  const methods: Record<string, (...args: never[]) => unknown> = {
    info: () => info(),
    account: () => visibleAccount(account.account()),
    setServer: async (baseUrl: string) => {
      const origin = normalizeServerOrigin(String(baseUrl));
      const previous = account.server;
      if (origin === previous) {
        // The same server again: from the shell page, a retry, or the picker's Cancel, which shows the page it replaced.
        if (mainWindow.target.kind === "shell") {
          const returnTo = mainWindow.showsShell("choose") ? pickerReturnUrl : null;
          pickerReturnUrl = null;
          setTimeout(() => void reloadUi(true, returnTo), 50);
        }
        return visibleAccount(await account.refresh());
      }
      pickerReturnUrl = null;
      // A UI loses the bridge and the sign-in before the switch: it never acts with another server's sign-in.
      const fromUi = mainWindow.target.kind !== "shell";
      if (fromUi) mainWindow.dropTrust();
      await supervisor.serverChanged(origin);
      feed.stop();
      bootstrap = null;
      const flipsBefore = signedInFlips;
      const value = await account.setServer(origin);
      tray.update({ server: origin });
      // Signed in on both servers: nothing flipped, so restart the feed and the clients' release here.
      if (signedInFlips === flipsBefore) void signedInChanged();
      // The window shows the new server's web app (the settings name it now).
      setTimeout(() => void reloadUi(true), 50);
      // The page that asked is about to be replaced and no longer trusted: it learns nothing of the other server's sign-in.
      if (fromUi) return { baseUrl: origin, signedIn: false, user: null, scopes: [], canRunWorker: false, credentialFile: null, recentServers: [], problem: null } satisfies ServerAccount;
      return visibleAccount(value);
    },
    signIn: async () => {
      const state = await account.signIn();
      return state.state === "approved" ? { ...state, account: visibleAccount(state.account) } : state;
    },
    chooseServer: () => showServerPicker(),
    cancelSignIn: () => account.cancelSignIn(),
    signOut: async () => {
      const origin = account.server;
      if (origin && account.token(origin)) {
        const window = mainWindow.window && !mainWindow.window.isDestroyed() ? mainWindow.window : null;
        const options = {
          type: "warning" as const,
          buttons: ["Sign Out", "Cancel"],
          defaultId: 1,
          cancelId: 1,
          noLink: true,
          title: "Otti Desktop",
          // A short heading (Windows cuts a long one off); the details name the server.
          message: "Sign out on this computer?",
          detail: account.isApiKey(origin)
            ? `This computer forgets its API key for ${new URL(origin).host}, and otti, otti-worker and otti-browser here, which share it, are signed out too. The key stays valid wherever else you use it: revoke it in Settings → CLI & API if you want it gone everywhere. The worker and browser the app started stop.`
            : `This signs out of ${new URL(origin).host}: the sign-in is revoked, and otti, otti-worker and otti-browser on this computer, which share it, are signed out too. The worker and browser the app started stop.`,
        };
        const answer = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
        if (answer.response !== 0) return visibleAccount(account.account());
      }
      await supervisor.stopAll();
      return visibleAccount(await account.signOut(origin));
    },
    // The statuses, and a new look at this computer's workers (an event follows).
    clients: () => supervisor.statusesChecked(),
    startClient: async (kind: LocalClientKind, options?: { label?: string }) => {
      if (!CLIENT_KINDS.has(kind)) throw new Error("Unknown client.");
      const start = options && typeof options === "object" && typeof options.label === "string" ? { label: options.label } : {};
      // While another process holds the app's worker's state, a start answers with it (external) and why.
      const refused = await supervisor.refusal(kind, start);
      if (refused) return refused;
      // Answers at once ("installing", or why it can't start); "clients" events follow the rest.
      supervisor.start(kind, start, false, kind === "worker").catch((error) => log.error(`Starting the ${kind} failed:`, error));
      return supervisor.status(kind);
    },
    stopClient: (kind: LocalClientKind) => {
      if (!CLIENT_KINDS.has(kind)) throw new Error("Unknown client.");
      return supervisor.stop(kind);
    },
    setClientAutoStart: (kind: LocalClientKind, autoStart: boolean) => {
      if (!CLIENT_KINDS.has(kind)) throw new Error("Unknown client.");
      return supervisor.setAutoStart(kind, autoStart === true);
    },
    clientLog: (kind: LocalClientKind) => {
      if (!CLIENT_KINDS.has(kind)) throw new Error("Unknown client.");
      return supervisor.clientLog(kind);
    },
    openExternal: async (url: string) => {
      const external = externalUrl(String(url));
      if (!external) throw new Error("Only http(s) links open in the browser.");
      await shell.openExternal(external);
    },
    openWeb: async (webPath: string) => {
      const origin = externalUrl(bootstrap?.server.webOrigin ?? account.server ?? "");
      if (!origin) throw new Error("No server is chosen.");
      const value = String(webPath);
      if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\")) throw new Error("Invalid path.");
      const url = new URL(value, origin);
      if (url.origin !== new URL(origin).origin || !externalUrl(url.toString())) throw new Error("Invalid path.");
      await shell.openExternal(url.toString());
    },
    contextMenu: (items: MenuItem[]) => popupMenu(items),
    notify: (request: NotificationRequest) => notify(request),
    copyText: (text: string) => clipboard.writeText(String(text)),
    // Reveals a local file in its folder, or a folder of a WSL worker's workspace. Opening files is not offered: a page
    // could make the app run one.
    openPath: async (target: string) => revealPath(String(target), supervisor.workspaces()),
    // Opens a folder of a workspace on this computer in the editor the person chose (VS Code unless they chose another).
    openInEditor: (target: string) => openFolderInEditor(String(target), supervisor.workspaces(), settings().editor),
    // The application that opens folders is chosen only in the app's own dialog: a page never names a program.
    chooseEditor: async () => {
      const window = mainWindow.window && !mainWindow.window.isDestroyed() ? mainWindow.window : null;
      const chosen = await chooseEditorApplication(window);
      if (!chosen) return visibleAppSettings();
      log.info(`Folders open with ${chosen.name} (${chosen.path}).`);
      updateSettings((current) => {
        // The same application again keeps the name the person gave it.
        const name = current.editor.application?.path === chosen.path ? current.editor.application.name : chosen.name;
        current.editor = { use: "application", application: { name, path: chosen.path } };
      });
      const next = visibleAppSettings();
      send({ type: "app-settings", settings: next });
      return next;
    },
    uiSource: (): UiSource => (isOfficial ? { source: "server", local: null } : settings().ui),
    setUiSource: async (value: UiSource) => {
      // Official builds show the server's web app; a local UI is for builds from source.
      if (isOfficial) throw new Error("This build shows the server's web app; a local UI needs a build from source.");
      const source = value?.source === "local" ? "local" : "server";
      const local = typeof value?.local === "string" && value.local.trim() ? value.local.trim() : null;
      if (source === "local" && !parseUiHostSource(local))
        throw new Error("A local UI is a folder with index.html (its full path), an http://localhost address, or a server's https:// address.");
      updateSettings((current) => {
        current.ui = { source, local };
      });
      setTimeout(() => void reloadUi(true), 50);
      return settings().ui;
    },
    appSettings: () => visibleAppSettings(),
    setAppSettings: (value: { openAtLogin?: boolean; notifyQuestions?: boolean; badge?: boolean; editor?: unknown; editorName?: unknown }) => {
      if (typeof value?.openAtLogin === "boolean") setOpenAtLogin(value.openAtLogin);
      if (typeof value?.notifyQuestions === "boolean" || typeof value?.badge === "boolean")
        updateSettings((current) => {
          if (typeof value.notifyQuestions === "boolean") current.notifyQuestions = value.notifyQuestions;
          if (typeof value.badge === "boolean") current.badge = value.badge;
        });
      // VS Code, or the application chosen before in the app's dialog (never a program the page names).
      if (value?.editor === "vscode" || value?.editor === "application") {
        const use = value.editor;
        if (use === "application" && !settings().editor.application) throw new Error("Choose the application first.");
        updateSettings((current) => {
          current.editor = { ...current.editor, use };
        });
      }
      if (value?.editorName !== undefined) {
        const name = typeof value.editorName === "string" ? value.editorName.trim() : "";
        if (!name || name.length > 60 || /[\u0000-\u001f\u007f]/.test(name)) throw new Error("A name of 1 to 60 characters.");
        if (!settings().editor.application) throw new Error("Choose the application first.");
        updateSettings((current) => {
          if (current.editor.application) current.editor = { ...current.editor, application: { ...current.editor.application, name } };
        });
      }
      if (typeof value?.badge === "boolean") {
        tray.update({ badge: value.badge });
        setBadge(feed.needsYou().count);
      }
      const next = visibleAppSettings();
      send({ type: "app-settings", settings: next });
      return next;
    },
    revokeClientConsent: async (server: string) => {
      // A server's own web app withdraws only its own server's permission; the others any.
      if (mainWindow.target.kind === "server" && String(server) !== account.server) throw new Error("This page can only change its own server's permission.");
      await supervisor.revokeConsent(String(server));
      const next = visibleAppSettings();
      send({ type: "app-settings", settings: next });
      return next;
    },
    updateStatus: () => updates.status(),
    checkForUpdates: () => updates.checkNow(),
    installUpdate: () => installUpdate(),
  };

  ipcMain.handle("otti:invoke", async (event, method: unknown, args: unknown) => {
    if (!mainWindow.isTrustedFrame(event.senderFrame)) {
      log.warn(`Refused a bridge call from ${event.senderFrame?.url ?? "an unknown frame"}`);
      throw new Error("This page may not use Otti Desktop's bridge.");
    }
    if (typeof method !== "string" || !Object.hasOwn(methods, method)) throw new Error("Unknown bridge call.");
    if (event.sender === mainWindow.window?.webContents) mainWindow.markAlive();
    const handler = methods[method] as (...values: unknown[]) => unknown;
    return handler(...(Array.isArray(args) ? args : []));
  });

  let menuOpen: { resolve: (id: string | null) => void } | null = null;
  function popupMenu(items: MenuItem[]): Promise<string | null> {
    return new Promise((resolve) => {
      menuOpen?.resolve(null);
      let chosen: string | null = null;
      let count = 0;
      const build = (list: MenuItem[], depth: number): MenuItemConstructorOptions[] =>
        (Array.isArray(list) ? list : []).slice(0, 100).flatMap((item): MenuItemConstructorOptions[] => {
          if (++count > 300 || !item || typeof item !== "object") return [];
          if (item.type === "separator") return [{ type: "separator" }];
          if (item.type === "submenu") return depth < 4 ? [{ label: String(item.label).slice(0, 200), submenu: build(item.items, depth + 1) }] : [];
          const id = String(item.id);
          if (item.type === "checkbox")
            return [{ type: "checkbox", label: String(item.label).slice(0, 200), checked: item.checked === true, enabled: item.enabled !== false, click: () => (chosen = id) }];
          return [
            {
              label: String(item.label).slice(0, 200),
              enabled: item.enabled !== false,
              ...(typeof item.accelerator === "string" ? { accelerator: item.accelerator, registerAccelerator: false } : {}),
              click: () => (chosen = id),
            },
          ];
        });
      const menu = Menu.buildFromTemplate(build(items, 0));
      const pending = { resolve };
      menuOpen = pending;
      const window = BrowserWindow.getFocusedWindow() ?? (mainWindow.window && !mainWindow.window.isDestroyed() ? mainWindow.window : undefined);
      menu.popup({
        ...(window ? { window } : {}),
        callback: () => {
          // A click may arrive just after the menu closes.
          setTimeout(() => {
            if (menuOpen === pending) menuOpen = null;
            resolve(chosen);
          }, 50);
        },
      });
    });
  }

  function openAtLoginSupported(): boolean {
    if (process.platform === "darwin" || process.platform === "win32") return app.isPackaged;
    return process.platform === "linux" && (!!process.env.APPIMAGE || app.isPackaged);
  }

  function setOpenAtLogin(enabled: boolean) {
    updateSettings((current) => {
      current.openAtLogin = enabled;
    });
    if (!openAtLoginSupported()) return;
    if (process.platform === "linux") {
      // Linux desktops start what ~/.config/autostart names.
      const file = path.join(app.getPath("home"), ".config", "autostart", "otti-desktop.desktop");
      if (enabled) {
        const executable = process.env.APPIMAGE || process.execPath;
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, `[Desktop Entry]\nType=Application\nName=Otti Desktop\nExec="${desktopEntryQuoted(executable)}" --hidden\nX-GNOME-Autostart-enabled=true\n`);
      } else fs.rmSync(file, { force: true });
      return;
    }
    app.setLoginItemSettings({ openAtLogin: enabled, args: ["--hidden"] });
  }

  function handleDeepLink(url: string) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return;
    }
    if (parsed.protocol !== `${APP_SCHEME}:`) return;
    const parts = parsed.pathname.split("/").filter(Boolean);
    if (parsed.host === "session" && parts[0] && /^[A-Za-z0-9_-]{1,200}$/.test(parts[0])) navigate({ view: "session", sessionId: parts[0] });
    else if (parsed.host === "new-chat") navigate({ view: "new-chat" });
    else if (parsed.host === "settings") navigate(parts[0] === "about" ? { view: "settings", section: "about" } : { view: "settings" });
    else mainWindow.show();
  }

  app.on("second-instance", (_event, argv) => {
    const link = argv.find((value) => value.startsWith(`${APP_SCHEME}://`));
    if (link) handleDeepLink(link);
    else mainWindow.show();
  });
  app.on("open-url", (event, url) => {
    event.preventDefault();
    if (app.isReady()) handleDeepLink(url);
    else app.once("ready", () => handleDeepLink(url));
  });
  if (app.isPackaged) app.setAsDefaultProtocolClient(APP_SCHEME);
  if (process.platform === "win32") app.setAppUserModelId("dev.octomerge.desktop");

  // Quitting stops the clients the app started, then quits.
  let stoppedClients = false;
  // A logout or shutdown is never held up: the clients get the system's own stop.
  let systemEnding = false;
  /** Restart to update: the clients stop first (as on quitting), then the app restarts into the new version. */
  async function installUpdate() {
    await updates.install(async () => {
      log.info("Stopping the clients before restarting to update…");
      await Promise.race([supervisor.stopAll(), new Promise((resolve) => setTimeout(resolve, 25_000))]);
      stoppedClients = true;
      // The window closes for real now, instead of hiding in the tray.
      mainWindow.quitting = true;
    });
  }
  app.on("before-quit", (event) => {
    mainWindow.quitting = true;
    uiHost.stop();
    if (stoppedClients || systemEnding || supervisor.running().length === 0) return;
    event.preventDefault();
    log.info("Stopping the clients before quitting…");
    void Promise.race([supervisor.stopAll(), new Promise((resolve) => setTimeout(resolve, 25_000))]).finally(() => {
      stoppedClients = true;
      app.quit();
    });
  });
  // The app keeps running in the tray when its window closes.
  app.on("window-all-closed", () => undefined);
  app.on("activate", () => mainWindow.show());
  process.on("uncaughtException", (error) => log.error("Uncaught exception:", error));
  process.on("unhandledRejection", (error) => log.error("Unhandled rejection:", error));

  await app.whenReady();
  log.info(`Otti Desktop ${appVersion()} (${BUILD}) on ${process.platform} ${process.arch}, Electron ${process.versions.electron}`);
  void loadLoginShellPath();

  // The default session shows nothing: every permission it might be asked for is refused.
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  session.defaultSession.setDevicePermissionHandler(() => false);
  // The windows' session: the sign-in on the trusted page's API requests, no cookies, downloads, permissions.
  const ui = installUiSession({
    trust: {
      server: () => (mainWindow.target.kind === "server" ? mainWindow.target.origin : null),
      uiHost: () => (mainWindow.target.kind === "local" && uiHost.origin ? { origin: uiHost.origin, key: uiHost.key } : null),
      isTrustedFrame: (frame) => mainWindow.isTrustedFrame(frame),
      isUiNavigation: (frame, url, resourceType) => mainWindow.isUiNavigation(frame, url, resourceType),
      isAppContents: (contents) => mainWindow.isAppContents(contents),
      isTrustedPage: (contents, url, isMainFrame) => mainWindow.isTrustedPage(contents, url, isMainFrame),
    },
    token: (origin) => account.token(origin),
    unauthorized: () => account.emit("unauthorized"),
    notify: (title, body, onClick) => notify({ title, body }, onClick),
  });
  serveShellPage(ui);

  powerMonitor.on("shutdown", () => {
    systemEnding = true;
  });
  // After sleep the change feed's connection is gone and the sign-in may have changed.
  powerMonitor.on("resume", () => {
    void account.refresh().then((value) => value.signedIn && feed.restart());
  });

  const focusedContents = () => (BrowserWindow.getFocusedWindow() ?? mainWindow.window)?.webContents;
  installAppMenu({
    newChat: () => navigate({ view: "new-chat" }),
    settings: () => navigate({ view: "settings" }),
    changeServer: () => void showServerPicker(),
    find: () => send({ type: "command", command: "find" }),
    reload: () => {
      const contents = focusedContents();
      if (!contents || contents.isDestroyed()) return;
      // The shell page chooses again (a retry); the web app reloads the page it shows.
      if (contents === mainWindow.window?.webContents && mainWindow.target.kind === "shell") void reloadUi(true);
      else contents.reload();
    },
    back: () => {
      const history = focusedContents()?.navigationHistory;
      if (history?.canGoBack()) history.goBack();
    },
    forward: () => {
      const history = focusedContents()?.navigationHistory;
      if (history?.canGoForward()) history.goForward();
    },
    toggleDevTools: () => focusedContents()?.toggleDevTools(),
    quit: () => app.quit(),
  });

  mainWindow.target = await chooseUi();
  mainWindow.create(!startHidden());
  const keepRetrying = () => {
    if (mainWindow.showsShell("unreachable")) retryWhileUnreachable();
  };
  setInterval(keepRetrying, 5_000).unref();
  try {
    tray.create();
    log.info("The tray icon is shown.");
  } catch (error) {
    log.warn("The tray icon can't be shown here:", describeError(error));
  }
  if (settings().openAtLogin) setOpenAtLogin(true);
  const link = process.argv.find((value) => value.startsWith(`${APP_SCHEME}://`));
  if (link) handleDeepLink(link);

  tray.update({ server: account.server, clients: supervisor.statuses(), badge: settings().badge });
  await account.refresh();
  updates.start();
  if (isDevelopment) watchShellForReload(mainWindow);
}

/** A path inside an Exec line's double quotes (Desktop Entry spec): ", `, $ and \ escaped for the
 * quoting rule, then backslashes again for the string rule; % written as %%. */
function desktopEntryQuoted(value: string): string {
  return value.replace(/[\\"`$]/g, (character) => `\\\\${character === "\\" ? "\\\\" : character}`).replace(/%/g, "%%");
}

/**
 * Apps started from the Dock, Finder or a desktop launcher get a minimal PATH. The clients
 * need the person's own (Bun, Node.js, Git): read it from their login shell once.
 */
async function loadLoginShellPath(): Promise<void> {
  if (process.platform === "win32") return;
  const shellPath = process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/bash");
  const marker = "__OTTI_DESKTOP_PATH__";
  await new Promise<void>((resolve) => {
    let output = "";
    const child = spawn(shellPath, ["-ilc", `printf '${marker}%s${marker}' "$PATH"`], { stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, DISABLE_AUTO_UPDATE: "true" } });
    const timer = setTimeout(() => child.kill(), 5_000);
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.once("error", () => {
      clearTimeout(timer);
      resolve();
    });
    child.once("exit", () => {
      clearTimeout(timer);
      const found = output.split(marker)[1];
      if (found) {
        const merged = [...new Set([...found.split(path.delimiter), ...(process.env.PATH ?? "").split(path.delimiter)].filter(Boolean))];
        process.env.PATH = merged.join(path.delimiter);
      }
      resolve();
    });
  });
}

/** `bun run dev`: reload the shell page when its build changes. */
function watchShellForReload(mainWindow: MainWindow) {
  let timer: NodeJS.Timeout | null = null;
  try {
    fs.watch(shellDirectory(), { recursive: true }, () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        if (mainWindow.target.kind === "shell") mainWindow.window?.webContents.reloadIgnoringCache();
      }, 300);
    });
  } catch {
    // No watching on this platform: reload by hand.
  }
}
