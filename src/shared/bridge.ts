/**
 * The desktop app's bridge: how the UI the window shows reaches the main process. The preload script
 * exposes an object of this shape as `window.otti` with contextBridge, in the main frame only; the
 * page never gets Node, Electron or the account's token.
 *
 * What the window shows:
 * - "server": the connected server's own web app, loaded from its origin (`https://<server>/`), so
 *   the UI always matches the server. Official builds always show it.
 * - "local": a fork's UI (a folder, an `http://localhost` development server, or another server's
 *   web app), served by the app's UI host on this computer. Only builds from source offer it.
 * - "shell": the app's own small page: the server picker, or why the server's web app can't be shown (it can't be
 *   reached, it moved, it didn't start in the app).
 *
 * The web app's requests to its own `/api/` reach the server through the main process, which adds
 * the sign-in's token to those of the trusted page's main frame only: the page calls the API as it
 * does in a browser (fetch, server-sent events, WebSockets, images, downloads), with no cookie. The
 * bridge is for what only the app can do: the sign-in, this computer's clients, native features and
 * the app's settings.
 *
 * The main process accepts bridge calls only from the main frame of a window it loaded with a page
 * it trusts (the connected server's origin, the UI host, or the shell page) and rejects any other
 * sender.
 *
 * Versioning: `BRIDGE_VERSION` increases when a call or event is added or changes. A UI checks
 * `info().bridgeVersion` and `info().capabilities`, and asks the person to update the app when the
 * app is older than it needs.
 *
 * - 2: `checkForUpdates` and `installUpdate` (capability "update-install"), the updater's state in
 *   `UpdateStatus`, and the Settings section a "navigate" event may name.
 * - 3: the web app is the UI. `api`, `upload`, `setBadge`, `rendererSettings` and
 *   `setRendererSettings` and the change feed's events are gone (the page calls the API itself);
 *   `uiSource` and `setUiSource` (capability "ui-source"), `chooseServer`, `DesktopInfo.ui` and
 *   `ServerAccount.problem` are new.
 * - 4: the worker's `LocalClientStatus.otherWorkersHere`: the account's other workers that run on
 *   this computer. A UI reads its absence (an older app) as none.
 * - 5: where this computer's workers keep the account's projects (`LocalClientStatus.workspace`,
 *   `otherWorkersHere[].workspace`); `openPath` also shows folders of a workspace in WSL; the editor
 *   (capability "editor": `AppSettings.editor`, `chooseEditor`, `openInEditor`). A UI reads the
 *   absence of `workspace` (an older app) as unknown.
 * - 6: `LocalClientStatus.stoppedFromAccount`: a client that stopped because its settings on the
 *   server shut it down or removed it is "stopped", not "failed", and the app doesn't start it with
 *   itself until it is started again. A UI reads its absence (an older app) as null.
 * - 7: this Mac's macOS VMs (capability "macos-vms", on a Mac with Apple silicon: `macosVms`,
 *   `startMacosVm`, `stopMacosVm`, `deleteMacosVm`, `openMacosVmSetup` and the "macos-vms" event).
 * - 8: whether this computer is kept awake while agents work on it (capability "keep-awake": `keepAwake`,
 *   `setKeepAwake` and the "keep-awake" event).
 * - 9: a sign-in without a code (`SignInState`'s `userCode` is null then).
 * - 10: one question for Octomerge Connect and the worker together (capability "start-together", on macOS and Linux:
 *   `startTogether`), and whether a sign-in signs in this computer's coding agents too (`SignInState`'s `agents`). With an
 *   app without the capability a UI starts each, and the app asks for each.
 * - 11: this computer's remote as a client of its own (capability "local-remote", on Windows from 0.1.18 on: the kind
 *   `remote`), and the label of a worker or remote that doesn't run (`LocalClientStatus.label`).
 * - 12: `startTogether` covers the browser too, and the browser opens its Chrome when an agent first needs it (capability
 *   "chrome-when-needed").
 * - 13: updating by itself (capability "auto-update": `AppSettings.updateAutomatically`, `UpdateStatus.unattended`), the
 *   update state "restarting", and `installUpdate` downloading a newer version than the downloaded one first.
 * - 14: what the app notifies of in the chats, each kind with a switch and one over all of them (capability
 *   "chat-notifications": `AppSettings.chatNotifications`). An app without it notifies only of what a chat asks
 *   (`notifyQuestions`). A "navigate" event may name a message that the chat's agent sent the person, to show in full.
 * - 15: the app no longer asks before it installs a client. A click or key press of the person's that starts one is
 *   enough, and without it a page can't start one that they never started here. `signIn` takes what they chose beside its
 *   button (`SignInOptions`, capability "start-at-sign-in"), and the app itself then starts that, and the coding agents
 *   they authorized along with it: `startTogether` is gone. On Windows the person can choose the folder of the worker
 *   (capability "worker-folder": `LocalClientStatus.folder`, `chooseWorkerFolder`). A "navigate" event may name something
 *   that the person has to do in the chat, to show unfolded.
 * - 16: on Windows, the worker, the remote and Octomerge Connect can run in a WSL distribution (capability "wsl":
 *   `LocalClientStatus.place`, `chooseClientPlace`).
 * - 17: until the person chooses, the app opens at login while a client starts with it (`AppSettings.openAtLoginUndecided`).
 *
 * Owners: the main process implements it (src/main/**, src/preload/**); the UIs consume it (the web
 * app, the shell page). Change it only together.
 */

