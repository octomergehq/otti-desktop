import { app, BrowserWindow, nativeTheme, screen, shell, type WebContents, type WebFrameMain } from "electron";
import { APP_NAME } from "../shared/app-name";
import type { DesktopEvent, DesktopUiKind } from "../shared/bridge";
import { isDevelopment, isOfficial, SHELL_ORIGIN, UI_PARTITION } from "./build-info";
import { showMessageBox } from "./dialogs";
import { log } from "./log";
import { openOtherLink } from "./other-links";
import { shellAvailable } from "./protocol";
import { settings, updateSettings } from "./settings";
import { downloadWithSignIn, isApiPath } from "./ui-session";

/** What the window shows. */
export type UiTarget = {
  kind: DesktopUiKind;
  /** What the window loads. */
  url: string;
  /** The UI's origin: its pages, and only they, get the bridge and the sign-in. */
  origin: string;
  /** Why this isn't the UI the settings ask for, or null. */
  notice: string | null;
};

/** What the shell page says (it reads it from its address). `choose` is the server picker (the app menu's Change
 * Server…, or the web app asking); the others offer it too, behind a long press on the logo. */
export type ShellState =
  | { state: "choose"; server: string }
  | { state: "unreachable"; server: string; detail: string }
  | { state: "moved"; server: string; to: string }
  | { state: "unsupported"; server: string }
  | { state: "local"; detail: string };

/** How a page that the app loads comes into the window (`MainWindow.load`): in the place of all that it showed, over the page
 * it shows (the server picker), or as a step back to the page that the picker lies over (its Cancel). */
type Arrival = "instead" | "over" | "back";

/** What takes a page away, as the question about its unsaved changes names it, and how to do it again once the person
 * agreed. */
type Leaving = { contents: WebContents; what: string; again: () => void };

/** An http(s) URL that may be handed to the system browser. */
export function externalUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/** Scheme, host and port of a URL (URL.origin is "null" for custom schemes such as the shell page's). */
function originOf(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol === "file:") return null;
    return `${url.protocol}//${url.host}`;
  } catch {
    return null;
  }
}

export function shellTarget(state: ShellState): UiTarget {
  const query = new URLSearchParams(Object.entries(state).map(([key, value]) => [key, String(value)]));
  const notice =
    state.state === "unreachable"
      ? `${state.server} can't be reached: ${state.detail}`
      : state.state === "moved"
        ? `${state.server} now redirects to ${state.to}`
        : state.state === "unsupported"
          ? `${state.server}'s web app didn't start in the app`
          : state.state === "local"
            ? state.detail
            : null;
  return { kind: "shell", url: `${SHELL_ORIGIN}/?${query}`, origin: SHELL_ORIGIN, notice };
}

/** Shows a window in front. A Mac brings the app there only when told to, as after Quit in the Dock or the menu bar. */
function toFront(window: BrowserWindow): void {
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
  if (process.platform === "darwin") app.focus({ steal: true });
}

/** How long a page may take to say whether it holds unsaved work, and how long while the person waits for that. */
const ASK_PAGE_MS = 10_000;
const ASK_PAGE_WAITING_MS = 3_000;

/** Whether the page holds unsaved work, as it says when it would close. One that doesn't answer counts as one that does.
 * `waiting`: the person waits for the answer, so the page is asked at once, also while it still loads. */
function askPage(contents: WebContents, waiting = false): Promise<boolean> {
  // A page that ended has nothing left to lose.
  if (contents.isDestroyed() || contents.isCrashed()) return Promise.resolve(false);
  let timer: NodeJS.Timeout;
  // A function of its own: a name declared at a script's top level stays, and the next question would fail.
  const question = '(() => { const event = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(event); return event.defaultPrevented; })()';
  // The contents' own call answers only once the page has loaded. Asking a frame that is going away throws.
  const ask = async (): Promise<unknown> => (waiting ? contents.mainFrame.executeJavaScript(question) : contents.executeJavaScript(question));
  return Promise.race([
    ask().then(
      (prevented) => prevented !== false,
      // The page went away meanwhile, with nothing left to lose. The app by itself takes no chance.
      () => !waiting,
    ),
    new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(true), waiting ? ASK_PAGE_WAITING_MS : ASK_PAGE_MS))),
  ]).finally(() => clearTimeout(timer));
}

