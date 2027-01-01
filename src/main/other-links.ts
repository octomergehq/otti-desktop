/**
 * Links of a page that aren't web pages. An email address opens in the mail program. A link to another app
 * (`vscode://…`, `slack://…`) opens there once the person agrees, as in a browser: a page also shows what agents and
 * websites wrote, and such a link can make that app do something.
 */
import { app, shell, type BrowserWindow } from "electron";
import { APP_NAME } from "../shared/app-name";
import { APP_SCHEME } from "./build-info";
import { showMessageBox } from "./dialogs";
import { describeError } from "./http";
import { log } from "./log";

/** The schemes that open nowhere, whatever the person would answer. */
const REFUSED: ReadonlySet<string> = new Set([
  // Chrome refuses these too: local files and scripts, by one name or another.
  "afp", "applescript", "data", "disk", "disks", "file", "hcp", "ie.http", "javascript", "mk", "ms-help", "nntp", "res", "shell", "vbscript", "view-source", "vnd.ms.radio",
  // Only a browser's own window has these; a web address is here when it holds a password (`externalUrl`).
  "about", "blob", "chrome", "devtools", "filesystem", "http", "https",
  // Parts of Windows that links have been used to attack.
  "ms-appinstaller", "ms-msdt", "ms-officecmd", "search", "search-ms",
  // The app's own links are for other programs.
  APP_SCHEME,
]);

/** The longest address a dialog shows in full. */
const SHOWN_LENGTH = 300;
const NO_APP = "No app on this computer opens this link.";

/** The app that opens `address`, as the question names it, or null when none does. */
async function appFor(address: string): Promise<string | null> {
  const name = app.getApplicationNameForProtocol(address).trim();
  if (!name) return null;
  // While no app is chosen for them, Windows opens such links with its own chooser, "Pick an app".
  const chooser = process.platform === "win32" && (await app.getApplicationInfoForProtocol(address).catch(() => null))?.path.toLowerCase().endsWith("\\openwith.exe");
  return chooser ? "another app" : name;
}

let showing = false;

/** Shows `message` about `address`: with a button for `action` beside Cancel, or with OK alone. Answers whether the person
 * chose the action. One at a time, so that a page can't pile them up. */
async function say(window: BrowserWindow | null, message: string, address: string, action?: string): Promise<boolean> {
  if (showing) return false;
  showing = true;
  try {
    const { response } = await showMessageBox(window, {
      type: action ? "question" : "info",
      buttons: action ? [action, "Cancel"] : ["OK"],
      // A key pressed as the question appears opens nothing.
      ...(action ? { defaultId: 1, cancelId: 1 } : {}),
      noLink: true,
      title: APP_NAME,
      message,
      detail: address.length > SHOWN_LENGTH ? `${address.slice(0, SHOWN_LENGTH)}…` : address,
    });
    return !!action && response === 0;
  } finally {
    showing = false;
  }
}

/** Opens a link of `window`'s page that isn't a web page. */
export async function openOtherLink(link: string, window: BrowserWindow | null): Promise<void> {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return;
  }
  const scheme = url.protocol.slice(0, -1);
  if (REFUSED.has(scheme)) {
    log.warn(`Refused a link with ${scheme}:`);
    return;
  }
  // What the question shows is what opens.
  const address = url.href;
  if (scheme !== "mailto") {
    const name = await appFor(address);
    if (!(await (name ? say(window, `Open this link in ${name}?`, address, "Open Link") : say(window, NO_APP, address)))) return;
  }
  try {
    await shell.openExternal(address);
  } catch (error) {
    log.warn(`A link with ${scheme}: didn't open:`, describeError(error));
    await say(window, NO_APP, address);
  }
}
