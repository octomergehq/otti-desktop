import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { app, BrowserWindow, clipboard, ipcMain, Menu, nativeImage, powerMonitor, session, shell, type MenuItemConstructorOptions, type NativeImage } from "electron";
import {
  BRIDGE_VERSION,
  type AppSettings,
  type ChatNotificationSettings,
  type DesktopCapability,
  type DesktopEvent,
  type DesktopInfo,
  type LocalClientKind,
  type MenuItem,
  type NotificationRequest,
  type ServerAccount,
  type SignInOptions,
  type UiSource,
  type UpdateStatus,
} from "../shared/bridge";
import { APP_NAME, CONNECT_NAME } from "../shared/app-name";
import { AccountService } from "./auth";
import { startAutoUpdate, windowInFront } from "./auto-update";
import { APP_SCHEME, appPath, appUserModelId, appVersion, BUILD, isDevelopment, isOfficial, UPDATE_FEED } from "./build-info";
import { ChatNotices, type ChatNotice, type ChatNoticeKind } from "./chat-notices";
import { ComputerAwake } from "./computer-awake";
import { dialogOpen, showMessageBox, showOpenDialog } from "./dialogs";
import { ChangeFeed } from "./feed";
import { describeError, normalizeServerOrigin } from "./http";
import { computerFolder, readAwakeSince } from "./keep-awake";
import { ABOUT_LINK, parseAppLink, sessionLink, SHOW_LINK, type SessionPlace } from "./links";
import { chooseEditorApplication, editorSettings, openFolderInEditor, revealPath } from "./local-folders";
import { log } from "./log";
import { loadLoginShellPath } from "./login-shell";
import { MacosVmSetup } from "./macos-vm";
import { MacosVmCli, macosVmSupported } from "./macos-vm-cli";
import { MacosVmWindow } from "./macos-vm-window";
import { MacosVms } from "./macos-vms";
import { installAppMenu, type MenuActions } from "./menu";
import { Notifications } from "./notifications";
import { followOpenAtLogin, HIDDEN_SWITCH, openAtLoginSupported, opensAtLogin, setOpenAtLogin } from "./open-at-login";
import { registerAppScheme, serveShellPage, shellDirectory } from "./protocol";
import { fetchBootstrap, resolveClientRelease, type DesktopBootstrap } from "./server-info";
import { hostOf, type ServerChoice } from "./server-menu";
import { chatNotificationChange, foldersInWsl, MAX_SERVERS, settings, updateSettings, withdrawConsent, type AfterRestart } from "./settings";
import { Supervisor, type Person } from "./supervisor";
import { isWorkerKind, WORKER_KINDS } from "./this-computer";
import { AppTray, assetsDirectory, TRAY_NAME, type TrayServer } from "./tray";
import { parseUiHostSource, UiHost } from "./ui-host";
import { installUiSession } from "./ui-session";
import { acceptedDownloadUrl, Updates } from "./updates";
import { externalUrl, MainWindow, shellTarget, type UiTarget } from "./window";
import { CHOOSES_WORKER_FOLDER, noteWorkerFolders } from "./worker-folder";
import { leaveWsl } from "./wsl-home";

const CAPABILITIES: DesktopCapability[] = [
  "local-clients",
  "context-menu",
  "notifications",
  "local-files",
  "app-settings",
  "updates",
  "update-install",
  "auto-update",
  "editor",
  "keep-awake",
  "chrome-when-needed",
  "chat-notifications",
  "local-remote",
  "start-at-sign-in",
  ...(CHOOSES_WORKER_FOLDER ? (["worker-folder"] as const) : []),
  ...(process.platform === "win32" ? (["wsl"] as const) : []),
  ...(macosVmSupported() ? (["macos-vms"] as const) : []),
  ...(isOfficial ? [] : (["ui-source"] as const)),
];
const CLIENT_KINDS = new Set<LocalClientKind>([...WORKER_KINDS, "browser", "connect"]);
/** The switch of each kind of notice that a server tells of (chat-notices.ts). */
const NOTICE_SWITCHES = { question: "questions", message: "messages", finished: "finished", attention: "attention" } as const satisfies Record<ChatNoticeKind, keyof ChatNotificationSettings>;
/** What a notification says before a notice's text. The rest say what they are themselves. */
const NOTICE_WORDS: Partial<Record<ChatNoticeKind, string>> = { question: "Asks: ", finished: "Finished: ", attention: "Stopped: " };

registerAppScheme();

// The app's data folder has a fixed name, not the app's own: a version with another name finds the settings, clients and
// logs of the one before it, and on macOS the `Octomerge` folder holds the macOS VMs. Development runs keep a folder of
// their own, so they never share state with an installed app.
if (isDevelopment || !app.commandLine.hasSwitch("user-data-dir"))
  app.setPath("userData", path.join(app.getPath("appData"), isDevelopment ? "Otti Desktop (development)" : "Otti Desktop"));

/** Started at login: only the tray, no window. */
const startHidden = () => process.argv.includes(HIDDEN_SWITCH) || (process.platform === "darwin" && app.getLoginItemSettings().wasOpenedAtLogin === true);

/** How the Windows uninstaller closes the app before it deletes it (assets/installer.nsh): this start tells the app that
 * runs to quit, waits for its end, and does nothing else. With the other switch it deletes the app's programs in WSL then,
 * which the uninstaller can't reach. */
const QUIT_SWITCH = "--quit";
const LEAVE_WSL_SWITCH = "--leave-wsl";
/** The clients have 25 s to stop (`before-quit`); an app that takes much longer hangs. */
const QUIT_TIMEOUT_MS = 40_000;
/** How long after a restart into an update the next start still puts back what it stopped. */
const RESTORE_WITHIN_MS = 24 * 60 * 60_000;

if (process.platform === "win32" && process.argv.includes(QUIT_SWITCH)) void quitTheOther();
else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  void main();
}

async function quitTheOther() {
  const deadline = performance.now() + QUIT_TIMEOUT_MS;
  // Each request that is refused passes this start's arguments on (`second-instance`). The lock is free once the app ended.
  while (!app.requestSingleInstanceLock() && performance.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 500));
  if (process.argv.includes(LEAVE_WSL_SWITCH)) await leaveWsl(foldersInWsl());
  app.exit();
}

/** A server the app keeps (or the one the window shows): the clients it runs for it, its change feed and what it tells of
 * the chats, which go on whichever server the window shows. */
interface ServerRuntime {
  origin: string;
  supervisor: Supervisor;
  feed: ChangeFeed;
  notices: ChatNotices;
  /** What the server said after sign-in (`GET /api/desktop/bootstrap`). */
  bootstrap: DesktopBootstrap | null;
  /** Whether it was signed in when its sign-in was last checked. */
  signedIn: boolean;
}