/** How long the answer to the UI's page may take: without one, the server counts as out of reach. */
const ANSWER_TIMEOUT_MS = 30_000;
/** How long the page may load after that. After each release of the web app its scripts are a few megabytes, which take a
 * slow line or a busy computer a while: a load that is cut off starts over, and would never end there. */
const LOADING_TIMEOUT_MS = 180_000;
/** How long a UI whose page has loaded has to call the bridge before the app takes it for one that doesn't run in the
 * app: the web app calls it as its scripts start. A server whose web app predates the app shows its landing page. */
const LOADED_TIMEOUT_MS = 5_000;

/** The app's windows: the main one, which hides to the tray, and those it opens for the web app's own pages (a tab's
 * takeover, a file in a window of its own); their rules, and the UI they show. */
export class MainWindow {
  window: BrowserWindow | null = null;
  /** Windows opened for the UI's own pages. */
  private readonly extras = new Set<BrowserWindow>();
  target: UiTarget = shellTarget({ state: "choose", server: "" });
  quitting = false;
  private saveTimer: NodeJS.Timeout | null = null;
  /** The hidden window was maximized when last saved: it is maximized when first shown. */
  private maximizeOnShow = false;
  /** Whether the loaded UI has called the bridge yet. */
  private uiAlive = false;
  private aliveTimer: NodeJS.Timeout | null = null;
  private readyListeners: Array<() => void> = [];
  private loaded = false;
  /** How the page that the app loads comes, while it is on its way; null once it is there. */
  private arriving: Arrival | null = null;
  /** Another step or page began in the window since the app began to load that one. */
  private crossed = false;
  /** While the app asks about unsaved changes. `again`: opens the question anew, in front and with the keys. */
  private question: { again: () => void } | null = null;
  /** What takes a page away just now, until it goes or refuses. A step through the history shows by itself. */
  private leaving: Leaving | null = null;
  /** The page that goes with its unsaved changes: the person agreed. */
  private released: WebContents | null = null;
  /** Every page goes with them: the person agreed to quit, or to restart into an update. */
  discarding = false;
  /** What the windows' titles end with: the shown server's host, while the app keeps more than one server. */
  private titleSuffix: string | null = null;

  constructor(
    private readonly preload: string,
    private readonly icon: string | undefined,
    private readonly onFirstClose: () => void,
  ) {}

  /** The app's windows that are open: the main one first. */
  windows(): BrowserWindow[] {
    return [this.window, ...this.extras].filter((window): window is BrowserWindow => !!window && !window.isDestroyed());
  }

  /**
   * Whether a page of an app window holds unsaved work, as it says when it would close: it prevents `beforeunload`, as
   * the web app's editors do while they hold edits. A page that doesn't answer counts as one that does.
   */
  async holdsUnsavedWork(): Promise<boolean> {
    return (await Promise.all(this.windows().map((window) => askPage(window.webContents)))).includes(true);
  }

  /** The windows with unsaved work, the main one first. The main window's page doesn't count once the app is replacing it. */
  private async unsavedWindows(): Promise<BrowserWindow[]> {
    const windows = this.windows().filter((window) => window !== this.window || (this.target.kind !== "shell" && !this.arriving));
    const unsaved = await Promise.all(windows.map((window) => askPage(window.webContents, true)));
    return windows.filter((window, index) => unsaved[index] && !window.isDestroyed());
  }

