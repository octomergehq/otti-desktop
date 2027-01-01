/**
 * Opening the app at login, hidden in the tray, so that what it runs for agents is there again after a restart of the
 * computer.
 *
 * What opens at login is in a list of the system's: the startup apps in Windows' settings, a Mac's login items, a Linux
 * desktop's autostart folder. People change that list too, so it and the app's switch are one choice: what they turn off or
 * on there is off or on here, and the app never puts itself back where they took it out. Until they choose (`openAtLogin` is
 * null), the app opens at login while a client starts with it, such as the worker of somebody who signed in with "Let my
 * agents work on this computer". It doesn't for somebody who only reads their chats in it.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { app } from "electron";
import { APP_NAME } from "../shared/app-name";
import type { LocalClientKind } from "../shared/bridge";
import { appUserModelId, runsFromDiskImage } from "./build-info";
import { describeError } from "./http";
import { log } from "./log";
import { onSettings, settings, updateSettings } from "./settings";

/** Started with it, the app shows no window. macOS passes no switches: there the app asks it how it was opened. */
export const HIDDEN_SWITCH = "--hidden";

/** Whether the system can open this copy at login. It starts the program alone: not with a data folder that this run was
 * given, and not from a disk image. */
export function openAtLoginSupported(): boolean {
  if (app.commandLine.hasSwitch("user-data-dir") || runsFromDiskImage()) return false;
  return app.isPackaged || !!process.env.APPIMAGE;
}

/** Whether the system opens the app at login now. */
export function opensAtLogin(): boolean {
  if (!openAtLoginSupported()) return false;
  try {
    return listed() === "on";
  } catch {
    // As the app last knew it.
    return settings().openAtLogin !== false && settings().loginItem !== null;
  }
}

/** The program that the system starts: an AppImage is the file itself, not where it is mounted while it runs. */
const program = () => process.env.APPIMAGE || process.execPath;

const autostartFile = () => path.join(app.getPath("appData"), "autostart", "otti-desktop.desktop");

/** What the system's list says: it opens the app, somebody turned that off there, or the app isn't in it. */
function listed(): "on" | "off" | "absent" {
  const { loginItem } = settings();
  if (process.platform === "win32") {
    const items = app.getLoginItemSettings({ path: loginItem ?? process.execPath }).launchItems;
    const item = items.find(({ name, scope }) => scope === "user" && name === appUserModelId());
    return !item ? "absent" : item.enabled || !switchedOffInWindows() ? "on" : "off";
  }
  // Windows' list has a switch for each app. In the others people also take an app out, which is off too.
  if (process.platform === "darwin") {
    const { status } = app.getLoginItemSettings();
    if (status === "enabled") return "on";
    // An app that was moved has to be put in anew.
    return status === "requires-approval" || loginItem === program() ? "off" : "absent";
  }
  try {
    return /^(Hidden=true|X-GNOME-Autostart-enabled=false)\s*$/m.test(fs.readFileSync(autostartFile(), "utf8")) ? "off" : "on";
  } catch {
    return loginItem ? "off" : "absent";
  }
}

/** Whether Windows' note about the app says that somebody switched it off: its first byte is odd then. Electron (`enabled`)
 * reads that in every note whose first byte isn't 0 or 2, but Windows 11 also gives an app that is on a 4 or a 6. Throws
 * where Windows doesn't answer, which says nothing about the person. */
function switchedOffInWindows(): boolean {
  const reg = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe");
  const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run";
  const { stdout } = spawnSync(reg, ["query", key, "/v", appUserModelId()], { encoding: "utf8", windowsHide: true, timeout: 5_000 });
  const digit = /REG_BINARY\s+[0-9A-F]([0-9A-F])/i.exec(stdout ?? "")?.[1];
  if (!digit) throw new Error("Windows doesn't say whether somebody switched it off.");
  return Number.parseInt(digit, 16) % 2 === 1;
}