export const BRIDGE_VERSION = 17;

/** The capabilities this app offers; UIs feature-check against them. */
export type DesktopCapability =
  /** `clients`, `startClient`, `stopClient`, `setClientAutoStart`, `clientLog`. */
  | "local-clients"
  /** The client `remote`: this computer's remote, beside its worker or without it. An app for Windows without it (until
   * 0.1.17) runs a remote as its worker, which keeps no projects. */
  | "local-remote"
  | "context-menu"
  | "notifications"
  /** `openPath`: reveals a local file in its folder. */
  | "local-files"
  | "app-settings"
  | "updates"
  /** `checkForUpdates` and `installUpdate`. */
  | "update-install"
  /** Updating by itself: `AppSettings.updateAutomatically` and `UpdateStatus.unattended`. */
  | "auto-update"
  /** `uiSource` and `setUiSource`: a build from source can show a fork's UI. */
  | "ui-source"
  /** `AppSettings.editor`, `chooseEditor` and `openInEditor`: opens folders of this computer's workspaces in an editor. */
  | "editor"
  /** `macosVms`, `startMacosVm`, `stopMacosVm`, `deleteMacosVm`, `openMacosVmSetup`: this Mac's macOS VMs. Only on a
   * Mac with Apple silicon. */
  | "macos-vms"
  /** `keepAwake` and `setKeepAwake`: whether this computer is kept awake while agents work on it. */
  | "keep-awake"
  /** `signIn`'s options and `LocalClientStatus.startAtSignIn`: whether the person lets their agents work on this computer as
   * they sign in, which starts its worker. An app without it asks in its own dialog before it installs a client. */
  | "start-at-sign-in"
  /** `LocalClientStatus.folder` and `chooseWorkerFolder`: the person can choose where the worker keeps their projects. Only
   * on Windows. */
  | "worker-folder"
  /** `LocalClientStatus.place` and `chooseClientPlace`: the worker, the remote and Octomerge Connect can run in a WSL
   * distribution. Only on Windows. */
  | "wsl"
  /** The browser opens its Chrome when an agent first needs it, not when the browser starts. */
  | "chrome-when-needed"
  /** `AppSettings.chatNotifications`: what the app notifies of in the chats, kind by kind. */
  | "chat-notifications";

export type DesktopPlatform = "darwin" | "win32" | "linux";

/** What the window shows (see above). */
export type DesktopUiKind = "server" | "local" | "shell";

export interface DesktopInfo {
  bridgeVersion: number;
  capabilities: DesktopCapability[];
  /** The app's version (package version; "0.0.0-development" for a development build). */
  appVersion: string;
  /** "official": a release its maintainers build (OTTI_DESKTOP_BUILD=official at build time);
   * "fork": any other build from source, the default; "development": `bun run dev`. */
  build: "official" | "fork" | "development";
  platform: DesktopPlatform;
  arch: string;
  /** What the window shows, and why it isn't what the settings ask for (in words; null when it is). */
  ui: { kind: DesktopUiKind; notice: string | null };
  /** Whether this app checks for updates (official builds only). */
  updates: boolean;
  hostname: string;
}