  /**
   * Asks before the app takes away pages with unsaved changes: to show another server, which also closes the windows beside
   * the main one, to quit, or to restart into an update (`what`). Resolves with whether to go ahead. It comes before anything
   * else of these: pages that stay keep their bridge and sign-in, and the clients run on.
   */
  async agreeToLeave(what: string): Promise<boolean> {
    const also = (others: number) => (others === 0 ? "" : others === 1 ? " and another window with unsaved changes" : ` and ${others} other windows with unsaved changes`);
    return (await this.askToDiscard(() => this.unsavedWindows(), (others) => `${what} closes this page${also(others)}.`)) !== false;
  }

  /** Asks about a page that refused to go, and has it go once the person agreed. */
  private async askForPage({ contents, what, again }: Leaving): Promise<void> {
    const window = BrowserWindow.fromWebContents(contents);
    // A frame in the page can refuse too. Only the page's own unsaved changes count.
    const unsaved = async () => (window && (await askPage(contents, true)) ? [window] : []);
    if (!(await this.askToDiscard(unsaved, () => `${what} loses them.`)) || contents.isDestroyed()) return;
    this.released = contents;
    again();
  }

  /** The question, on the first of the windows that `find` finds; `detail` is told how many others there are. Resolves with
   * the person's answer, or null where nothing is unsaved. */
  private async askToDiscard(find: () => Promise<BrowserWindow[]>, detail: (others: number) => string): Promise<boolean | null> {
    // One question at a time, for what it names. Anything else meanwhile only brings it forward again.
    if (this.question) {
      this.question.again();
      return false;
    }
    const question = { again: () => {} };
    this.question = question;
    try {
      const [window, ...others] = await find();
      if (!window) return null;
      for (;;) {
        // A window shown over the question, or under it, takes the keys from it: on Windows, Escape then goes to the page.
        // Nothing gives them back to a message box but a new one.
        const closing = new AbortController();
        question.again = () => closing.abort();
        toFront(window);
        const { response } = await showMessageBox(window, {
          type: "warning",
          buttons: ["Discard", "Cancel"],
          defaultId: 1,
          cancelId: 1,
          noLink: true,
          title: APP_NAME,
          message: "Discard your unsaved changes?",
          detail: detail(others.length),
          signal: closing.signal,
        });
        if (!closing.signal.aborted || window.isDestroyed()) return response === 0;
      }
    } finally {
      this.question = null;
    }
  }

  /** Ends every window's title with `suffix` (the shown server's host), or with nothing. */
  setTitleSuffix(suffix: string | null): void {
    if (suffix === this.titleSuffix) return;
    this.titleSuffix = suffix;
    for (const window of this.windows()) this.applyTitle(window, window.webContents.getTitle());
  }

  /** The page's title, and the server's host after it while the app keeps several servers. */
  private applyTitle(window: BrowserWindow, title: string): void {
    const page = title.trim() || APP_NAME;
    window.setTitle(this.titleSuffix ? `${page} — ${this.titleSuffix}` : page);
  }

  private followTitle(window: BrowserWindow): void {
    window.on("page-title-updated", (event, title) => {
      event.preventDefault();
      this.applyTitle(window, title);
    });
  }

  isAppContents(contents: WebContents | null | undefined): boolean {
    return !!contents && this.windows().some((window) => window.webContents === contents);
  }

  /** Whether `frame` is the main frame of an app window that shows the trusted UI. */
  isTrustedFrame(frame: WebFrameMain | null | undefined): boolean {
    if (!frame) return false;
    if (!this.windows().some((window) => window.webContents.mainFrame === frame)) return false;
    return this.trustedUrl(frame.url);
  }

  /** Whether a request loads a page of the UI into an app window's main frame: its first page (the frame still shows
   * what it showed before), or the next one. Only the app and the trusted page itself start such loads: the window's
   * rules refuse every other main-frame navigation (see `secure`). */
  isUiNavigation(frame: WebFrameMain | null | undefined, url: string, resourceType: string): boolean {
    if (resourceType !== "mainFrame" || !frame || this.target.kind === "shell") return false;
    if (!this.windows().some((window) => window.webContents.mainFrame === frame)) return false;
    return originOf(url) === this.target.origin;
  }