function putInList(): void {
  if (process.platform === "linux") {
    const file = autostartFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Without the program (`TryExec`), which an uninstall deletes, the desktop leaves the entry alone.
    const lines = ["[Desktop Entry]", "Type=Application", `Name=${APP_NAME}`, `Exec="${quoted(program())}" ${HIDDEN_SWITCH}`, `TryExec=${program().replaceAll("\\", "\\\\")}`, "X-GNOME-Autostart-enabled=true"];
    fs.writeFileSync(file, `${lines.join("\n")}\n`);
  } else app.setLoginItemSettings({ openAtLogin: true, args: [HIDDEN_SWITCH] });
  log.info("The app opens at login.");
}

function takeOutOfList(): void {
  if (process.platform === "linux") fs.rmSync(autostartFile(), { force: true });
  else app.setLoginItemSettings({ openAtLogin: false });
  log.info("The app no longer opens at login.");
}

/** A path inside an Exec line's double quotes (Desktop Entry spec): ", `, $ and \ escaped for the quoting rule, then
 * backslashes again for the string rule; % written as %%. */
function quoted(value: string): string {
  return value.replace(/[\\"`$]/g, (character) => `\\\\${character === "\\" ? "\\\\" : character}`).replace(/%/g, "%%");
}

/** Whether a client starts with the app, for a server that the app keeps. */
function startsClients(): boolean {
  const { servers, autoStart, stoppedFromAccount } = settings();
  return servers.some((origin) => {
    const starts = autoStart[origin] ?? {}, stopped = stoppedFromAccount[origin] ?? {};
    return (Object.keys(starts) as LocalClientKind[]).some((kind) => starts[kind] && !stopped[kind]);
  });
}

/** Takes over what the person changed in the system's list, then has that list follow their choice, or what starts with the
 * app. */
function keep(): void {
  const { openAtLogin, loginItem } = settings();
  const now = listed();
  let choice = openAtLogin;
  if (now === "off") choice = false;
  // The app puts itself in the list only for a choice that is on, or while none was made.
  else if (now === "on" && (openAtLogin === false || loginItem === null)) choice = true;
  if (choice !== openAtLogin) {
    log.info(`The app ${choice ? "opens" : "doesn't open"} at login, as somebody chose in the system's own list.`);
    updateSettings((current) => {
      current.openAtLogin = choice;
    });
  }
  const wanted = choice ?? startsClients();
  // An AppImage has another name after an update, and its entry still the one before.
  if (wanted && (now === "absent" || loginItem !== program())) putInList();
  else if (!wanted && now === "on") takeOutOfList();
  else return;
  updateSettings((current) => {
    current.loginItem = wanted ? program() : null;
  });
}

/** How long the settings stand still before the system's list follows them: a sign-in changes what starts in several steps,
 * and macOS tells the person each time that an app goes into its list. */
const SETTLED_MS = 1_000;

/** Looks after it while the app runs; `changed` is called once the app opens at login, or no longer does. */
export function followOpenAtLogin(changed: () => void): void {
  if (!openAtLoginSupported()) return;
  let before: boolean | null = null;
  let waiting: NodeJS.Timeout | undefined;
  const follow = () => {
    const starts = startsClients();
    if (starts === before) return;
    before = starts;
    try {
      keep();
    } catch (error) {
      log.warn("Can't change whether the app opens at login:", describeError(error));
    }
    changed();
  };
  onSettings(() => {
    clearTimeout(waiting);
    waiting = setTimeout(follow, SETTLED_MS);
  });
  follow();
}

/** The person moves the app's switch. Throws where the system doesn't let them: a Mac whose settings say no. */
export function setOpenAtLogin(on: boolean): void {
  if (!openAtLoginSupported()) return;
  updateSettings((current) => {
    current.openAtLogin = on;
    current.loginItem = on ? program() : null;
  });
  if (on) putInList();
  else takeOutOfList();
  if (!on || listed() === "on") return;
  updateSettings((current) => {
    current.openAtLogin = false;
  });
  throw new Error(process.platform === "darwin" ? "Turn it on in System Settings → General → Login Items." : "This computer doesn't let the app open at login.");
}