/** The app's own settings, kept by the main process. */
export interface AppSettings {
  /** Whether the system opens the app (in the tray) when the person logs in to this computer. */
  openAtLogin: boolean;
  /** Nobody chose that yet, here or in the system's own settings: the app opens at login while a client starts with it, and
   * not otherwise. Absent from earlier apps, which open at login only where the person turned it on. */
  openAtLoginUndecided?: boolean;
  /** Whether this platform and build can start the app at login. */
  openAtLoginSupported: boolean;
  /** Whether the app notifies of what a chat newly asks: `chatNotifications`' `questions`, while its `enabled` is on.
   * Changing it changes those. The only switch of an app without the "chat-notifications" capability. */
  notifyQuestions: boolean;
  /** What the app notifies of in the chats of every server it keeps, while its window isn't in front. Absent from apps
   * without the "chat-notifications" capability. */
  chatNotifications?: ChatNotificationSettings;
  /** Show the count of chats that need the person on the dock or taskbar icon and the tray icon. */
  badge: boolean;
  /** The servers whose clients the person started on this computer, which lets each install and run them here, with the
   * registry and packages it installs. */
  clientConsent: Array<{ server: string; registry: string; packages: string[] }>;
  /** What opens folders (Open in editor). Absent from apps without the "editor" capability. */
  editor?: EditorSettings;
  /** Restart into a new version by itself, once no agent works on this computer and no window of the app has been in
   * front for a few minutes. Counts only where `UpdateStatus.unattended`. Absent from apps without the "auto-update"
   * capability. */
  updateAutomatically?: boolean;
}

/** The app's switches for its notifications from chats. `enabled` is the one over all of them: while it is off, the app
 * tells nothing of the chats, and the others keep what they say. `questions`: an agent asks something. `messages`: an
 * agent's own message. `finished`: a task finished and nobody looked at its chat for half a minute. `attention`: a chat
 * stopped without being asked to. */
export interface ChatNotificationSettings {
  enabled: boolean;
  questions: boolean;
  messages: boolean;
  finished: boolean;
  attention: boolean;
}

/** What opens this computer's folders in an editor: Visual Studio Code, by its `vscode://` links, or an application
 * the person chose in the app's own dialog (a page never names a program). */
export interface EditorSettings {
  /** The one Open in editor uses. "application" only while one was chosen. */
  use: "vscode" | "application";
  /** Whether something on this computer opens `vscode://` links: Visual Studio Code is installed. */
  vscode: boolean;
  /** The application the person chose: what the menus call it (theirs to change), where it is (an .app on macOS, an
   * .exe on Windows, a program on Linux), and whether it is still there. Kept while VS Code is used. */
  application: { name: string; path: string; available: boolean } | null;
}

/** Whether a newer version of the app exists, and what the app's updater is doing. The fields
 * after `downloadUrl` come from apps with the "update-install" capability. */
export interface UpdateStatus {
  /** Whether this app checks at all (official builds only; forks and development builds never do). */
  checks: boolean;
  current: string;
  /** The newest version the update feed (or, until it answers, the server) knows of, or null. */
  latest: string | null;
  available: boolean;
  /** Where to download it by hand: the package that fits how this copy was installed. */
  downloadUrl: string | null;
  /** How this copy updates: "automatic" downloads in the background and installs on Restart to
   * update; "manual" only says that a newer version exists (a .deb or .tar.gz, the Windows .zip, an
   * unsigned Mac build); "none" never (forks and development builds). */
  mode?: "automatic" | "manual" | "none";
  /** Why this copy updates by hand, in words; null otherwise. */
  modeReason?: string | null;
  /** "restarting": the app stops the clients it runs, then restarts into `ready`. */
  state?: "idle" | "checking" | "downloading" | "ready" | "restarting" | "error";
  /** Percent downloaded, while downloading. */
  progress?: number | null;
  /** The downloaded version that Restart to update installs. */
  ready?: string | null;
  /** When the update feed last answered (ISO 8601). */
  checkedAt?: string | null;
  /** Why the last check or download failed, in words. */
  error?: string | null;
  /** Whether this copy can restart into a new version with nobody at it (capability "auto-update"): an automatic one,
   * and not a Windows installation for all users, whose installer asks for an administrator. */
  unattended?: boolean;
}