  /** A permission request's page: the main frame of an app window, on the trusted UI. */
  isTrustedPage(contents: WebContents | null | undefined, url: string | undefined, isMainFrame: boolean | undefined): boolean {
    return this.isAppContents(contents) && isMainFrame === true && !!url && this.trustedUrl(url);
  }

  /** A page of the UI the app trusts now: its origin, while it is the connected server's (a server's UI is trusted only
   * while that server is the one the app is connected to), and never one of the server's API answers shown as a page. */
  trustedUrl(value: string): boolean {
    const origin = originOf(value);
    if (!origin || origin !== this.target.origin) return false;
    if (this.target.kind === "server" && origin !== settings().server) return false;
    if (this.target.kind !== "shell") {
      try {
        if (isApiPath(new URL(value).pathname)) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  /** Withdraws the bridge and the sign-in from the UI that is showing (before a change of server): until the next UI
   * loads, no page passes the checks. The windows opened for its pages close. */
  dropTrust(): void {
    this.target = { kind: "shell", url: "about:blank", origin: "otti-desktop-switching:", notice: null };
    this.loaded = false;
    for (const window of this.extras) if (!window.isDestroyed()) window.destroy();
    this.extras.clear();
  }

  /** Sends an event to the UI in each window that shows the trusted UI; a request to show something (navigate, a
   * command) to the main window only. */
  send(event: DesktopEvent): void {
    const targets = event.type === "navigate" || event.type === "command" ? [this.window] : this.windows();
    for (const window of targets) {
      if (!window || window.isDestroyed()) continue;
      if (window === this.window && !this.loaded) continue;
      // Events go only to the UI the app trusts now (never to a page left from another server).
      if (!this.trustedUrl(window.webContents.getURL())) continue;
      window.webContents.send("otti:event", event);
    }
  }

  isShown(): boolean {
    return !!this.window && !this.window.isDestroyed() && this.window.isVisible() && !this.window.isMinimized();
  }

  /** Shows the window, in front. `above`: also where Windows doesn't let the app come to the front, because the person's
   * last click went to another program, as after an approval in the browser. The window would only flash in the taskbar;
   * on top of the others it may go, and the person clicks into it. */
  show(above = false): void {
    if (!this.window || this.window.isDestroyed()) this.create(true);
    const window = this.window!;
    toFront(window);
    this.question?.again();
    if (above && process.platform === "win32") {
      window.setAlwaysOnTop(true);
      window.setAlwaysOnTop(false);
      window.flashFrame(false);
    }
  }

  /** The UI called the bridge: it runs. */
  markAlive(): void {
    this.uiAlive = true;
  }

  /** Runs `listener` once the UI has loaded (now, if it has). */
  whenLoaded(listener: () => void): void {
    if (this.loaded) listener();
    else this.readyListeners.push(listener);
  }

  private webPreferences(): Electron.WebPreferences {
    return {
      preload: this.preload,
      partition: UI_PARTITION,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      safeDialogs: true,
      spellcheck: true,
      devTools: !isOfficial || !app.isPackaged,
    };
  }

  private titleBar(): Partial<Electron.BrowserWindowConstructorOptions> {
    return {
      // The interface's background (white, or night blue in the dark theme) until it paints.
      backgroundColor: nativeTheme.shouldUseDarkColors ? "#030712" : "#ffffff",
      // The traffic lights centred in the web app's 48 px headers.
      ...(process.platform === "darwin" ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 16, y: 18 } } : {}),
      ...(this.icon && process.platform !== "darwin" ? { icon: this.icon } : {}),
      autoHideMenuBar: process.platform !== "darwin",
    };
  }

  /** Makes the main window; `show` once it is ready, in front unless `focus` is false. */
  create(show: boolean, focus = true): BrowserWindow {
    const saved = settings().window;
    const bounds = saved && this.visibleOnSomeDisplay(saved) ? saved : { width: 1280, height: 840 };
    const window = new BrowserWindow({
      ...bounds,
      minWidth: 720,
      minHeight: 480,
      show: false,
      title: APP_NAME,
      ...this.titleBar(),
      webPreferences: this.webPreferences(),
    });
    this.window = window;
    this.loaded = false;
    this.followTitle(window);
    // Maximizing shows a window, so one that stays hidden is maximized when it is first shown.
    this.maximizeOnShow = !show && saved?.maximized === true;
    if (this.maximizeOnShow)
      window.once("show", () => {
        this.maximizeOnShow = false;
        window.maximize();
      });
    else if (saved?.maximized) window.maximize();
    this.secure(window.webContents, true);
    window.once("ready-to-show", () => {
      if (!show) return;
      if (focus) window.show();
      else window.showInactive();
    });
    const remember = () => {
      if (this.saveTimer) clearTimeout(this.saveTimer);
      this.saveTimer = setTimeout(() => this.saveBounds(), 500);
    };
    window.on("resize", remember);
    window.on("move", remember);
    window.on("close", (event) => {
      this.saveBounds();
      if (this.quitting) return;
      // Closing the window keeps the app running in the tray.
      event.preventDefault();
      window.hide();
      this.onFirstClose();
    });
    window.on("closed", () => {
      if (this.window === window) this.window = null;
    });
    const contents = window.webContents;
    contents.on("did-finish-load", () => {
      if (!this.trustedUrl(contents.getURL())) return;
      this.loaded = true;
      // Loaded, scripts and all, without calling the bridge yet: a few seconds more, then it doesn't run in the app.
      if (this.target.kind !== "shell" && !this.uiAlive) this.expectBridge(this.target, LOADED_TIMEOUT_MS);
      // Give the UI a moment to subscribe to events before what waited for it is sent.
      setTimeout(() => {
        const listeners = this.readyListeners.splice(0);
        for (const listener of listeners) listener();
      }, 800);
    });
    contents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
      if (!isMainFrame || code === -3) return; // -3: a navigation replaced by another
      log.warn(`The UI failed to load (${code} ${description}) from ${url}`);
      if (this.target.kind === "server") void this.load(shellTarget({ state: "unreachable", server: this.target.origin, detail: description }));
      else if (this.target.kind === "local") void this.load(shellTarget({ state: "local", detail: `The local UI didn't load (${description}).` }));
    });
    contents.on("did-start-navigation", ({ isMainFrame, url }) => {
      if (isMainFrame && originOf(url) !== this.target.origin) this.crossed = true;
    });
    contents.on("did-navigate", (_event, url, status) => {
      if (originOf(url) !== this.target.origin) return;
      this.arrived(contents.navigationHistory);
      if (this.target.kind === "shell") return;
      // The server answered the UI's own page with an error (a deploy, an outage): say so instead of its error page.
      if (this.target.kind === "server" && status >= 500) void this.load(shellTarget({ state: "unreachable", server: this.target.origin, detail: `it answered ${status}` }));
      // The page is there, and its scripts load.
      else if (!this.uiAlive) this.expectBridge(this.target, LOADING_TIMEOUT_MS);
    });
    contents.on("render-process-gone", (_event, details) => {
      log.error(`The UI's process ended: ${details.reason} (${details.exitCode})`);
      if (details.reason !== "clean-exit" && !this.quitting) setTimeout(() => this.reload(), 1_000);
    });
    contents.on("console-message", (details) => {
      if (details.level === "error") log.warn(`[page] ${details.message} (${details.sourceId}:${details.lineNumber})`);
    });
    void this.load(this.target);
    return window;
  }

  /** Opens one of the UI's own pages (a tab's takeover, a file in a window of its own) in another app window, with
   * the bridge and the sign-in like the main one. It closes when the server changes. */
  openAppWindow(url: string): void {
    const window = new BrowserWindow({ width: 1100, height: 760, minWidth: 480, minHeight: 360, show: false, title: APP_NAME, ...this.titleBar(), webPreferences: this.webPreferences() });
    this.extras.add(window);
    this.followTitle(window);
    this.secure(window.webContents, false);
    window.once("ready-to-show", () => window.show());
    window.on("close", () => (this.leaving = { contents: window.webContents, what: "Closing this window", again: () => window.destroy() }));
    window.on("closed", () => this.extras.delete(window));
    log.info(`Opening ${url} in an app window`);
    void window.loadURL(url).catch(() => undefined);
  }

  private visibleOnSomeDisplay(bounds: { x?: number; y?: number; width: number; height: number }): boolean {
    if (bounds.x === undefined || bounds.y === undefined) return true;
    return screen.getAllDisplays().some((display) => {
      const area = display.workArea;
      return bounds.x! < area.x + area.width - 50 && bounds.x! + bounds.width > area.x + 50 && bounds.y! >= area.y - 10 && bounds.y! < area.y + area.height - 50;
    });
  }

  private saveBounds() {
    const window = this.window;
    if (!window || window.isDestroyed()) return;
    const maximized = this.maximizeOnShow || window.isMaximized();
    const bounds = maximized || window.isMinimized() ? (settings().window ?? window.getNormalBounds()) : window.getBounds();
    updateSettings((current) => {
      current.window = { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height, maximized };
    });
  }

  /** Loads `target` into the main window. */
  async load(target: UiTarget, arrival: Arrival = "instead"): Promise<void> {
    if (target.kind === "shell" && !shellAvailable()) log.error("The shell page is missing: build it with `bun run build`.");
    this.target = target;
    this.loaded = false;
    this.uiAlive = false;
    // A UI that never calls the bridge doesn't run in the app (a server whose web app predates it, or scripts that
    // didn't load during a deploy): say so instead of leaving a page that can't sign in.
    if (this.aliveTimer) clearTimeout(this.aliveTimer);
    this.aliveTimer = null;
    if (target.kind !== "shell") this.expectBridge(target, ANSWER_TIMEOUT_MS);
    const window = this.window;
    if (!window || window.isDestroyed()) return;
    // The UI's page under the server picker: none where the picker opened over the app's own page, or Cancel leads to one.
    const history = window.webContents.navigationHistory;
    const beneath = arrival === "back" && target.kind !== "shell" ? history.getAllEntries().findLastIndex((entry) => originOf(entry.url) === target.origin) : -1;
    const url = beneath < 0 ? target.url : history.getEntryAtIndex(beneath).url;
    this.arriving = arrival === "back" && beneath < 0 ? "instead" : arrival;
    this.crossed = false;
    log.info(`Loading the ${target.kind} UI from ${target.kind === "shell" ? SHELL_ORIGIN : url}${target.notice ? ` (${target.notice})` : ""}`);
    try {
      if (beneath < 0) await window.loadURL(url);
      // Nothing lies over it: the picker isn't there yet, and that page still shows.
      else if (beneath === history.length() - 1) window.webContents.reload();
      else history.goToIndex(beneath);
    } catch (error) {
      // did-fail-load handles the rest.
      if (target.kind === "shell" && !this.crossed) log.error("The shell page didn't load:", error instanceof Error ? error.message : String(error));
    }
    // A step that the person took just before can begin after this load and take its place: the page's own Back counts only
    // once the page has got to it. The app's page still has to come.
    if (this.crossed && this.arriving && this.target === target && !window.isDestroyed()) await this.load(target, arrival);
  }

  /**
   * The page that the app loaded is there, and what it replaced leaves the window's history. Back would bring back a page
   * without the bridge and the sign-in: another server's, or one of the app's own. Only the page under the server picker
   * stays, for Cancel. The entries go one by one: `clear()` also sets the page's own count of them, and a page that took a
   * step of its own just then couldn't go back from it any more.
   */
  private arrived(history: Electron.NavigationHistory): void {
    const { arriving } = this;
    this.arriving = null;
    if (!arriving) return;
    for (let index = history.length() - 1; index >= 0; index--) {
      const shown = history.getActiveIndex();
      if (index > shown || (index < shown && arriving === "instead")) history.removeEntryAtIndex(index);
    }
  }

  /** Takes a step back (-1) or forward (1) in `contents`. In the main window steps stay within the UI that it shows: they
   * lead nowhere from the app's own page, nor while the app's next page is on its way. */
  step(contents: WebContents, offset: -1 | 1): void {
    if (contents === this.window?.webContents && (this.target.kind === "shell" || this.arriving)) return;
    if (contents.navigationHistory.canGoToOffset(offset)) contents.navigationHistory.goToOffset(offset);
  }

  /** Loads a window's page again, the main one's by default. One that the app is replacing doesn't come back: the next one's
   * load starts over. */
  reload(contents = this.window?.webContents): void {
    if (!contents || contents.isDestroyed()) return;
    if (contents === this.window?.webContents && this.arriving) return void this.load(this.target, this.arriving);
    const again = () => contents.reload();
    this.leaving = { contents, what: "Reloading", again };
    again();
  }

  /** Shows the shell page that says why `target` doesn't run in the app unless it calls the bridge within `ms`: from its
   * start to the server's answer, then while it loads, then once it has loaded, each in the place of the one before. */
  private expectBridge(target: UiTarget, ms: typeof ANSWER_TIMEOUT_MS | typeof LOADING_TIMEOUT_MS | typeof LOADED_TIMEOUT_MS): void {
    if (this.aliveTimer) clearTimeout(this.aliveTimer);
    this.aliveTimer = setTimeout(() => {
      this.aliveTimer = null;
      if (this.target !== target || this.uiAlive) return;
      const answered = ms !== ANSWER_TIMEOUT_MS, since = !answered ? "without an answer" : ms === LOADED_TIMEOUT_MS ? "after it loaded" : "while it loaded";
      log.warn(`The UI at ${target.origin} didn't call the bridge (${ms / 1000} s ${since}).`);
      if (target.kind === "local") void this.load(shellTarget({ state: "local", detail: "The local UI didn't start in the app." }));
      else void this.load(shellTarget(answered ? { state: "unsupported", server: target.origin } : { state: "unreachable", server: target.origin, detail: `no answer within ${ms / 1000} seconds` }));
    }, ms);
  }

  /** Whether the main window shows the shell page for `state`. */
  showsShell(state?: ShellState["state"]): boolean {
    if (this.target.kind !== "shell") return false;
    return !state || new URL(this.target.url).searchParams.get("state") === state;
  }

  /** Whether `url` is one of the UI's own pages (not one of the server's API answers). */
  private isUiPage(url: string): boolean {
    return this.target.kind !== "shell" && this.trustedUrl(url);
  }

  /** Whether `url` is an API address of the UI's origin (a download, or a file the API serves). */
  private isApiUrl(url: string): boolean {
    if (this.target.kind === "shell" || originOf(url) !== this.target.origin) return false;
    try {
      return isApiPath(new URL(url).pathname);
    } catch {
      return false;
    }
  }

  /** Opens a link that leaves the app: a web page in the system browser, any other where it belongs (other-links.ts). */
  private leave(contents: WebContents, link: string) {
    const external = externalUrl(link);
    if (external) void shell.openExternal(external);
    else void openOtherLink(link, BrowserWindow.fromWebContents(contents));
  }

  /** The window's rules: its main frame stays on the UI's origin; links elsewhere leave the app; the UI's own pages
   * opened as new windows open in an app window, and its API links download; frames never show the app's own pages or
   * local files. */
  private secure(contents: WebContents, main: boolean) {
    // A page with unsaved changes refuses to go. It can't once the person agreed, or once the app has taken its bridge and
    // sign-in to show another one. It stays as it is where the system ends, and where the app restarts by itself.
    contents.on("will-prevent-unload", (event) => {
      if ((main && this.arriving) || this.discarding || this.released === contents) return event.preventDefault();
      const leaving = this.leaving?.contents === contents ? this.leaving : null;
      this.leaving = null;
      if (this.quitting) return;
      // Of a step through the history, also the page's own, the entry that it led to counts as the current one until now.
      const history = contents.navigationHistory, to = history.getActiveIndex();
      setImmediate(() => {
        if (contents.isDestroyed()) return;
        const offset = to - history.getActiveIndex();
        if (offset) void this.askForPage({ contents, what: offset < 0 ? "Going back" : "Going forward", again: () => history.goToIndex(to) });
        else if (leaving) void this.askForPage(leaving);
        // What nobody named is the page's own reload. In the window that the person uses it is theirs, such as a click in the
        // web app. In the background the page does it by itself, as for a new version: asking would bring its window up.
        else if (BrowserWindow.fromWebContents(contents)?.isFocused()) void this.askForPage({ contents, what: "Reloading", again: () => contents.reload() });
      });
    });
    contents.on("did-start-navigation", () => {
      if (this.leaving?.contents === contents) this.leaving = null;
    });
    contents.on("did-navigate", () => {
      if (this.released === contents) this.released = null;
    });
    // Chromium would follow a mouse's side buttons by itself. (Electron's types leave these two out.)
    contents.on("before-mouse-event", (event, mouse) => {
      const button: string | undefined = mouse.button;
      if (button !== "back" && button !== "forward") return;
      event.preventDefault();
      if (mouse.type === "mouseUp") this.step(contents, button === "back" ? -1 : 1);
    });
    contents.on("will-navigate", (event) => {
      if (!event.isMainFrame) return;
      // Only the page itself (or the app) moves the window: an iframe (an MCP App, an embed) that navigates the
      // window is refused, wherever it points.
      if (event.initiator && event.initiator !== contents.mainFrame) {
        event.preventDefault();
        log.warn(`Refused a navigation of the window by a frame to ${event.url}`);
        return;
      }
      if (originOf(event.url) === this.target.origin) {
        // The server's API answers aren't pages of the UI: a link to one downloads it, with the sign-in.
        if (this.isApiUrl(event.url)) {
          event.preventDefault();
          downloadWithSignIn(contents, event.url);
          return;
        }
        // Administration needs a browser session: in the browser.
        if (this.target.kind === "server" && /^\/admin(?:\/|$)/.test(new URL(event.url).pathname)) {
          event.preventDefault();
          void shell.openExternal(event.url);
        }
        return;
      }
      event.preventDefault();
      this.leave(contents, event.url);
    });
    contents.on("will-redirect", (event) => {
      if (!event.isMainFrame || originOf(event.url) === this.target.origin) return;
      event.preventDefault();
      // The server's address redirects elsewhere (a legacy host): offer the new address instead of a blank window.
      if (main && this.target.kind === "server" && !this.loaded) {
        const to = originOf(event.url);
        if (to && externalUrl(event.url)) {
          void this.load(shellTarget({ state: "moved", server: this.target.origin, to }));
          return;
        }
      }
      const external = externalUrl(event.url);
      if (external) void shell.openExternal(external);
      else log.warn(`Blocked a redirect to ${event.url}`);
    });
    contents.on("will-frame-navigate", (event) => {
      if (event.isMainFrame) return;
      // Frames show web pages (MCP Apps' sandboxes, embeds), never the app's own pages or local files.
      if (/^(otti-desktop|file|javascript|chrome|devtools):/i.test(event.url)) event.preventDefault();
    });
    contents.setWindowOpenHandler(({ url, referrer }) => {
      // An app window only for the UI's own page that the UI itself opens (its address as the referrer): never for an
      // iframe's (an MCP App's, an embed's) window.open, whose link leaves the app like any other.
      const fromUi = !!referrer?.url && originOf(referrer.url) === this.target.origin;
      if (fromUi && this.isUiPage(url)) this.openAppWindow(url);
      else if (fromUi && this.isApiUrl(url)) downloadWithSignIn(contents, url);
      else this.leave(contents, url);
      return { action: "deny" };
    });
    contents.on("will-attach-webview", (event) => event.preventDefault());
    if (isDevelopment) contents.on("before-input-event", (_event, input) => input.type === "keyDown" && input.key === "F12" && contents.toggleDevTools());
  }
}
