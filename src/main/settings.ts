import fs from "node:fs";
import path from "node:path";
import { app } from "electron";
import type { ChatNotificationSettings, LocalClientKind, StoppedFromAccount, UiSource } from "../shared/bridge";
import { DEFAULT_SERVER } from "../shared/servers";
import { normalizeServerOrigin } from "./http";
import { computerLabel } from "./this-computer";

/** What the app remembers between runs: <userData>/settings.json. Nothing secret lives here;
 * the sign-in stays in the machine's shared otti configuration. */
export interface StoredSettings {
  /** The server the window shows: DEFAULT_SERVER until the person chooses another. */
  server: string;
  /** The servers the app keeps, in the order they joined: each one signed in keeps its notifications, its count of
   * what needs the person and the clients started for it, whichever server the window shows. The shown server joins
   * once it is signed in; Remove Server and the app's Sign out take one out. */
  servers: string[];
  /** The servers the picker offers, most recent first. */
  recentServers: string[];
  /** Where a build from source takes its UI; official builds always show the server's web app. */
  ui: UiSource;
  window: { x?: number; y?: number; width: number; height: number; maximized: boolean } | null;
  /** Per server origin: the clients to start whenever the app starts. */
  autoStart: Record<string, Partial<Record<LocalClientKind, boolean>>>;
  /** Per server origin: the clients that their settings on the server shut down or removed, and when. The app doesn't
   * start them with itself until they are started here again. */
  stoppedFromAccount: Record<string, Partial<Record<LocalClientKind, { stop: StoppedFromAccount; at: string }>>>;
  /** Per server origin: the worker label last used. */
  workerLabels: Record<string, string>;
  /** Per server origin: the label of the app's remote where it isn't `<computer name>-remote` (`withWindowsRemotes`). */
  remoteLabels: Record<string, string>;
  /** Per server origin, on Windows: the folder where the app's worker keeps the projects, once the person chose it or the
   * worker started there (worker-folder.ts). */
  workerFolders: Record<string, string>;
  /** Per server origin, on Windows: where the clients run for which the person ever chose WSL. The others run in Windows
   * itself. */
  places: Record<string, Partial<Record<LocalClientKind, ClientPlace>>>;
  /** Per server origin: who the sign-in was the last time the server answered (no secrets), so the
   * app shows the person as signed in while the server is out of reach. */
  knownAccounts: Record<string, unknown>;
  /** Per server origin: what the person lets it install and run here, by its packages, and the registry they come from. */
  clientConsent: Record<string, { registry: string; packages: string[] }>;
  /** Whether the person wants the app to open at login; null until they chose: then it does while a client starts with it
   * (open-at-login.ts). */
  openAtLogin: boolean | null;
  /** The program that the app put into the system's list of what opens at login; null while it isn't there. */
  loginItem: string | null;
  /** What the app notifies of in the chats: everything, until the person turns some or all of it off. */
  chatNotifications: ChatNotificationSettings;
  badge: boolean;
  /** The one-time hint that closing the window keeps the app in the tray. */
  trayHintShown: boolean;
  /** The newest app version a notification announced (each version is announced once). */
  updateNotified: string | null;
  /** Restart into a new version by itself once nothing runs here (auto-update.ts): on unless turned off. */
  updateAutomatically: boolean;
  /** The version the app last restarted into by itself: one that didn't install then isn't tried by itself again. */
  autoUpdateTried: string | null;
  /** Since when a newer version has waited for the app to restart into it by itself, and for which running version: the
   * app says so once that has taken long. */
  updateWaiting: { from: string; since: string } | null;
  /** What a restart into an update stopped and showed, for the next start to put back once. */
  afterRestart: AfterRestart | null;
  /** What opens folders (Open in editor): VS Code, or the application the person chose in the app's dialog, which
   * stays remembered while VS Code is used. */
  editor: { use: "vscode" | "application"; application: { name: string; path: string } | null };
}