/** The server the app is connected to, and who is signed in there. */
export interface ServerAccount {
  /** The server's origin, such as https://octomerge.dev (a new install's, until the person chooses another). */
  baseUrl: string;
  signedIn: boolean;
  user: { id: string; name: string; email: string; handle: string; image: string | null } | null;
  /** The sign-in's scopes, as `GET /api/otti/auth/status` reports them. */
  scopes: string[];
  /** Whether the sign-in can run this computer's worker (Full access). */
  canRunWorker: boolean;
  /** Where the sign-in lives: the machine's shared otti configuration (also used by otti,
   * otti-worker and otti-browser on this computer). */
  credentialFile: string | null;
  /** Recently used servers, most recent first (for the server picker). A server's own web app sees
   * only its own server here. */
  recentServers: string[];
  /** Why the sign-in couldn't be checked just now (the server out of reach), in words; null when it was. */
  problem: string | null;
}

export type SignInState =
  | { state: "idle" }
  | {
      state: "waiting";
      /** The code that the page in the browser shows too, for the person to compare. Null where the page asks without
       * one (from bridge 9, with a server that has that page) and brings the answer back to the app by itself. */
      userCode: string | null;
      verificationUri: string;
      /** The page that asks the person, which the app opened. */
      verificationUriComplete: string;
      expiresAt: string;
      /** Whether this computer's coding agents get their sign-in along with the app. Absent from apps before bridge 10,
       * whose page's address says it (`agents`). */
      agents?: boolean;
    }
  | { state: "approved"; account: ServerAccount }
  | { state: "failed"; reason: "denied" | "expired" | "error"; message: string };

/** `remote`: beside the worker, or without it (capability "local-remote"). */
export type LocalClientKind = "worker" | "remote" | "browser" | "connect";

export type LocalClientState =
  | "unavailable" /** this platform or setup can't run it (reason in lastError) */
  | "not-installed"
  | "installing"
  | "stopped"
  | "starting"
  | "running"
  | "stopping"
  | "failed"
  | "external"; /** another process, started outside the app, holds the app's own worker's state */

/** Why a client stopped by itself on purpose: its settings on the server (or otti) shut it down, or removed it from
 * the account. It said so in its output, and exited with code 78, which a refused sign-in also uses. */
export type StoppedFromAccount = "shutdown" | "removal";

/** A client the app runs on this computer for the connected server. */
export interface LocalClientStatus {
  kind: LocalClientKind;
  state: LocalClientState;
  /** The installed version, and the server's target release. */
  version: string | null;
  targetVersion: string | null;
  pid: number | null;
  /** The label the server knows it by. A worker's or remote's also while it doesn't run: the one it starts with (from
   * bridge 11; null then from earlier apps). */
  label: string | null;
  startedAt: string | null;
  /** Why it failed or can't run, in words; while it runs, what its card says beside that. */
  lastError: string | null;
  /** While it is "stopped" because its settings on the server shut it down or removed it from the account; null
   * otherwise (`lastError` is then null too: it didn't fail). The app keeps it stopped, also across its own restarts,
   * until it is started here again. Absent from apps that predate it. */
  stoppedFromAccount?: StoppedFromAccount | null;
  /** Start it whenever the app starts (per server). */
  autoStart: boolean;
  /** The worker's status only: the account's other workers on the connected server that run on this computer,
   * started outside the app, on the computer itself or in one of its WSL distributions (`wsl`, the distribution's
   * name). Lists mark them "this computer", for information: they never keep the app from starting its own worker.
   * `workspace`: where the worker keeps the account's workspace (`projects/<slug>/<branch>` in it), as this computer
   * reaches it (`\\wsl.localhost\<name>\…` in WSL); null for a remote, which holds none. Absent from apps that
   * predate them. */
  otherWorkersHere?: Array<{ label: string; wsl: string | null; workspace?: string | null }>;
  /** The worker's status only: where the app's own worker keeps the account's workspace while it runs
   * (`projects/<slug>/<branch>` in it); null while it runs none (stopped, before its first copy, or where it is
   * a remote, as in an app for Windows until 0.1.17). Absent from apps that predate it. */
  workspace?: string | null;
  /** The worker's status only (capability "start-at-sign-in"): whether it starts after the next sign-in unless the person
   * chooses otherwise there. It does until they decide, and then as they last did. Null on a computer that is set up
   * without it, such as one that they use as a remote alone: the sign-in then asks nothing, and brings back what is set to
   * start with the app. */
  startAtSignIn?: boolean | null;
  /** The worker's status only (capability "worker-folder"): the folder it keeps its copy of the projects in, and whether it
   * has started there (`used`). Until it has, what starts it shows the folder, so that the person can choose first. */
  folder?: { path: string; used: boolean };
  /** Of the worker, the remote and Octomerge Connect (capability "wsl"), where this computer has a WSL distribution for them:
   * the one it runs in, or null for Windows itself, and those it can run in, the default one first. */
  place?: { wsl: string | null; choices: string[] };
}