async function main() {
  /** Each server the app keeps, and the one the window shows. */
  const runtimes = new Map<string, ServerRuntime>();
  // A sign-in in the app asks for Octomerge Connect's as well, for the person to approve both on one page.
  const account = new AccountService({
    wanted: (origin) => runtimeOf(origin).supervisor.wantsConnectSignIn(),
    save: (origin, token) => runtimeOf(origin).supervisor.saveConnectSignIn(token),
    leftOut: (origin) => runtimeOf(origin).supervisor.leaveConnectOut(),
    end: (origin) => runtimeOf(origin).supervisor.endSignIns(),
  });
  /** What the person chose beside the button of the sign-in under way: whether their agents work on this computer. */
  let chosenAtSignIn: { origin: string; agentsWorkHere: boolean } | null = null;
  const updates = new Updates();
  let pendingNavigation: DesktopEvent | null = null;
  // A fork's UI (builds from source): served on this computer, its API requests passed to the connected server.
  const uiHost = new UiHost(() => {
    const origin = account.server;
    return origin ? { origin, token: account.token(origin) } : null;
  });

  const preload = appPath("dist", "preload", "preload.cjs");
  const iconFile = path.join(assetsDirectory(), "icons", "icon.png");
  // A Mac with Apple silicon runs macOS VMs: their setup (macos-vm.ts) and its window, and the ones there are
  // (macos-vms.ts), made once the app is ready.
  let macosVm: MacosVmSetup | null = null;
  let setupWindow: MacosVmWindow | null = null;
  let macosVms: MacosVms | null = null;
  const showMacosVmSetup = (vm: string | null = null) => setupWindow?.show(vm);
  let notificationIcon: NativeImage | null | undefined;
  // Every notification's click goes through `openLink`, however it arrives (see notifications.ts).
  const notifications = new Notifications({
    icon: () => (notificationIcon ??= process.platform === "linux" && fs.existsSync(iconFile) ? nativeImage.createFromPath(iconFile) : null),
    openLink: (link) => void openLink(link, "notification"),
  });
  const mainWindow = new MainWindow(preload, fs.existsSync(iconFile) ? iconFile : undefined, () => {
    if (settings().trayHintShown) return;
    updateSettings((current) => {
      current.trayHintShown = true;
    });
    notifications.show({
      title: `${APP_NAME} is still running`,
      body: `It stays in the ${TRAY_NAME}${opensAtLogin() ? ", and opens there when you log in" : ""}, so your worker, browser and notifications keep going. Quit it from its menu there.`,
      click: { link: SHOW_LINK },
    });
  });
  const tray = new AppTray({
    startClient: (origin, kind) => void runtimes.get(origin)?.supervisor.start(kind, {}, { person: true }),
    stopClient: (origin, kind) => void runtimes.get(origin)?.supervisor.stop(kind),
    showThisComputer: (origin) => void showServer(origin).then((shown) => shown && navigate({ view: "settings" })),
    openSession: (origin, sessionId) => void openSession(origin, sessionId),
    newChat: () => navigate({ view: "new-chat" }),
    showWindow: () => mainWindow.show(),
    openServerInBrowser: () => {
      const url = externalUrl(shownRuntime().bootstrap?.server.webOrigin ?? account.server ?? "");
      if (url) void shell.openExternal(url);
    },
    switchServer: (origin) => void showServer(origin),
    chooseServer: () => void showServerPicker(),
    forgetServer: (origin) => void forgetServer(origin),
    openUpdate: () => {
      const download = updates.status().downloadUrl;
      const url = download ? externalUrl(download) : null;
      if (url) void shell.openExternal(url);
    },
    installUpdate: () =>
      void installUpdate(true).catch((error: unknown) => {
        log.warn("Can't install the update:", describeError(error));
        // Nothing else says so to who clicked in the tray.
        const detail = error instanceof Error ? error.message : String(error);
        void showMessageBox(windowForDialog(), { type: "warning", buttons: ["OK"], noLink: true, title: APP_NAME, message: "Couldn't restart to update", detail });
      }),
    setUpMacosVm: () => showMacosVmSetup(),
    quit: () => app.quit(),
  });
  // Whether this computer is kept awake while agents work on it, for the page and the tray.
  const computerAwake = new ComputerAwake((keepAwake) => {
    send({ type: "keep-awake", keepAwake });
    tray.update({ keptAwake: keepAwake.awakeSince !== null });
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

  /** Chooses the UI again (a new server, new settings, a retry) and loads it when it changed (always with `force`): at its
   * start, or at the page that the server picker lies over, when the person leaves that without another server. */
  async function reloadUi(force = false): Promise<void> {
    const fromPicker = mainWindow.showsShell("choose");
    const next = await chooseUi();
    if (!force && next.url === mainWindow.target.url) return;
    await mainWindow.load(next, fromPicker ? "back" : "instead");
  }

  /** The server picker: the shell page's, which lists the servers this computer used (a server's web app sees only its
   * own). The Server menu's Other Server… opens it, and so does the web app (`chooseServer`: a long press on the
   * sign-in's logo, Settings → This computer). The UI showing loses the bridge and the sign-in first; keeping the
   * server goes back to the page it showed. */
  async function showServerPicker(): Promise<void> {
    mainWindow.show();
    if (mainWindow.showsShell("choose") || !(await agreeToLeave("Choosing another server"))) return;
    if (mainWindow.target.kind !== "shell") mainWindow.dropTrust();
    await mainWindow.load(shellTarget({ state: "choose", server: account.server ?? "" }), "over");
  }

  function sameOrigin(url: string, origin: string): boolean {
    try {
      return new URL(url).origin === new URL(origin).origin;
    } catch {
      return false;
    }
  }

  /** While `agreeToLeave` asks: the window that its question stands on, once a page needs one. */
  let leaveQuestion: { on: BrowserWindow | null } | null = null;

  /**
   * Asks before the app leaves a page with unsaved changes: for another server (`what`) the main window's page goes, and
   * so do the windows beside it. Resolves with whether to go ahead. It comes before anything else of such a change: a page
   * that stays keeps its bridge and its sign-in.
   */
  async function agreeToLeave(what: string): Promise<boolean> {
    const toFront = (window: BrowserWindow) => {
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
    };
    // One question at a time, for the choice that it names. Another choice only brings it forward again: each shows the
    // main window first, which would cover a question on another one.
    if (leaveQuestion) {
      if (leaveQuestion.on && !leaveQuestion.on.isDestroyed()) toFront(leaveQuestion.on);
      return false;
    }
    const question: { on: BrowserWindow | null } = { on: null };
    leaveQuestion = question;
    try {
      const [window, ...others] = await mainWindow.unsavedWindows();
      if (!window) return true;
      question.on = window;
      toFront(window);
      const also = others.length === 0 ? "" : others.length === 1 ? " and another window with unsaved changes" : ` and ${others.length} other windows with unsaved changes`;
      const { response } = await showMessageBox(window, {
        type: "warning",
        buttons: ["Discard", "Cancel"],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
        title: APP_NAME,
        message: "Discard your unsaved changes?",
        detail: `${what} closes this page${also}.`,
      });
      return response === 0;
    } finally {
      leaveQuestion = null;
    }
  }

  /** The app's window for a dialog, in front; null while there is none. */
  function windowForDialog(): BrowserWindow | null {
    const window = mainWindow.window && !mainWindow.window.isDestroyed() ? mainWindow.window : null;
    if (window) mainWindow.show();
    return window;
  }

  /** Native dialogs of the clients' supervisors: the folder of this computer's worker, on Windows. */
  const person: Person = {
    chooseFolder: async (start) => {
      const chosen = await showOpenDialog(windowForDialog(), { title: "Choose the folder for your projects", buttonLabel: "Choose", defaultPath: start, properties: ["openDirectory", "createDirectory", "dontAddToRecent"] });
      return chosen.canceled ? null : (chosen.filePaths[0] ?? null);
    },
    tell: async (message, detail) => {
      await showMessageBox(windowForDialog(), { type: "info", buttons: ["OK"], noLink: true, title: APP_NAME, message, detail });
    },
  };

  /** The server's runtime, made the first time it is needed. */
  function runtimeOf(origin: string): ServerRuntime {
    const existing = runtimes.get(origin);
    if (existing) return existing;
    const runtime: ServerRuntime = {
      origin,
      bootstrap: null,
      signedIn: false,
      supervisor: new Supervisor(
        {
          origin,
          token: () => account.token(origin),
          signedIn: () => account.account(origin).signedIn,
          canRunWorker: () => account.account(origin).canRunWorker,
          canRunBrowser: () => account.canRunBrowser(origin),
          connectSignedIn: () => account.connectSignedIn(origin),
        },
        async (releaseOrigin, token) => {
          // The release moves with the server's deploys: read it anew, and keep the last answer when it is out of reach.
          const fresh = await fetchBootstrap(releaseOrigin, token);
          if (fresh) runtime.bootstrap = fresh;
          return resolveClientRelease(releaseOrigin, token, fresh ?? runtime.bootstrap);
        },
        person,
        // Where the other servers' Octomerge Connect runs: one per folder.
        () =>
          [...runtimes.values()]
            .filter((other) => other.origin !== origin)
            .map((other) => other.supervisor.connectFolderInUse())
            .filter((folder) => folder !== undefined),
      ),
      feed: new ChangeFeed({ origin, token: () => account.token(origin), unauthorized: () => checkSignInSoon(origin), findsAsks: () => findsAsks(runtime) }),
      notices: new ChatNotices({ origin, token: () => account.token(origin), kinds: noticesWanted, tell: (notice) => notifyNotice(origin, notice) }),
    };
    runtime.supervisor.on("clients", (clients) => {
      if (origin === account.server) send({ type: "clients", clients });
      renderTray();
    });
    runtime.supervisor.on("allowed", () => send({ type: "app-settings", settings: visibleAppSettings() }));
    runtime.feed.on("needs-you", () => {
      updateBadge();
      renderTray();
    });
    runtime.feed.on("asked", ({ id, name, asks }) => asks && notifyChat(origin, { id, name }, `Asks: ${asks.text}`));
    runtime.feed.on("chats", () => runtime.notices.changed());
    runtimes.set(origin, runtime);
    return runtime;
  }

  /** The runtime of the server the window shows. */
  function shownRuntime(): ServerRuntime {
    return runtimeOf(settings().server);
  }

  /** The servers the app runs things for: the ones it keeps, and the one the window shows. */
  function activeOrigins(): string[] {
    const shown = settings().server;
    const kept = settings().servers;
    return kept.includes(shown) ? kept : [...kept, shown];
  }

  /** A runtime for each of those servers; the others' end, their clients stopped first. */
  async function syncRuntimes(): Promise<void> {
    const wanted = new Set(activeOrigins());
    for (const origin of wanted) runtimeOf(origin);
    const ending = [...runtimes.values()].filter((runtime) => !wanted.has(runtime.origin));
    if (!ending.length) return;
    for (const runtime of ending) runtimes.delete(runtime.origin);
    updateBadge();
    renderTray();
    await Promise.all(
      ending.map(async (runtime) => {
        runtime.feed.stop(true);
        runtime.feed.removeAllListeners();
        runtime.notices.stop();
        await runtime.supervisor.stopAll();
        runtime.supervisor.dispose();
        log.info(`No longer running anything for ${runtime.origin}.`);
      }),
    );
  }

  /** The server the window shows is signed in: the app keeps it, so it stays active when the window shows another. */
  function keepServer(origin: string): void {
    const kept = settings().servers;
    if (kept.includes(origin)) return;
    if (kept.length >= MAX_SERVERS) {
      log.warn(`The app keeps ${MAX_SERVERS} servers at most: ${origin} stays only while the window shows it.`);
      return;
    }
    updateSettings((current) => {
      current.servers = [...current.servers, origin];
    });
    log.info(`Keeping ${origin}: its notifications and clients go on while the window shows another server.`);
    renderMenus();
  }

  /**
   * Shows `origin` in the window: its web app, signed in or not. Nothing stops: the servers the app keeps go on in
   * the background, the one the window showed among them. The UI showing loses the bridge and the sign-in first.
   * Resolves with whether the window shows it: a person with unsaved changes may stay (`agreeToLeave`).
   */
  async function switchServer(origin: string): Promise<boolean> {
    if (origin !== account.server && !(await agreeToLeave(`Showing ${hostOf(origin)}`))) {
      // The click has checked it in the Server menu already.
      menuServers = "";
      renderMenus();
      return false;
    }
    if (origin === account.server) return true;
    // The page never acts with another server's sign-in, and what waits for the page to load waits for the new one.
    mainWindow.dropTrust();
    const known = account.account(origin).signedIn;
    const runtime = runtimeOf(origin);
    const checked = account.setServer(origin);
    // A server the app keeps is known: its web app loads at once, and the check goes on meanwhile.
    if (!known) await checked;
    if (runtime.bootstrap) serverSaysUpdate(runtime);
    else if (account.account(origin).signedIn) void loadBootstrap(runtime);
    log.info(`The window shows ${origin}.`);
    setTimeout(() => void reloadUi(true), 50);
    renderMenus();
    await syncRuntimes();
    return true;
  }

  /** The tray's and the menus' choice of a server: the window shows it. Choosing the server it shows already, while
   * the app's own page is in the window (the server picker, or why the server can't be shown), shows its web app
   * again, as the picker's Cancel does. Resolves with whether the window shows it (`switchServer`). */
  async function showServer(origin: string): Promise<boolean> {
    mainWindow.show();
    if (origin !== account.server) return switchServer(origin);
    if (mainWindow.target.kind === "shell") await reloadUi(true);
    return true;
  }

  /** Opens a chat of `origin`, showing that server first when the window shows another. */
  async function openSession(origin: string, sessionId: string, { notificationId }: SessionPlace = {}): Promise<void> {
    if (origin !== account.server && !(await showServer(origin))) return;
    navigate({ view: "session", sessionId, ...(notificationId ? { notificationId } : {}) });
  }

  /** Remove Server: after the person agrees, the app stops keeping `origin`. Its clients and notifications stop, and
   * its permission to run clients here goes; the sign-in stays, for otti and the other clients on this computer. */
  async function forgetServer(origin: string): Promise<void> {
    if (origin === account.server || !settings().servers.includes(origin)) return;
    const host = hostOf(origin);
    const window = mainWindow.window && !mainWindow.window.isDestroyed() ? mainWindow.window : null;
    const detailFor = (setupStops: boolean) =>
      `The app stops the worker, browser and ${CONNECT_NAME} it runs for ${host}, ${setupStops ? "the macOS VM setup it runs for it, " : ""}and its notifications. You stay signed in there: the command-line tools on this computer keep the sign-in. To use ${host} here again, choose Server → Other Server….`;
    const options = {
      type: "question" as const,
      buttons: ["Remove", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
      title: APP_NAME,
      message: `Remove ${host} from ${APP_NAME}?`,
      detail: detailFor(setupRunsFor(origin)),
    };
    const answer = await showMessageBox(window, options);
    if (answer.response !== 0 || origin === account.server) return;
    updateSettings((current) => {
      current.servers = current.servers.filter((item) => item !== origin);
      delete current.autoStart[origin];
      delete current.stoppedFromAccount[origin];
      delete current.clientConsent[origin];
    });
    log.info(`Removed ${origin}.`);
    closeNotificationsOf(origin);
    await Promise.all([syncRuntimes(), macosVm?.stopFor(origin, `${host} was removed from the app.`)]);
    account.forget(origin);
    renderMenus();
  }

  /** Whether a macOS VM is being set up for `origin` now. */
  function setupRunsFor(origin: string): boolean {
    return !!macosVm?.running() && macosVm.view().run?.server === origin;
  }

  /** The Server menu's servers: the ones the app keeps, and the one the window shows. */
  function serverChoices(): ServerChoice[] {
    const shown = account.server;
    return activeOrigins().map((origin) => {
      const value = account.account(origin);
      return { origin, user: value.user?.email ?? null, signedIn: value.signedIn, shown: origin === shown };
    });
  }

  function trayServer(runtime: ServerRuntime): TrayServer {
    const value = account.account(runtime.origin);
    return { origin: runtime.origin, user: value.user?.email ?? null, signedIn: value.signedIn, clients: runtime.supervisor.statuses(), needsYou: runtime.feed.needsYou() };
  }

  function renderTray(): void {
    const shown = account.server;
    const current = shown ? runtimes.get(shown) : undefined;
    tray.update({
      shown: current ? trayServer(current) : null,
      others: [...runtimes.values()].filter((runtime) => runtime.origin !== shown && runtime.signedIn).map(trayServer),
      servers: serverChoices(),
      macosVm: macosVm ? { label: macosVm.trayLabel() } : null,
    });
  }

  /** What the app menu's items do. */
  const focusedContents = () => (BrowserWindow.getFocusedWindow() ?? mainWindow.window)?.webContents;
  /** That window's history, while Back and Forward may take a step in it. */
  const focusedSteps = () => {
    const contents = focusedContents();
    return contents && mainWindow.takesSteps(contents) ? contents.navigationHistory : null;
  };
  const menuActions: MenuActions = {
    newChat: () => navigate({ view: "new-chat" }),
    settings: () => navigate({ view: "settings" }),
    setUpMacosVm: macosVmSupported() ? () => showMacosVmSetup() : null,
    switchServer: (origin) => void showServer(origin),
    chooseServer: () => void showServerPicker(),
    forgetServer: (origin) => void forgetServer(origin),
    find: () => send({ type: "command", command: "find" }),
    reload: () => {
      const contents = focusedContents();
      if (!contents || contents.isDestroyed()) return;
      if (contents !== mainWindow.window?.webContents) contents.reload();
      // The shell page chooses again (a retry); the web app reloads the page it shows.
      else if (mainWindow.target.kind === "shell") void reloadUi(true);
      else mainWindow.reload();
    },
    back: () => {
      const history = focusedSteps();
      if (history?.canGoBack()) history.goBack();
    },
    forward: () => {
      const history = focusedSteps();
      if (history?.canGoForward()) history.goForward();
    },
    toggleDevTools: () => focusedContents()?.toggleDevTools(),
    quit: () => app.quit(),
  };

  /** The app menu again when the servers changed, the windows' titles, and the tray. */
  let menuServers = "";
  function renderMenus(): void {
    const choices = serverChoices();
    const key = JSON.stringify(choices);
    if (key !== menuServers) {
      menuServers = key;
      installAppMenu(menuActions, choices);
      // With several servers, the titles say which one the window shows.
      mainWindow.setTitleSuffix(choices.length > 1 ? hostOf(settings().server) : null);
    }
    renderTray();
  }

  /** What needs the person on every server the app keeps: the badge's count. */
  function updateBadge(): void {
    let count = 0;
    for (const runtime of runtimes.values()) count += runtime.feed.needsYou().count;
    setBadge(count);
  }

  /** What a server says happened in a chat. */
  function notifyNotice(origin: string, { kind, sessionId, title, body, notificationId }: ChatNotice): void {
    notifyChat(origin, { id: sessionId, name: title }, `${NOTICE_WORDS[kind] ?? ""}${body}`, { notificationId });
  }

  /** The kinds of those that the person wants, which the app asks each server for (chat-notices.ts). */
  function noticesWanted(): ChatNoticeKind[] {
    const switches = settings().chatNotifications;
    return switches.enabled ? (Object.keys(NOTICE_SWITCHES) as ChatNoticeKind[]).filter((kind) => switches[NOTICE_SWITCHES[kind]]) : [];
  }

  /** Whether the app finds out itself what agents ask there: null until the server said whether it tells of it. */
  function findsAsks({ notices }: ServerRuntime): boolean | null {
    if (!noticesWanted().includes("question")) return false;
    const tells = notices.tells("question");
    return tells === null ? null : !tells;
  }

  /** A notification from a chat, in the place of the chat's one before. It names the server while the app keeps several,
   * and a click shows that server and the chat (its link names both), and an agent's message in full. */
  function notifyChat(origin: string, chat: { id: string; name: string }, text: string, at: SessionPlace = {}): void {
    // The window shows that server's chats and has the focus: the person sees it there.
    if (origin === account.server && mainWindow.isShown() && mainWindow.window?.isFocused()) return;
    const where = activeOrigins().length > 1 ? `${hostOf(origin)} · ` : "";
    notifications.show({ title: chat.name, body: `${where}${text}`, tag: `chat:${origin}:${chat.id}`, click: { link: sessionLink(chat.id, origin, at) } });
  }

  /** A server refused a sign-in the app sent: it is checked again in a moment. */
  const recheckTimers = new Map<string, NodeJS.Timeout>();
  function checkSignInSoon(origin: string): void {
    if (recheckTimers.has(origin)) return;
    recheckTimers.set(
      origin,
      setTimeout(() => {
        recheckTimers.delete(origin);
        void account.refresh(origin);
      }, 2_000),
    );
  }

  // While the server can't be reached, or its web app didn't start here (it was being updated, say), the app tries again,
  // waiting longer each time (at most five minutes).
  const withoutUi = () => mainWindow.showsShell("unreachable") || mainWindow.showsShell("unsupported");
  let retryTimer: NodeJS.Timeout | null = null;
  let retryDelayMs = 15_000;
  function retryWithoutUi() {
    if (retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!withoutUi()) {
        retryDelayMs = 15_000;
        return;
      }
      retryDelayMs = Math.min(retryDelayMs * 2, 300_000);
      void reloadUi(true).then(() => retryWithoutUi());
    }, retryDelayMs);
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

  /** The link opened last, and when: one click may hand the app a notification's link twice (on Windows the
   * notification's own click, and the system opening its link). */
  let lastLink: { url: string; at: number } | null = null;
  /** Resolves once the app has started: its window exists and the servers' sign-ins were checked. Links that arrive
   * sooner (the one the app was started with, one macOS hands over before the app is ready) wait for it. */
  let started: () => void = () => undefined;
  const startup = new Promise<void>((resolve) => (started = resolve));

  /**
   * Opens a link of the app's scheme (links.ts): a notification's, or one the system hands the app (another app, a
   * browser, a notification clicked in the Windows Notification Center). Links can come from anywhere, so a chat on a
   * named server opens only on a server the app keeps and is signed in to, and nothing a link names is ever loaded: the
   * window shows that server's own web app, which opens the chat. Any other link only shows the window.
   */
  async function openLink(url: string, from: "notification" | "system"): Promise<void> {
    await startup;
    const source = from === "notification" ? "a notification's click" : "the system";
    const now = performance.now();
    if (lastLink?.url === url && now - lastLink.at < 5_000) {
      log.info(`The same link again, from ${source}: it is open already.`);
      return;
    }
    lastLink = { url, at: now };
    const link = parseAppLink(url);
    if (!link) {
      mainWindow.show();
      return;
    }
    switch (link.kind) {
      case "session": {
        if (link.server === null) return navigate({ view: "session", sessionId: link.sessionId });
        const origin = link.server;
        if (!(await keepsSignedIn(origin))) {
          log.warn(`A link from ${source} asked for a chat on ${hostOf(origin)}, which the app doesn't keep or isn't signed in to: it only shows the window.`);
          mainWindow.show();
          return;
        }
        log.info(`Opening a chat on ${hostOf(origin)} (a link from ${source}).`);
        await openSession(origin, link.sessionId, link);
        return;
      }
      case "new-chat":
        return navigate({ view: "new-chat" });
      case "settings":
        return navigate(link.section === "about" ? { view: "settings", section: "about" } : { view: "settings" });
      case "show":
        if (link.refused) log.warn(`A link from ${source} was refused (${link.refused}): it only shows the window.`);
        mainWindow.show();
    }
  }

  /** Whether the app keeps `origin` (or shows it) and is signed in there. A sign-in not known yet, as just after the
   * app started, is checked first. */
  async function keepsSignedIn(origin: string): Promise<boolean> {
    if (!activeOrigins().includes(origin)) return false;
    if (account.account(origin).signedIn) return true;
    await account.refresh(origin);
    return activeOrigins().includes(origin) && account.account(origin).signedIn;
  }

  /** The notifications that open a chat of `origin` close (the app no longer keeps it). */
  function closeNotificationsOf(origin: string): void {
    notifications.closeWhere((link) => {
      const parsed = parseAppLink(link);
      return parsed?.kind === "session" && parsed.server === origin;
    });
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
      openAtLogin: opensAtLogin(),
      openAtLoginUndecided: openAtLoginSupported() && current.openAtLogin === null,
      openAtLoginSupported: openAtLoginSupported(),
      notifyQuestions: current.chatNotifications.enabled && current.chatNotifications.questions,
      chatNotifications: current.chatNotifications,
      badge: current.badge,
      clientConsent: Object.entries(current.clientConsent).map(([server, given]) => ({ server, registry: given.registry, packages: given.packages })),
      editor: editorSettings(current.editor),
      updateAutomatically: current.updateAutomatically,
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

  /** Reads what a server says once signed in: the client release and the newest app version. */
  async function loadBootstrap(runtime: ServerRuntime) {
    const token = account.token(runtime.origin);
    if (!token) return;
    runtime.bootstrap = (await fetchBootstrap(runtime.origin, token)) ?? runtime.bootstrap;
    if (runtime.origin === account.server) serverSaysUpdate(runtime);
    void runtime.supervisor.currentRelease(true);
  }

  /** Until the update feed answers, the shown server's word on the newest version. Its download opens only from the
   * server's own origins or the official releases' folder, never from a host it merely names. */
  function serverSaysUpdate(runtime: ServerRuntime) {
    const bootstrap = runtime.bootstrap;
    if (UPDATE_FEED && bootstrap)
      updates.serverSays(bootstrap.desktop.latestAppVersion, acceptedDownloadUrl(bootstrap.desktop.downloadUrl, [runtime.origin, bootstrap.server.webOrigin]));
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
  /** The restart into an update under way: what asks for one meanwhile waits for it. */
  let restarting: Promise<void> | null = null;
  /** Whether the person asked for that restart (Restart to update), or only the app (auto-update.ts). */
  let askedByPerson = false;
  /** Whether the app restarts into `version` by itself (auto-update.ts). */
  const restartsByItself = (version: string) => settings().updateAutomatically && !!updates.status().unattended && settings().autoUpdateTried !== version;
  // Each version is announced once: when it is ready to install, or when it is to be downloaded by hand.
  const announceUpdate = (version: string, ready: boolean) => {
    if (settings().updateNotified === version) return;
    updateSettings((current) => {
      current.updateNotified = version;
    });
    notifications.show({
      ...(ready
        ? { title: `${APP_NAME} ${version} is ready`, body: `Restart to update: from its menu in the ${TRAY_NAME}, or in Settings → This computer.` }
        : { title: `${APP_NAME} ${version} is available`, body: `Download it from Settings → This computer, or from its menu in the ${TRAY_NAME}.` }),
      click: { link: ABOUT_LINK },
    });
  };
  // A version the app restarts into by itself needs nothing of the person: the tray and Settings offer it meanwhile.
  updates.on("ready", (version) => {
    // A restart under way downloads a newer version itself: nothing to tell then.
    if (!restarting && !restartsByItself(version)) announceUpdate(version, true);
  });
  updates.on("available", (version) => announceUpdate(version, false));

  /** The record of a restart into an update, taken once; none from long before this start. */
  function takeAfterRestart(): AfterRestart | null {
    const record = settings().afterRestart;
    if (!record) return null;
    updateSettings((current) => {
      current.afterRestart = null;
    });
    return Date.now() - Date.parse(record.at) < RESTORE_WITHIN_MS ? record : null;
  }
  const afterRestart = takeAfterRestart();
  /** Per server, the clients that the restart stopped: they start again with its sign-in. */
  const resume = new Map(Object.entries(afterRestart?.clients ?? {}));

  /** A server's sign-in began or ended: its change feed, what the server says, and the clients set to start. */
  async function signedInChanged(runtime: ServerRuntime) {
    // This computer's workers, as the server lists them for this sign-in, and what holds the app's worker's state.
    void runtime.supervisor.checkThisComputer(true);
    if (runtime.signedIn) {
      runtime.feed.restart();
      await loadBootstrap(runtime);
      const again = resume.get(runtime.origin);
      resume.delete(runtime.origin);
      void runtime.supervisor.autoStart(again);
    } else {
      runtime.feed.stop(true);
      runtime.notices.stop();
      runtime.bootstrap = null;
    }
  }

  // Events from the services, to the UI, the tray and the badge.
  account.on("account", (value) => {
    const origin = value.baseUrl;
    if (!origin) return;
    // What the macOS VM's setup window offers depends on the sign-in of the server the window shows.
    macosVm?.changed();
    if (origin === account.server) {
      send({ type: "account", account: visibleAccount(value) });
      // Signed in, the server the window shows is one the app keeps.
      if (value.signedIn) keepServer(origin);
      // The server answers again: show its web app instead of the page that says it can't be reached.
      if (!value.problem && value.signedIn && mainWindow.showsShell("unreachable")) void reloadUi(true);
    }
    const runtime = runtimes.get(origin);
    if (runtime && value.signedIn !== runtime.signedIn) {
      runtime.signedIn = value.signedIn;
      void signedInChanged(runtime);
    }
    renderMenus();
  });
  account.on("sign-in", (signIn) => {
    send({ type: "sign-in", signIn: signIn.state === "approved" ? { ...signIn, account: visibleAccount(signIn.account) } : signIn });
    if (signIn.state !== "approved") return;
    mainWindow.show(true);
    const chosen = chosenAtSignIn;
    chosenAtSignIn = null;
    if (chosen?.origin === signIn.account.baseUrl) void runtimeOf(chosen.origin).supervisor.startAfterSignIn(chosen.agentsWorkHere);
  });
  account.on("unauthorized", (origin) => checkSignInSoon(origin));
  // otti on this computer signed in or out somewhere, or a sign-in was swapped for the current format (by the app or
  // another client): the servers' sign-ins are checked again.
  let configTimer: NodeJS.Timeout | null = null;
  account.on("config", () => {
    if (configTimer) return;
    configTimer = setTimeout(() => {
      configTimer = null;
      for (const origin of activeOrigins()) void account.refresh(origin);
    }, 1_000);
  });

  // The bridge: one IPC channel, accepted only from the main frame of an app window showing the trusted UI.
  const methods: Record<string, (...args: never[]) => unknown> = {
    info: () => info(),
    account: () => visibleAccount(account.account()),
    setServer: async (baseUrl: string) => {
      const origin = normalizeServerOrigin(String(baseUrl));
      const previous = account.server;
      if (origin === previous) {
        // The same server again: from the shell page, a retry, or the picker's Cancel.
        if (mainWindow.target.kind === "shell") setTimeout(() => void reloadUi(true), 50);
        return visibleAccount(await account.refresh());
      }
      // Another server is the person's own choice, since they let it run programs here: only the app's own page switches.
      // A server's page gets the app to show that page, and learns nothing of another server's sign-in.
      if (mainWindow.target.kind === "shell") await switchServer(origin);
      else await showServerPicker();
      return visibleAccount(account.account());
    },
    // `clicked`, here and below, is the preload's word: a click or key press of the person's asked for it. Without one,
    // nothing is started that they never started here.
    signIn: async (options: SignInOptions | undefined, clicked: boolean) => {
      const origin = account.server, agentsWorkHere = typeof options?.agentsWorkHere === "boolean" ? options.agentsWorkHere : null;
      const supervisor = origin === null ? null : runtimeOf(origin).supervisor;
      chosenAtSignIn = origin && agentsWorkHere !== null && (clicked === true || !agentsWorkHere) ? { origin, agentsWorkHere } : null;
      if (clicked === true && agentsWorkHere) supervisor?.letAgentsWorkAgain();
      const state = await account.signIn(clicked === true && agentsWorkHere !== false && supervisor?.mayStart("connect") === true);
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
          title: APP_NAME,
          // A short heading (Windows cuts a long one off); the details name the server.
          message: "Sign out on this computer?",
          detail: `${
            account.isApiKey(origin)
              ? `This computer forgets its API key for ${new URL(origin).host}, and the command-line tools here, which share it, are signed out too. The key stays valid wherever else you use it: revoke it in Settings → CLI & API if you want it gone everywhere.`
              : `This signs out of ${new URL(origin).host}: the sign-in is revoked, and the command-line tools on this computer, which share it, are signed out too.`
          } The app also stops the worker, remote and browser it runs for that server${runtimeOf(origin).supervisor.ownsConnectSignIn ? ", and disconnects your coding agents here" : ""}.${setupRunsFor(origin) ? " The macOS VM setup it runs for that server stops too." : ""}`,
        };
        const answer = await showMessageBox(window, options);
        if (answer.response !== 0) return visibleAccount(account.account());
      }
      if (origin) await Promise.all([runtimeOf(origin).supervisor.stopAll(), macosVm?.stopFor(origin, `You signed out of ${new URL(origin).host} in the app.`)]);
      const value = await account.signOut(origin);
      // Signed out in the app, the app no longer keeps the server (signing in again keeps it again).
      if (origin && settings().servers.includes(origin))
        updateSettings((current) => {
          current.servers = current.servers.filter((item) => item !== origin);
        });
      if (origin) closeNotificationsOf(origin);
      renderMenus();
      return visibleAccount(value);
    },
    // The shown server's clients. The statuses, and a new look at this computer's workers (an event follows).
    clients: () => shownRuntime().supervisor.statusesChecked(),
    startClient: async (kind: LocalClientKind, options: { label?: string } | undefined, clicked: boolean) => {
      if (!CLIENT_KINDS.has(kind)) throw new Error("Unknown client.");
      const supervisor = shownRuntime().supervisor;
      const start = options && typeof options === "object" && typeof options.label === "string" ? { label: options.label } : {};
      // While another process holds the app's worker's state, a start answers with it (external) and why.
      const refused = await supervisor.refusal(kind, start);
      if (refused) return refused;
      // Answers at once ("installing", or why it can't start); "clients" events follow the rest.
      supervisor.start(kind, start, { person: clicked === true, checked: isWorkerKind(kind) }).catch((error) => log.error(`Starting the ${kind} failed:`, error));
      return supervisor.status(kind);
    },
    stopClient: (kind: LocalClientKind) => {
      if (!CLIENT_KINDS.has(kind)) throw new Error("Unknown client.");
      return shownRuntime().supervisor.stop(kind);
    },
    setClientAutoStart: (kind: LocalClientKind, autoStart: boolean, clicked: boolean) => {
      if (!CLIENT_KINDS.has(kind)) throw new Error("Unknown client.");
      return shownRuntime().supervisor.setAutoStart(kind, autoStart === true, clicked === true);
    },
    chooseWorkerFolder: () => shownRuntime().supervisor.chooseWorkerFolder(),
    chooseClientPlace: (kinds: LocalClientKind[], wsl: string | null, clicked: boolean) => {
      if (clicked !== true || !Array.isArray(kinds) || !kinds.every((kind) => CLIENT_KINDS.has(kind)) || (wsl !== null && typeof wsl !== "string")) throw new Error("Choose where it runs.");
      return shownRuntime().supervisor.choosePlace([...new Set(kinds)], wsl);
    },
    clientLog: (kind: LocalClientKind) => {
      if (!CLIENT_KINDS.has(kind)) throw new Error("Unknown client.");
      return shownRuntime().supervisor.clientLog(kind);
    },
    keepAwake: () => computerAwake.view,
    setKeepAwake: (on: boolean) => computerAwake.set(on === true),
    openExternal: async (url: string) => {
      const external = externalUrl(String(url));
      if (!external) throw new Error("Only http(s) links open in the browser.");
      await shell.openExternal(external);
    },
    openWeb: async (webPath: string) => {
      const origin = externalUrl(shownRuntime().bootstrap?.server.webOrigin ?? account.server ?? "");
      if (!origin) throw new Error("No server is chosen.");
      const value = String(webPath);
      if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\")) throw new Error("Invalid path.");
      const url = new URL(value, origin);
      if (url.origin !== new URL(origin).origin || !externalUrl(url.toString())) throw new Error("Invalid path.");
      await shell.openExternal(url.toString());
    },
    // This Mac's macOS VMs. A VM the page names is one the app listed (macos-vms.ts), and the page starts no setup: it
    // opens the app's own window, where the person does.
    macosVms: () => requireMacosVms().checked(),
    startMacosVm: async (name: string, clicked: boolean) => {
      const vms = requireMacosVms();
      await vms.start(String(name), clicked === true);
      return vms.view();
    },
    stopMacosVm: async (name: string, options: { turnOff?: boolean } | undefined, clicked: boolean) => {
      const vms = requireMacosVms();
      await vms.stop(String(name), options?.turnOff === true, clicked === true);
      return vms.view();
    },
    deleteMacosVm: async (name: string, clicked: boolean) => {
      const vms = requireMacosVms();
      await vms.delete(String(name), clicked === true);
      return vms.view();
    },
    openMacosVmSetup: (name?: string) => {
      const vms = requireMacosVms();
      showMacosVmSetup(typeof name === "string" && vms.unfinished(name) ? name : null);
    },
    contextMenu: (items: MenuItem[]) => popupMenu(items),
    // A chat's notification opens the chat on the server whose page asked, also once the window shows another.
    notify: (request: NotificationRequest) => {
      const origin = account.server;
      const sessionId = typeof request?.sessionId === "string" ? request.sessionId : null;
      notifications.show({
        title: String(request?.title),
        body: String(request?.body),
        ...(typeof request?.tag === "string" ? { tag: request.tag } : {}),
        click: { link: origin && sessionId ? sessionLink(sessionId, origin) : SHOW_LINK },
      });
    },
    copyText: (text: string) => clipboard.writeText(String(text)),
    // Reveals a local file in its folder, or a folder of a WSL worker's workspace. Opening files is not offered: a page
    // could make the app run one.
    openPath: async (target: string) => revealPath(String(target), shownRuntime().supervisor.workspaces()),
    // Opens a folder of a workspace on this computer in the editor the person chose (VS Code unless they chose another).
    openInEditor: (target: string) => openFolderInEditor(String(target), shownRuntime().supervisor.workspaces(), settings().editor),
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
      if (!(await agreeToLeave("Showing another UI"))) return settings().ui;
      updateSettings((current) => {
        current.ui = { source, local };
      });
      setTimeout(() => void reloadUi(true), 50);
      return settings().ui;
    },
    appSettings: () => visibleAppSettings(),
    setAppSettings: (value: { openAtLogin?: boolean; notifyQuestions?: boolean; chatNotifications?: unknown; badge?: boolean; updateAutomatically?: boolean; editor?: unknown; editorName?: unknown }) => {
      if (typeof value?.openAtLogin === "boolean") setOpenAtLogin(value.openAtLogin);
      if (typeof value?.updateAutomatically === "boolean") {
        const updateAutomatically = value.updateAutomatically;
        updateSettings((current) => {
          current.updateAutomatically = updateAutomatically;
        });
      }
      if (typeof value?.badge === "boolean") {
        const badge = value.badge;
        updateSettings((current) => {
          current.badge = badge;
        });
      }
      const switches = chatNotificationChange(value);
      if (Object.keys(switches).length)
        updateSettings((current) => {
          current.chatNotifications = { ...current.chatNotifications, ...switches };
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
        updateBadge();
      }
      const next = visibleAppSettings();
      send({ type: "app-settings", settings: next });
      return next;
    },
    revokeClientConsent: async (server: string) => {
      // A server's own web app withdraws only its own server's permission; the others any.
      if (mainWindow.target.kind === "server" && String(server) !== account.server) throw new Error("This page can only change its own server's permission.");
      const runtime = runtimes.get(String(server));
      // A macOS VM's setup for that server stops too: it runs what the server's registry installed.
      await macosVm?.stopFor(String(server), "Its server's permission to install and run software on this computer was withdrawn.");
      if (runtime) await runtime.supervisor.revokeConsent();
      else withdrawConsent(String(server));
      // The macOS VMs run on; the app lists them without that server's otti-macos-vm.
      void macosVms?.refresh();
      const next = visibleAppSettings();
      send({ type: "app-settings", settings: next });
      return next;
    },
    updateStatus: () => updates.status(),
    checkForUpdates: () => updates.checkNow(),
    installUpdate: () => installUpdate(true),
  };

  function requireMacosVms(): MacosVms {
    if (!macosVms) throw new Error("macOS VMs run only on a Mac with Apple silicon.");
    return macosVms;
  }

  ipcMain.handle("otti:invoke", async (event, method: unknown, args: unknown) => {
    if (!mainWindow.isTrustedFrame(event.senderFrame)) {
      log.warn(`Refused a bridge call from ${event.senderFrame?.url ?? "an unknown frame"}`);
      throw new Error("This page may not use the app's bridge.");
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

  /** Whether the app still starts, without its window so far, and whether somebody opened it meanwhile, as with a click
   * beside its start at login: a window made then would be a second one, which stays empty. */
  let starting = true;
  let openedMeanwhile = false;
  const openWindow = () => {
    if (starting) openedMeanwhile = true;
    else mainWindow.show();
  };

  let quitAsked = false;
  app.on("second-instance", (_event, argv) => {
    if (argv.includes(QUIT_SWITCH)) {
      if (!quitAsked) app.quit();
      quitAsked = true;
      return;
    }
    const link = argv.find((value) => value.startsWith(`${APP_SCHEME}://`));
    if (link) void openLink(link, "system");
    else openWindow();
  });
  app.on("open-url", (event, url) => {
    event.preventDefault();
    void openLink(url, "system");
  });
  if (app.isPackaged) app.setAsDefaultProtocolClient(APP_SCHEME);
  if (process.platform === "win32") app.setAppUserModelId(appUserModelId());

  /** Every server's clients that the app started stop (quitting, or restarting to update). */
  async function stopAllClients(): Promise<void> {
    await Promise.all([...runtimes.values()].map((runtime) => runtime.supervisor.stopAll()));
  }

  // Quitting stops the clients the app started, then quits.
  let stoppedClients = false;
  // A logout or shutdown is never held up: the clients get the system's own stop.
  let systemEnding = false;
  // The person agreed to stop the macOS VM's setup that runs (quitting, or restarting to update).
  let setupStopAgreed = false;
  let setupStopAsked: Promise<boolean> | null = null;
  /** Asks before the app quits or restarts while it sets up a macOS VM: setup stops then, and goes on where it stopped
   * when it starts again. Resolves with whether to go ahead. */
  function agreeToStopSetup(action: "quit" | "restart"): Promise<boolean> {
    const vm = macosVm?.runningVm();
    if (!vm) return Promise.resolve(true);
    setupStopAsked ??= (async () => {
      const options = {
        type: "warning" as const,
        buttons: [action === "quit" ? "Quit" : "Restart", "Cancel"],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
        title: APP_NAME,
        message: action === "quit" ? "Quit while setting up the macOS VM?" : "Restart while setting up the macOS VM?",
        detail: `The setup of ${vm} stops when the app ${action === "quit" ? "quits" : "restarts"}. What it has done stays done: choose Set Up a macOS VM… again later, and it goes on where it stopped.`,
      };
      const shown = mainWindow.window && !mainWindow.window.isDestroyed() && mainWindow.window.isVisible() ? mainWindow.window : null;
      const window = setupWindow?.openWindow() ?? shown;
      const answer = await showMessageBox(window, options);
      return answer.response === 0;
    })().finally(() => {
      setupStopAsked = null;
    });
    return setupStopAsked;
  }
  /**
   * Restarts into the newest version: the person's Restart to update, or the app by itself. A newer version than the
   * downloaded one downloads first; then the clients stop (as on quitting) and the app restarts into it, where what
   * stopped starts again (`afterRestart`).
   */
  function installUpdate(byPerson: boolean): Promise<void> {
    askedByPerson ||= byPerson;
    restarting ??= restartIntoUpdate().finally(() => {
      restarting = null;
      askedByPerson = false;
    });
    return restarting;
  }

  async function restartIntoUpdate(): Promise<void> {
    if (macosVm?.running()) {
      if (!askedByPerson || !(await agreeToStopSetup("restart"))) return;
      setupStopAgreed = true;
    }
    await updates.prepare();
    // By itself it restarts only while nothing runs: a newer version may have taken a while to download. A click of
    // the person's meanwhile goes ahead.
    if (!askedByPerson && (await restartBlocker()) && !askedByPerson) return;
    const record = restartRecord(!askedByPerson);
    let stopped = false;
    try {
      await updates.install(async () => {
        updateSettings((current) => {
          current.afterRestart = record;
        });
        log.info("Stopping the clients before restarting to update…");
        stopped = true;
        await Promise.race([Promise.all([stopAllClients(), macosVm?.stop("The app restarted to update."), macosVms?.settle()]), new Promise((resolve) => setTimeout(resolve, 25_000))]);
        if (record.automatic) {
          // The person may have come back while they stopped. Quitting would lose what a page holds: not now then.
          const inUse = askedByPerson ? null : await windowsInUse();
          if (inUse) throw new Error(`Not restarting by itself now: ${inUse}.`);
          updateSettings((current) => {
            current.autoUpdateTried = updates.status().ready ?? null;
          });
        }
        stoppedClients = true;
        // The window closes for real now, instead of hiding in the tray.
        mainWindow.quitting = true;
      });
    } catch (error) {
      // The app didn't restart: it goes on, and what it stopped starts again.
      if (stopped) {
        stoppedClients = false;
        setupStopAgreed = false;
        mainWindow.quitting = false;
        updateSettings((current) => {
          current.afterRestart = null;
        });
        for (const [origin, kinds] of Object.entries(record.clients)) void runtimes.get(origin)?.supervisor.startAgain(kinds);
      }
      // It doesn't try that version by itself again (`autoUpdateTried`), so it is the person's from now on.
      const { ready } = updates.status();
      if (record.automatic && ready && settings().autoUpdateTried === ready) announceUpdate(ready, true);
      throw error;
    }
  }

  /** What a restart into an update stops and shows, for the next start to put back. */
  function restartRecord(automatic: boolean): AfterRestart {
    const window = mainWindow.window && !mainWindow.window.isDestroyed() ? mainWindow.window : null;
    const page = window?.webContents.getURL() ?? "";
    return {
      at: new Date().toISOString(),
      clients: Object.fromEntries([...runtimes.values()].map((runtime) => [runtime.origin, runtime.supervisor.resumable()])),
      window: mainWindow.isShown(),
      page: mainWindow.target.kind === "server" && mainWindow.trustedUrl(page) ? page : null,
      automatic,
    };
  }

  /** Why the app doesn't restart by itself now: what would stop with it is in use. Null when nothing is. */
  async function restartBlocker(): Promise<string | null> {
    if (macosVm?.running() || macosVms?.busy()) return "a macOS VM is being set up, started, stopped or deleted";
    if (account.awaitingSignIn) return "a sign-in waits for its approval";
    // The programs here note while agents work through them and this computer is held awake for it (keep-awake.ts).
    if (readAwakeSince(await computerFolder()) !== null) return "agents work on this computer";
    const unnoted = !computerAwake.view?.on;
    for (const runtime of runtimes.values()) if (await runtime.supervisor.atWork(unnoted)) return `what the app runs for ${hostOf(runtime.origin)} may be in use`;
    return windowsInUse();
  }

  /** Why the app's windows keep it from restarting by itself now; null when they don't. */
  async function windowsInUse(): Promise<string | null> {
    // Also after a long download: the person may be back.
    if (windowInFront()) return "a window of the app is in front";
    // Windows disables a window under a modal dialog, also the file chooser of a page.
    if (dialogOpen() || (process.platform === "win32" && BrowserWindow.getAllWindows().some((window) => !window.isEnabled()))) return "a dialog is open";
    if (await mainWindow.holdsUnsavedWork()) return "a page of the app holds unsaved work, or doesn't answer";
    return null;
  }
  app.on("before-quit", (event) => {
    // A macOS VM's setup stops with the app, once the person agrees (a logout or shutdown doesn't wait for that).
    if (!setupStopAgreed && !systemEnding && macosVm?.running()) {
      event.preventDefault();
      void agreeToStopSetup("quit").then(async (quit) => {
        if (!quit) return;
        setupStopAgreed = true;
        await Promise.race([macosVm?.stop("The app quit."), new Promise((resolve) => setTimeout(resolve, 25_000))]);
        app.quit();
      });
      return;
    }
    mainWindow.quitting = true;
    uiHost.stop();
    if (stoppedClients || systemEnding || (!macosVms?.busy() && [...runtimes.values()].every((runtime) => runtime.supervisor.running().length === 0))) return;
    event.preventDefault();
    log.info("Stopping the clients before quitting…");
    // The macOS VMs run on; starting, stopping or deleting one is waited for.
    void Promise.race([Promise.all([stopAllClients(), macosVms?.settle()]), new Promise((resolve) => setTimeout(resolve, 25_000))]).finally(() => {
      stoppedClients = true;
      app.quit();
    });
  });
  // The app keeps running in the tray when its window closes.
  app.on("window-all-closed", () => undefined);
  // One that comes before the app is ready opens nothing.
  app.on("activate", () => {
    if (app.isReady()) openWindow();
  });
  process.on("uncaughtException", (error) => log.error("Uncaught exception:", error));
  process.on("unhandledRejection", (error) => log.error("Unhandled rejection:", error));

  await app.whenReady();
  // macOS brings an app it restarted to the front. One that restarted by itself gives the focus back at once; its window
  // then shows, where it showed, without taking it.
  if (process.platform === "darwin" && afterRestart?.automatic) app.hide();
  log.info(`${APP_NAME} ${appVersion()} (${BUILD}) on ${process.platform} ${process.arch}, Electron ${process.versions.electron}`);
  // The clients need the person's own Bun, Node.js and Git.
  if (process.platform !== "win32") void loadLoginShellPath(process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/bash"));
  noteWorkerFolders();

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
    unauthorized: () => {
      const origin = account.server;
      if (origin) checkSignInSoon(origin);
    },
    notify: (title, body, onClick) => notifications.show({ title, body, click: onClick ? { run: onClick } : { link: SHOW_LINK } }),
  });
  serveShellPage(ui);

  if (macosVmSupported()) {
    const release = (origin: string) => runtimes.get(origin)?.supervisor.currentRelease(true) ?? Promise.resolve(null);
    const cli = new MacosVmCli({ release });
    const setup = new MacosVmSetup(
      {
        shownServer: () => account.server,
        signedIn: (origin) => account.account(origin).signedIn,
        token: (origin) => account.token(origin),
        release,
        webOrigin: (origin) => runtimes.get(origin)?.bootstrap?.server.webOrigin ?? null,
        confirm: async (message, detail) => {
          const options = { type: "question" as const, buttons: ["Allow", "Cancel"], defaultId: 1, cancelId: 1, noLink: true, title: APP_NAME, message, detail };
          const window = setupWindow?.openWindow() ?? null;
          const answer = await showMessageBox(window, options);
          return answer.response === 0;
        },
        notify: (title, body) => {
          if (!setupWindow?.isFocused()) notifications.show({ title, body, tag: "macos-vm-setup", click: { run: () => showMacosVmSetup() } });
        },
        busy: (vm) => macosVms?.busyWith(vm) ?? null,
      },
      cli,
    );
    macosVm = setup;
    macosVms = new MacosVms(
      {
        shownServer: () => account.server,
        // A server the app keeps, or the one shown: the sign-in as the app last checked it.
        fullAccessToken: (origin) => (runtimes.has(origin) && account.account(origin).signedIn && account.account(origin).canRunWorker ? account.token(origin) : null),
        ask: async (options) => {
          const shown = { noLink: true, title: APP_NAME, ...options };
          mainWindow.show();
          const window = mainWindow.window && !mainWindow.window.isDestroyed() ? mainWindow.window : null;
          return showMessageBox(window, shown);
        },
      },
      cli,
      setup,
    );
    macosVms.on("changed", (view) => send({ type: "macos-vms", macosVms: view }));
    setupWindow = new MacosVmWindow(setup, appPath("dist", "preload", "setup.cjs"), fs.existsSync(iconFile) ? iconFile : undefined);
    // The tray's item says where the setup is.
    let trayLabel = setup.trayLabel();
    setup.on("view", () => {
      const label = setup.trayLabel();
      if (label === trayLabel) return;
      trayLabel = label;
      renderTray();
    });
  }

  powerMonitor.on("shutdown", () => {
    systemEnding = true;
  });
  // After sleep the change feeds' connections are gone and the sign-ins may have changed.
  powerMonitor.on("resume", () => {
    for (const origin of activeOrigins())
      void account.refresh(origin).then((value) => {
        if (value.signedIn) runtimes.get(origin)?.feed.restart();
      });
  });

  renderMenus();
  mainWindow.target = await chooseUi();
  // A restart into an update puts the window back as it was: the page it showed, and behind the others where the app
  // restarted by itself.
  const page = afterRestart?.page;
  if (page && mainWindow.target.kind === "server" && sameOrigin(page, mainWindow.target.origin)) mainWindow.target = { ...mainWindow.target, url: page };
  if (afterRestart) mainWindow.create(afterRestart.window, !afterRestart.automatic);
  else mainWindow.create(!startHidden());
  starting = false;
  // Also while the window was made: Windows hands such an opening over in the middle of that.
  if (openedMeanwhile) mainWindow.show();
  const keepRetrying = () => {
    if (withoutUi()) retryWithoutUi();
  };
  setInterval(keepRetrying, 5_000).unref();
  void computerAwake.start();
  try {
    tray.create();
    log.info("The tray icon is shown.");
  } catch (error) {
    log.warn("The tray icon can't be shown here:", describeError(error));
  }
  followOpenAtLogin(() => send({ type: "app-settings", settings: visibleAppSettings() }));

  tray.update({ badge: settings().badge });
  // A runtime for each server the app keeps: their clients and feeds go on whichever server the window shows.
  await syncRuntimes();
  renderMenus();
  // The shown server first, the others meanwhile.
  const othersChecked = activeOrigins()
    .filter((origin) => origin !== account.server)
    .map((origin) => account.refresh(origin));
  await account.refresh();
  // Links wait until the other servers' first checks are done too: a link's server is then known to be signed in.
  void Promise.allSettled(othersChecked).then(() => started());
  // A link the app was started with, such as a notification's clicked once the app was quit.
  const startLink = process.argv.find((value) => value.startsWith(`${APP_SCHEME}://`));
  if (startLink) void openLink(startLink, "system");
  updates.start();
  startAutoUpdate({
    pending: () => {
      const { state, ready } = updates.status();
      return state === "ready" && ready && restartsByItself(ready) ? ready : null;
    },
    blocker: restartBlocker,
    restart: () => installUpdate(false),
    // Kept across the app's runs, until another version runs: shutting down every evening doesn't start the day anew.
    waitingSince: () => {
      const kept = settings().updateWaiting;
      if (kept?.from === appVersion()) return Date.parse(kept.since);
      const since = new Date().toISOString();
      updateSettings((current) => {
        current.updateWaiting = { from: appVersion(), since };
      });
      return Date.parse(since);
    },
    overdue: (version) => announceUpdate(version, true),
  });
  if (isDevelopment) watchShellForReload(mainWindow, () => setupWindow?.reload());
}

/** `bun run dev`: reload the shell page, and the setup window's (`reloadSetup`), when their build changes. */
function watchShellForReload(mainWindow: MainWindow, reloadSetup: () => void) {
  let timer: NodeJS.Timeout | null = null;
  try {
    fs.watch(shellDirectory(), { recursive: true }, () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        if (mainWindow.target.kind === "shell") mainWindow.window?.webContents.reloadIgnoringCache();
        reloadSetup();
      }, 300);
    });
  } catch {
    // No watching on this platform: reload by hand.
  }
}