const defaults = (): StoredSettings => ({
  server: DEFAULT_SERVER,
  servers: [],
  recentServers: [],
  ui: { source: "server", local: null },
  window: null,
  autoStart: {},
  stoppedFromAccount: {},
  workerLabels: {},
  remoteLabels: {},
  workerFolders: {},
  places: {},
  knownAccounts: {},
  clientConsent: {},
  openAtLogin: null,
  loginItem: null,
  chatNotifications: { enabled: true, questions: true, messages: true, finished: true, attention: true },
  badge: true,
  trayHintShown: false,
  updateNotified: null,
  updateAutomatically: true,
  autoUpdateTried: null,
  updateWaiting: null,
  afterRestart: null,
  editor: { use: "vscode", application: null },
});

/** Where a client runs that can run in WSL: in the distribution `chosen`, or in Windows itself (null). `known`: what the app
 * last found in each distribution that it ran in, since one that doesn't run isn't started only to ask. */
export interface ClientPlace {
  chosen: string | null;
  known: Record<string, KnownPlace>;
}

export interface KnownPlace {
  /** The app's folder there. */
  folder: string;
  /** The version of the client that is installed there. */
  version?: string;
  /** The worker connected from there: its folder holds the projects. */
  used?: true;
  /** The app keeps a sign-in there: its own, for the worker and the remote, or Octomerge Connect's. It goes with a sign-out. */
  signIn?: true;
}

/** What a restart into an update left to put back. */
export interface AfterRestart {
  /** When the app stopped for it (ISO 8601). */
  at: string;
  /** Per server origin: the clients the app ran then. */
  clients: Record<string, LocalClientKind[]>;
  /** Whether the window showed, and the page it showed. */
  window: boolean;
  page: string | null;
  /** The app restarted by itself: the window comes back without taking the focus, unless it was in front. */
  automatic: boolean;
  /** A window of the app was in front. */
  front: boolean;
}

function settingsFile(): string {
  return path.join(app.getPath("userData"), "settings.json");
}

let cached: StoredSettings | null = null;

/** A stored server: an origin as the server picker saves it; anything else (none, or a file edited by hand) is the
 * default server. */
function storedServer(value: unknown): string {
  if (typeof value !== "string") return DEFAULT_SERVER;
  try {
    return normalizeServerOrigin(value) === value ? value : DEFAULT_SERVER;
  } catch {
    return DEFAULT_SERVER;
  }
}

/** The servers the app keeps: origins as the picker saves them, each once. Settings from before the app kept several
 * servers keep the one they showed. */
function storedServers(value: unknown, server: string): string[] {
  if (!Array.isArray(value)) return [server];
  const origins = value.filter((item): item is string => typeof item === "string" && storedServer(item) === item);
  return [...new Set(origins)].slice(0, MAX_SERVERS);
}

/** How many servers the app keeps at most. */
export const MAX_SERVERS = 10;

/** The stored editor: an application only with a name and an absolute path (it is checked again when it opens). */
function storedEditor(value: unknown): StoredSettings["editor"] {
  const raw = value && typeof value === "object" ? (value as { use?: unknown; application?: unknown }) : {};
  const chosen = raw.application && typeof raw.application === "object" ? (raw.application as { name?: unknown; path?: unknown }) : null;
  const application =
    chosen && typeof chosen.name === "string" && chosen.name.trim() && chosen.name.length <= 60 && typeof chosen.path === "string" && chosen.path.length <= 4096 && path.isAbsolute(chosen.path)
      ? { name: chosen.name.trim(), path: chosen.path }
      : null;
  return { use: raw.use === "application" && application ? "application" : "vscode", application };
}

/** The stored record of a restart into an update: known clients, per server. */
function storedAfterRestart(value: unknown): AfterRestart | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<AfterRestart>;
  if (typeof raw.at !== "string" || Number.isNaN(Date.parse(raw.at))) return null;
  const clients: AfterRestart["clients"] = {};
  for (const [origin, kinds] of Object.entries(raw.clients && typeof raw.clients === "object" ? raw.clients : {}))
    if (Array.isArray(kinds)) clients[origin] = CLIENT_KINDS.filter((kind) => kinds.includes(kind));
  return { at: raw.at, clients, window: raw.window === true, page: typeof raw.page === "string" && raw.page.length <= 2048 ? raw.page : null, automatic: raw.automatic === true, front: raw.front === true };
}