/** What the person chose beside the sign-in's button. */
export interface SignInOptions {
  /** Whether they let their agents work on this computer. Its worker then starts once they are signed in, and with the app
   * from then on; an account without a computer that keeps its projects gets its agents' browser along with it. That takes
   * their click or key press, as every first start does. `false`: the app asks for no sign-in of their coding agents, and
   * nothing that agents use here starts with the app any more. */
  agentsWorkHere?: boolean;
}

export interface ClientStartOptions {
  /** The worker's label (default: this computer's name followed by `-desktop`). A remote's is always this computer's name
   * followed by `-remote`. */
  label?: string;
}

/** Whether this computer is kept awake while agents work on it: `on`, the computer's own setting, which its worker,
 * browser and Octomerge Connect share, whoever started them; `awakeSince`, since when one of them keeps it awake now (ISO
 * 8601), null while none does. */
export interface KeepAwake {
  on: boolean;
  awakeSince: string | null;
}

/** What the app is doing with a macOS VM: it starts it, shuts it down (or turns it off), or deletes it. */
export type MacosVmAction = "start" | "stop" | "delete";

/** A macOS VM on this Mac, which otti-macos-vm makes and runs. */
export interface MacosVm {
  name: string;
  /** otti-macos-vm's word for what it is doing: "running", "starting", "stopping", "paused", "waiting for unlock"
   * (its saved state can be read once this Mac is unlocked), "busy" (a command holds it), "saved" (paused with its
   * window closed), "stopped", or "not moved" (an earlier version of otti-macos-vm runs it). A UI shows one it
   * doesn't know as it is. */
  state: string;
  /** Who set it up: setup, for the connected server or for another one (which one, the page isn't told), or a person
   * (otti-macos-vm create). */
  setUp: "this-server" | "another-server" | "by-hand";
  /** Setup made it for the connected server and didn't finish: `openMacosVmSetup(name)` goes on with it. */
  unfinished: boolean;
  /** Its worker's label; null for a VM of another server. */
  workerLabel: string | null;
  /** The macOS version it was installed with, such as "27.3.1". */
  macOS: string | null;
  cpuCount: number | null;
  memoryBytes: number | null;
  /** What it takes on this Mac's disk. */
  diskUsedBytes: number | null;
  /** What the app is doing with it now, and how far it is, in words. */
  activity: { action: MacosVmAction; message: string | null } | null;
  /** Why the last thing the app did with it failed, in words; null once the app does another. */
  error: string | null;
  /** macOS in it didn't shut down in time: `stopMacosVm(name, { turnOff: true })` turns it off. */
  canTurnOff: boolean;
}

/** A macOS VM's setup that is under way in the app, or that failed or was stopped (the app's own window starts it
 * and goes on with it). */
export interface MacosVmSetupProgress {
  /** The VM it makes or goes on with. */
  vm: string;
  /** Whether it is for the connected server. Of another server's, a page learns no message. */
  thisServer: boolean;
  state: "running" | "failed" | "stopped";
  /** The step it is in, or failed in, such as "Install macOS". */
  step: string | null;
  /** What the step does, or why setup ended, in words. */
  message: string | null;
  /** How far the step is, from 0 to 1, when setup knows. */
  fraction: number | null;
  stepsDone: number;
  stepsTotal: number;
  /** It waits for the person to approve the VM's sign-in, which the setup window shows. */
  needsApproval: boolean;
}

/** This Mac's macOS VMs, and the setup of one. */
export interface MacosVms {
  /** Whether the app has read them; an event follows once it has. */
  ready: boolean;
  vms: MacosVm[];
  setup: MacosVmSetupProgress | null;
  /** Why the app couldn't ask otti-macos-vm for them just now, in words. */
  error: string | null;
}

