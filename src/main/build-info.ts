import path from "node:path";
import { app } from "electron";
import { RELEASES_BASE, STABLE_CHANNEL } from "../shared/releases";

/**
 * What kind of build this is, fixed when it is built (build.ts):
 * - "official": a release its maintainers build (OTTI_DESKTOP_BUILD=official at build time);
 * - "fork": any other build from source, the default;
 * - "development": `bun run dev`.
 * Only official builds check for updates; builds from source may show a fork's UI.
 */
declare const OTTI_DESKTOP_BUILD: "official" | "fork" | "development";

export type BuildKind = "official" | "fork" | "development";

export const BUILD: BuildKind =
  typeof OTTI_DESKTOP_BUILD === "string" && (OTTI_DESKTOP_BUILD === "official" || OTTI_DESKTOP_BUILD === "development") ? OTTI_DESKTOP_BUILD : "fork";

export const isOfficial = BUILD === "official";
export const isDevelopment = BUILD === "development";

/**
 * For testing updates, a fork or development build can be built with an update feed on this
 * computer (OTTI_DESKTOP_UPDATE_TEST_FEED at build time: an http://localhost or http://127.0.0.1
 * folder; build.ts refuses it for official builds). Empty for every other build.
 */
declare const OTTI_DESKTOP_UPDATE_TEST_FEED: string;

function testFeed(): string | null {
  const value = typeof OTTI_DESKTOP_UPDATE_TEST_FEED === "string" ? OTTI_DESKTOP_UPDATE_TEST_FEED : "";
  if (!value || isOfficial) return null;
  try {
    const url = new URL(value);
    return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && url.pathname.endsWith("/") ? url.toString() : null;
  } catch {
    return null;
  }
}

/** The update feed this build checks: the stable channel for official builds, a test feed for a
 * build made with one, else null (forks and development builds never update). */
export const UPDATE_FEED: string | null = isOfficial ? STABLE_CHANNEL : testFeed();
/** The folder every release file the feed names must be in: the feed's parent. */
export const UPDATE_RELEASES_BASE: string | null = isOfficial ? RELEASES_BASE : UPDATE_FEED ? new URL("../", UPDATE_FEED).toString() : null;

/** The app's version as package.json gives it; "0.0.0-development" for `bun run dev`. */
export function appVersion(): string {
  return isDevelopment ? "0.0.0-development" : app.getVersion();
}

/**
 * The app's ID on Windows (AppUserModelID). The taskbar, the Start menu and notifications show the name and icon of the
 * Start menu shortcut that has it: the installer's (electron-builder.yml's appId). Electron makes one too, named after
 * the program that runs: "Electron" for a run from source, which therefore has an ID of its own. With the installed
 * app's, Windows would show the installed app as "Electron", with a blank icon once that Electron is deleted.
 */
export function appUserModelId(): string {
  return app.isPackaged ? "dev.octomerge.desktop" : "dev.octomerge.desktop.source";
}

/** Whether a Mac runs this copy from a disk image, or from the folder where it puts a quarantined app for a run: it won't be
 * there for long. */
export const runsFromDiskImage = (): boolean => process.platform === "darwin" && (process.execPath.startsWith("/Volumes/") || process.execPath.includes("/AppTranslocation/"));

/** A path inside the app: the package folder when run from source, the app archive when packaged. */
export function appPath(...segments: string[]): string {
  return path.join(app.getAppPath(), ...segments);
}

/** The scheme of the app's own page (the shell page) and of its deep links. */
export const APP_SCHEME = "otti-desktop";
/** The shell page's origin: otti-desktop://app/ shows the app's own small page, built into the app: the server picker,
 * and why the server's web app can't be shown. */
export const SHELL_ORIGIN = `${APP_SCHEME}://app`;
/** The windows' own session: the web app's storage, and the rules that add the sign-in to its API requests, apply to
 * it alone. */
export const UI_PARTITION = "persist:otti-ui";