/** The stored folders of the app's worker, per server: absolute paths only. */
function storedFolders(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object") return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length <= 4096 && path.isAbsolute(entry[1])));
}

/** The stored places of the clients, per server: distributions with an absolute path of the app's folder there. */
function storedPlaces(value: unknown): StoredSettings["places"] {
  const places: StoredSettings["places"] = {};
  if (!value || typeof value !== "object") return places;
  const nameOf = (name: unknown): name is string => typeof name === "string" && !!name && name.length <= 100;
  for (const [origin, kinds] of Object.entries(value as Record<string, Partial<Record<LocalClientKind, Partial<ClientPlace>>> | null>))
    for (const kind of CLIENT_KINDS) {
      const place = kinds?.[kind];
      if (!place || typeof place !== "object") continue;
      const known = Object.entries(place.known && typeof place.known === "object" ? place.known : {}).flatMap(([name, found]): Array<[string, KnownPlace]> =>
        nameOf(name) && typeof found?.folder === "string" && found.folder.startsWith("/")
          ? [[name, { folder: found.folder, ...(typeof found.version === "string" ? { version: found.version } : {}), ...(found.used === true ? { used: true } : {}), ...(found.signIn === true ? { signIn: true } : {}) }]]
          : [],
      );
      (places[origin] ??= {})[kind] = { chosen: nameOf(place.chosen) ? place.chosen : null, known: Object.fromEntries(known) };
    }
  return places;
}

const CHAT_SWITCHES = ["enabled", "questions", "messages", "finished", "attention"] as const satisfies ReadonlyArray<keyof ChatNotificationSettings>;

/** The stored switches of the notifications from chats, each on unless it was turned off. The settings of an app that
 * notified only of what a chat asks have that one switch (`notifyQuestions`): whoever turned it off wants to hear nothing
 * of the chats. */
function storedChatNotifications(raw: { chatNotifications?: unknown; notifyQuestions?: unknown }): ChatNotificationSettings {
  const stored = raw.chatNotifications && typeof raw.chatNotifications === "object" ? (raw.chatNotifications as Record<string, unknown>) : { enabled: raw.notifyQuestions };
  return Object.fromEntries(CHAT_SWITCHES.map((name) => [name, stored[name] !== false])) as unknown as ChatNotificationSettings;
}

/** The switches of the notifications from chats that a page changes: those it names, or, from a page that knows only
 * `notifyQuestions`, whether the app notifies of what a chat asks. */
export function chatNotificationChange(value: { chatNotifications?: unknown; notifyQuestions?: unknown } | null | undefined): Partial<ChatNotificationSettings> {
  const named = value?.chatNotifications && typeof value.chatNotifications === "object" ? (value.chatNotifications as Record<string, unknown>) : {};
  const change: Partial<ChatNotificationSettings> = Object.fromEntries(CHAT_SWITCHES.filter((name) => typeof named[name] === "boolean").map((name) => [name, named[name]]));
  if (value?.notifyQuestions === true) return { ...change, enabled: true, questions: true };
  return value?.notifyQuestions === false ? { ...change, questions: false } : change;
}

const CLIENT_KINDS: readonly LocalClientKind[] = ["worker", "remote", "browser", "connect"];

function storedUpdateWaiting(value: unknown): StoredSettings["updateWaiting"] {
  const raw = value && typeof value === "object" ? (value as { from?: unknown; since?: unknown }) : {};
  return typeof raw.from === "string" && raw.from.length <= 50 && typeof raw.since === "string" && !Number.isNaN(Date.parse(raw.since)) ? { from: raw.from, since: raw.since } : null;
}