/** A native context menu item. Separators have no id. */
export type MenuItem =
  | { type?: "normal"; id: string; label: string; enabled?: boolean; accelerator?: string }
  | { type: "checkbox"; id: string; label: string; checked: boolean; enabled?: boolean }
  | { type: "separator" }
  | { type: "submenu"; label: string; items: MenuItem[] };

export interface NotificationRequest {
  title: string;
  body: string;
  /** Opens this chat when clicked. */
  sessionId?: string;
  /** Replaces an earlier notification with the same tag. */
  tag?: string;
}

/** Where a build from source takes its UI (Settings shows and changes it). Official builds always
 * show the connected server's web app. */
export interface UiSource {
  /** "server": the connected server's own web app; "local": a fork's UI. */
  source: "server" | "local";
  /** For "local": a folder with index.html, an http://localhost development server, or another
   * server's https:// web app (its pages; the API stays the connected server's). */
  local: string | null;
}

/** Events from the main process. */
export type DesktopEvent =
  | { type: "account"; account: ServerAccount }
  | { type: "sign-in"; signIn: SignInState }
  | { type: "clients"; clients: LocalClientStatus[] }
  | { type: "update"; update: UpdateStatus }
  | { type: "app-settings"; settings: AppSettings }
  | { type: "macos-vms"; macosVms: MacosVms }
  | { type: "keep-awake"; keepAwake: KeepAwake }
  /** The tray, a notification, the app menu or a deep link asks the UI to show something. */
  | { type: "navigate"; to: { view: "session"; sessionId: string; notificationId?: string; todoId?: string } | { view: "new-chat" } | { view: "settings"; section?: "about" } | { view: "home" } }
  /** An item of the app menu or tray menu that the UI handles. */
  | { type: "command"; command: "new-chat" | "find" | "settings" | "reload-data" };

export interface OttiDesktopBridge {
  info(): Promise<DesktopInfo>;

  // The server and the sign-in
  account(): Promise<ServerAccount>;
  /** Switches to another server (an origin); the window then shows that server's UI. Only the app's own page does: for
   * another one, the app shows its server picker, as `chooseServer` does. */
  setServer(baseUrl: string): Promise<ServerAccount>;
  /** Shows the app's server picker in the window instead of the page (it lists the servers this computer used, which
   * a server's own web app doesn't learn); keeping the server shows the page's server again. A new install uses the
   * default server, so the picker is for people who mean to use another one. */
  chooseServer(): Promise<void>;
  /** Signs in through the system browser: opens the server's page there, which asks the person, and reports
   * progress as "sign-in" events. Never signs in inside the app. Once signed in, the app starts what `options` say, and
   * this computer's coding agents where the person authorized them too, and sets each to start with the app. */
  signIn(options?: SignInOptions): Promise<SignInState>;
  cancelSignIn(): Promise<void>;
  /** Asks in a native dialog, then revokes the sign-in (POST /api/otti/auth/logout) and forgets
   * it; resolves with the account as it is after (still signed in when the person cancelled). */
  signOut(): Promise<ServerAccount>;

  // Local clients
  clients(): Promise<LocalClientStatus[]>;
  /** Starts a client, and installs it first where it isn't yet. One that the person never started here starts only when
   * their click or key press asked for it; otherwise it stays as it was, without a `lastError`. */
  startClient(kind: LocalClientKind, options?: ClientStartOptions): Promise<LocalClientStatus>;
  stopClient(kind: LocalClientKind): Promise<LocalClientStatus>;
  /** Turning it on for a client that the person never started here takes their click or key press, as its start does. */
  setClientAutoStart(kind: LocalClientKind, autoStart: boolean): Promise<LocalClientStatus>;
  /** Lets the person choose the folder where the worker keeps their projects, in the app's own dialog, while it doesn't run
   * (capability "worker-folder"). Resolves with the worker's status, unchanged when they closed the dialog. */
  chooseWorkerFolder(): Promise<LocalClientStatus>;
  /** Has clients run in a WSL distribution of this computer, or in Windows itself (null), from their next start on, while
   * none of them runs (capability "wsl"). It takes the person's click or key press. */
  chooseClientPlace(kinds: LocalClientKind[], wsl: string | null): Promise<LocalClientStatus[]>;
  /** The client's recent output (the last lines of its log). */
  clientLog(kind: LocalClientKind): Promise<string>;