/** The stored clients that their account's settings stopped: known clients with a known reason. */
function storedStops(value: unknown): StoredSettings["stoppedFromAccount"] {
  const stops: StoredSettings["stoppedFromAccount"] = {};
  if (!value || typeof value !== "object") return stops;
  for (const [origin, kinds] of Object.entries(value as Record<string, unknown>)) {
    if (!kinds || typeof kinds !== "object") continue;
    for (const kind of CLIENT_KINDS) {
      const entry = (kinds as Record<string, { stop?: unknown; at?: unknown } | undefined>)[kind];
      if (entry?.stop === "shutdown" || entry?.stop === "removal") (stops[origin] ??= {})[kind] = { stop: entry.stop, at: typeof entry.at === "string" ? entry.at : "" };
    }
  }
  return stops;
}

/** The stored choice whether the app opens at login. An app from before `loginItem` kept `false` for no choice too: where
 * it ran something for agents, that stays, and elsewhere nobody has chosen yet. */
function storedOpenAtLogin(raw: Partial<StoredSettings>): boolean | null {
  if (typeof raw.openAtLogin !== "boolean") return null;
  const ranHere = [raw.clientConsent, raw.workerLabels].some((kept) => Object.keys(kept ?? {}).length > 0);
  return raw.openAtLogin || "loginItem" in raw || ranHere ? raw.openAtLogin : null;
}

function sanitize(value: unknown): StoredSettings {
  const base = defaults();
  if (!value || typeof value !== "object") return base;
  const raw = value as Partial<StoredSettings>;
  const ui = raw.ui && typeof raw.ui === "object" ? raw.ui : base.ui;
  const server = storedServer(raw.server);
  return {
    server,
    servers: storedServers(raw.servers, server),
    recentServers: Array.isArray(raw.recentServers) ? raw.recentServers.filter((item): item is string => typeof item === "string").slice(0, 10) : [],
    ui: {
      source: ui.source === "local" ? "local" : "server",
      local: typeof ui.local === "string" ? ui.local : null,
    },
    window:
      raw.window && typeof raw.window === "object" && typeof raw.window.width === "number" && typeof raw.window.height === "number"
        ? {
            width: raw.window.width,
            height: raw.window.height,
            maximized: raw.window.maximized === true,
            ...(typeof raw.window.x === "number" ? { x: raw.window.x } : {}),
            ...(typeof raw.window.y === "number" ? { y: raw.window.y } : {}),
          }
        : null,
    autoStart: raw.autoStart && typeof raw.autoStart === "object" ? raw.autoStart : {},
    stoppedFromAccount: storedStops(raw.stoppedFromAccount),
    workerLabels: raw.workerLabels && typeof raw.workerLabels === "object" ? raw.workerLabels : {},
    remoteLabels: raw.remoteLabels && typeof raw.remoteLabels === "object" ? raw.remoteLabels : {},
    workerFolders: storedFolders(raw.workerFolders),
    places: storedPlaces(raw.places),
    knownAccounts: raw.knownAccounts && typeof raw.knownAccounts === "object" ? raw.knownAccounts : {},
    clientConsent: raw.clientConsent && typeof raw.clientConsent === "object" ? raw.clientConsent : {},
    openAtLogin: storedOpenAtLogin(raw),
    loginItem: typeof raw.loginItem === "string" ? raw.loginItem : null,
    chatNotifications: storedChatNotifications(raw),
    badge: raw.badge !== false,
    trayHintShown: raw.trayHintShown === true,
    updateNotified: typeof raw.updateNotified === "string" && raw.updateNotified.length <= 50 ? raw.updateNotified : null,
    updateAutomatically: raw.updateAutomatically !== false,
    autoUpdateTried: typeof raw.autoUpdateTried === "string" && raw.autoUpdateTried.length <= 50 ? raw.autoUpdateTried : null,
    updateWaiting: storedUpdateWaiting(raw.updateWaiting),
    afterRestart: storedAfterRestart(raw.afterRestart),
    editor: storedEditor(raw.editor),
  };
}