  // This computer (capability "keep-awake")
  /** Whether it is kept awake while agents work on it; null for a computer that doesn't go to sleep by itself. */
  keepAwake(): Promise<KeepAwake | null>;
  /** Turns that on or off, for every program that runs agents here; resolves with how it stands then. */
  setKeepAwake(on: boolean): Promise<KeepAwake>;

  // This Mac's macOS VMs (capability "macos-vms")
  /** The VMs as the app knows them; it looks again when its last look is a few seconds old, and an event follows what
   * it finds. A UI asks every few seconds while it shows them. */
  macosVms(): Promise<MacosVms>;
  /** Starts a VM in its window; it runs on when the app quits. The app asks the person in its own dialog before it
   * installs otti-macos-vm, and for a VM of another server. Resolves once it is done; a failure is the VM's `error`. */
  startMacosVm(name: string): Promise<MacosVms>;
  /** Shuts macOS in a VM down. `turnOff`: turns the VM off instead, as pulling a plug does, once the person agrees in
   * the app's own dialog. */
  stopMacosVm(name: string, options?: { turnOff?: boolean }): Promise<MacosVms>;
  /** Asks in the app's own dialog whether to move the VM to the Trash or delete it permanently, and whether its worker
   * leaves the account too; shuts it down first when it runs. */
  deleteMacosVm(name: string): Promise<MacosVms>;
  /** Shows the app's own window that sets up a macOS VM, where the person starts it: a new one, or `name`, one whose
   * setup didn't finish. A page starts no setup itself. */
  openMacosVmSetup(name?: string): Promise<void>;

  // Native
  /** Opens an http(s) URL in the system browser. */
  openExternal(url: string): Promise<void>;
  /** Opens a path of the server's web app (such as /settings/sessions) in the system browser, where
   * the person's browser session is: for what only a browser session may do. */
  openWeb(path: string): Promise<void>;
  /** Shows a native context menu at the pointer; resolves with the chosen item's id, or null. */
  contextMenu(items: MenuItem[]): Promise<string | null>;
  notify(notification: NotificationRequest): Promise<void>;
  copyText(text: string): Promise<void>;
  /** Reveals a local file in its folder (for files this computer's worker has; from bridge 5 also a folder of a
   * workspace in WSL). Files are never opened: `reveal` is accepted for compatibility and changes nothing. */
  openPath(path: string, options?: { reveal?: boolean }): Promise<{ ok: boolean; error: string | null }>;
  /** Opens a folder of a workspace on this computer (a branch's checkout) in the editor the settings name. */
  openInEditor(path: string): Promise<{ ok: boolean; error: string | null }>;
  /** Asks in a native dialog for the application that opens folders, and uses it; resolves with the settings
   * (unchanged when the person cancels). */
  chooseEditor(): Promise<AppSettings>;

  // Where the UI comes from (builds from source)
  uiSource(): Promise<UiSource>;
  setUiSource(source: UiSource): Promise<UiSource>;

  // The app
  appSettings(): Promise<AppSettings>;
  /** `editor` chooses between VS Code and the application chosen before; `editorName` renames that application.
   * `chatNotifications` changes the switches it names. */
  setAppSettings(
    settings: Partial<Pick<AppSettings, "openAtLogin" | "notifyQuestions" | "badge" | "updateAutomatically">> & {
      chatNotifications?: Partial<ChatNotificationSettings>;
      editor?: EditorSettings["use"];
      editorName?: string;
    },
  ): Promise<AppSettings>;
  /** Withdraws a server's permission to install and run clients here; its running clients stop. */
  revokeClientConsent(server: string): Promise<AppSettings>;
  updateStatus(): Promise<UpdateStatus>;
  /** Checks the update feed now (official builds), at most every 30 seconds; resolves with the status. */
  checkForUpdates(): Promise<UpdateStatus>;
  /** Restarts the app into the newest version (state "ready"), downloading a newer one than the downloaded one first.
   * The clients the app runs stop, and start again in the new version. */
  installUpdate(): Promise<void>;

  /** Subscribes to events; returns the unsubscribe function. */
  on(listener: (event: DesktopEvent) => void): () => void;
}

declare global {
  interface Window {
    otti?: OttiDesktopBridge;
  }
}