/**
 * Until 0.1.17 what the app ran as its worker on Windows was a remote. It stays that one, with its label: what these
 * settings keep for the kind `worker` is the remote's, down to what a restart into this version stopped. So the
 * computer is in the account's list as before, and no worker starts by itself after an update that nobody saw.
 */
function withWindowsRemotes(from: StoredSettings): StoredSettings {
  const { autoStart, stoppedFromAccount, workerLabels, remoteLabels, clientConsent, afterRestart } = from;
  const restarted = afterRestart?.clients ?? {};
  for (const origin of new Set([autoStart, stoppedFromAccount, workerLabels, clientConsent, restarted].flatMap((kept) => Object.keys(kept)))) {
    const { worker: starts, ...others } = autoStart[origin] ?? {};
    const { worker: stopped, ...otherStops } = stoppedFromAccount[origin] ?? {};
    const allowed = clientConsent[origin]?.packages.some((name) => /-worker$/.test(name));
    if (starts === undefined && !stopped && !workerLabels[origin] && !allowed && !restarted[origin]?.includes("worker")) continue;
    remoteLabels[origin] = workerLabels[origin] ?? computerLabel("desktop", "desktop");
    delete workerLabels[origin];
    if (starts !== undefined) autoStart[origin] = { ...others, remote: starts };
    if (stopped) stoppedFromAccount[origin] = { ...otherStops, remote: stopped };
    if (restarted[origin]) restarted[origin] = restarted[origin].map((kind) => (kind === "worker" ? "remote" : kind));
  }
  return from;
}

export function settings(): StoredSettings {
  if (cached) return cached;
  let saved: unknown = null;
  try {
    saved = JSON.parse(fs.readFileSync(settingsFile(), "utf8"));
  } catch {
    // The first run, or a damaged file.
  }
  cached = sanitize(saved);
  // Settings that this version saved name the remotes.
  if (process.platform === "win32" && saved && typeof saved === "object" && !("remoteLabels" in saved)) {
    cached = withWindowsRemotes(cached);
    updateSettings(() => undefined);
  }
  return cached;
}

/** The app's folder in every WSL distribution that a client ran in. */
export function foldersInWsl(): Record<string, string> {
  const places = Object.values(settings().places).flatMap((kinds) => Object.values(kinds));
  return Object.fromEntries(places.flatMap(({ known }) => Object.entries(known).map(([distribution, { folder }]) => [distribution, folder])));
}

let listener: (() => void) | null = null;

/** Calls `changed` after every change of the settings from now on. */
export function onSettings(changed: () => void): void {
  listener = changed;
}

/** Changes the settings and saves them at once (atomically: a temporary file renamed into place). */
export function updateSettings(change: (current: StoredSettings) => void): StoredSettings {
  const next = structuredClone(settings());
  change(next);
  cached = next;
  const file = settingsFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, file);
  } catch {
    // The app keeps working with the settings in memory.
  }
  listener?.();
  return settings();
}

/** Whether the person let `origin` install and run `packages` here from `registry`: they started a client that installs
 * them, or allowed the macOS VM tool in its dialog, which asks again once the registry changed. */
export function consentCovers(origin: string, registry: string, packages: string[]): boolean {
  const given = settings().clientConsent[origin];
  return !!given && given.registry === registry && packages.every((name) => given.packages.includes(name));
}

/** Keeps that the person lets `origin` install and run `packages` from `registry`, with what they let in before from the
 * same registry. Settings can withdraw it (`withdrawConsent`). */
export function rememberConsent(origin: string, registry: string, packages: string[]): void {
  updateSettings((current) => {
    const previous = current.clientConsent[origin];
    const kept = previous && previous.registry === registry ? previous.packages : [];
    current.clientConsent[origin] = { registry, packages: [...new Set([...kept, ...packages])].sort() };
  });
}

/** Withdraws what `origin` may install and run here. Its worker doesn't come back with the next sign-in unless the person
 * chooses it there. */
export function withdrawConsent(origin: string): void {
  updateSettings((current) => {
    delete current.clientConsent[origin];
    delete current.stoppedFromAccount[origin];
    current.autoStart[origin] = { worker: false };
  });
}
