import { execFile, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { app, autoUpdater as nativeUpdater } from "electron";
import { AppImageUpdater, MacUpdater, NsisUpdater, type AppUpdater, type ProgressInfo, type UpdateInfo } from "electron-updater";
import { APP_NAME } from "../shared/app-name";
import type { UpdateStatus } from "../shared/bridge";
import { compareVersions, isLoopbackHttp, isReleaseVersion, parseReleaseManifest, RELEASE_MANIFEST, RELEASES_BASE, releaseDownload, releaseFileUrl, type InstallKind } from "../shared/releases";
import { appVersion, isOfficial, UPDATE_FEED, UPDATE_RELEASES_BASE } from "./build-info";
import { msSince, NEVER, thisMoment } from "./elapsed";
import { describeError, requestJson } from "./http";
import { log } from "./log";

/**
 * The app's own updates. Forks and development builds never update. Official builds check the
 * stable channel (`STABLE_CHANNEL`, an https feed built into the app, never one a server or a
 * setting names) when the app starts and every four hours:
 *
 * - **automatic**, where the app can replace itself: electron-updater downloads the new version in
 *   the background, and it installs on Restart to update (the tray, Settings → About, the window's
 *   notice) or by itself (auto-update.ts). A restart first checks again, so it installs the newest
 *   version, and a downloaded version that the channel no longer offers is dropped. macOS also
 *   installs a ready one when the app quits, also one dropped since. Squirrel.Mac installs only an update
 *   signed by the same Developer ID as the running app; on Windows the installer's signature is checked
 *   against the publisher name the build was signed with (its app-update.yml), once builds are
 *   signed; an AppImage is checked against the feed's SHA-512.
 * - **manual**, where it can't (a .deb or .tar.gz on Linux, the Windows .zip, an unsigned Mac build
 *   or one run from a disk image): the app only says that a newer version exists, with the
 *   download that fits how it was installed.
 *
 * Every file a check names must be in the new version's own folder of the releases, or nothing is
 * downloaded. The release's manifest (`release.json`, in the channel) says which version is newest
 * and which file to download by hand.
 */

const CHECK_EVERY_MS = 4 * 60 * 60_000;
const FIRST_CHECK_AFTER_MS = 15_000;
/** Checks the person asks for (Settings → About) wait this long after the last one. */
const ASKED_CHECK_GAP_MS = 30_000;
/** How long a restart may take to end the app before it is taken to have failed. */
const RESTART_MS = 60_000;

type Mode = { mode: "automatic" | "manual" | "none"; reason: string | null; install: InstallKind | null; unattended: boolean };

/**
 * Windows' updater. electron-updater quits the app whether or not Windows let the new version's installer start, and
 * Windows doesn't always: Smart App Control refuses an unsigned one that Microsoft doesn't know yet. The app would then be
 * gone, with everything it runs, until somebody opened it. This one quits only once the installer runs.
 */
class WindowsUpdater extends NsisUpdater {
  /** An update without questions, which starts the app at its end. */
  private static readonly INSTALL = ["--updated", "/S", "--force-run"];
  /** The installer runs already (`startAsAdministrator`). */
  private running = false;

  /**
   * Starts the installer as an administrator, whom an installation for everyone who uses the computer needs. Windows asks
   * the person, and the app waits for the answer. The installer would ask too, but only once the app has quit: whoever
   * says no then, or doesn't know the password, is left without the app.
   */
  async startAsAdministrator(): Promise<void> {
    const installer = this.installerPath;
    if (!installer) throw new Error("No update is ready to install.");
    if (!fs.existsSync(installer)) throw Object.assign(new Error(`spawn ${installer} ENOENT`), { code: "ENOENT" });
    // electron-builder's helper beside the app: it ends once Windows started the installer, or didn't.
    const elevate = path.join(process.resourcesPath, "elevate.exe");
    if (!fs.existsSync(elevate)) return;
    await new Promise<void>((resolve, reject) => {
      execFile(elevate, [installer, ...WindowsUpdater.INSTALL], { windowsHide: true }, (error, stdout, stderr) => {
        if (!error) return resolve();
        const why = `${stderr || stdout || error.message}`.trim();
        log.warn("Updates: the installer didn't start as an administrator:", why);
        // 1223: the person said no, or Windows' question closed by itself. Else Windows refused the installer after a yes.
        reject(/\b1223$/.test(why) ? new Error("An administrator has to allow this update.") : Object.assign(new Error(`spawn ${installer} EPERM`), { code: "EPERM" }));
      });
    });
    this.running = true;
  }

  protected override doInstall(): boolean {
    if (this.running) return true;
    const installer = this.installerPath;
    if (!installer) throw new Error("No update is ready to install.");
    // Throws where Windows refuses it, or has no process ID and says why in an event. Either way the app stays.
    const started = spawn(installer, WindowsUpdater.INSTALL, { detached: true, stdio: "ignore" });
    started.once("error", (error) => this.dispatchError(error));
    started.unref();
    return started.pid !== undefined;
  }
}

type UpdateEvents = {
  status: [UpdateStatus];
  /** A downloaded version is ready to install (automatic). */
  ready: [string];
  /** A newer version exists that the person installs by hand (manual). */
  available: [string];
};

export class Updates extends EventEmitter<UpdateEvents> {
  private mode: Mode = UPDATE_FEED
    ? { mode: "manual", reason: null, install: null, unattended: false }
    : { mode: "none", reason: "Builds from source don't update themselves.", install: null, unattended: false };
  private modeKnown: Promise<Mode> | null = null;
  private updater: AppUpdater | null = null;
  private state: NonNullable<UpdateStatus["state"]> = "idle";
  private progress: number | null = null;
  private ready: string | null = null;
  /** macOS: the downloaded version that Squirrel.Mac is taking. */
  private staging: string | null = null;
  private error: string | null = null;
  private checkedAt: string | null = null;
  /** What the feed said at its last answer. */
  private feed: { latest: string | null; downloadUrl: string | null } = { latest: null, downloadUrl: null };
  /** What the connected server says (its bootstrap): used only until the feed answers. */
  private server: { latest: string | null; downloadUrl: string | null } = { latest: null, downloadUrl: null };
  private checking: Promise<UpdateStatus> | null = null;
  private lastCheck = NEVER;
  private timer: NodeJS.Timeout | null = null;

  /** Starts checking: soon after the app starts, then every four hours (also after the computer sleeps). */
  start(): void {
    if (!UPDATE_FEED || this.timer) return;
    log.info(`Updates: checking ${UPDATE_FEED}${isOfficial ? "" : " (a test feed)"}`);
    setTimeout(() => void this.check(), FIRST_CHECK_AFTER_MS);
    this.timer = setInterval(() => {
      if (msSince(this.lastCheck) >= CHECK_EVERY_MS) void this.check();
    }, 30 * 60_000);
  }

  /** Checks now, unless a check is running (its result) or the person asked less than 30 s ago. */
  async checkNow(): Promise<UpdateStatus> {
    if (!UPDATE_FEED) return this.status();
    if (this.checking) return this.checking;
    if (msSince(this.lastCheck) < ASKED_CHECK_GAP_MS) return this.status();
    return this.check();
  }

  /** The connected server's word on the newest version (its bootstrap), for until the feed answers. */
  serverSays(latest: string | null, downloadUrl: string | null): void {
    this.server = { latest: latest && isReleaseVersion(latest) ? latest : null, downloadUrl };
    this.changed();
  }

  status(): UpdateStatus {
    const answered = this.checkedAt !== null;
    const latest = answered ? this.feed.latest : this.server.latest;
    return {
      checks: UPDATE_FEED !== null,
      current: appVersion(),
      latest,
      available: !!latest && compareVersions(latest, appVersion()) > 0,
      downloadUrl: answered ? this.feed.downloadUrl : this.server.downloadUrl,
      mode: this.mode.mode,
      modeReason: this.mode.reason,
      state: this.state,
      progress: this.state === "downloading" ? this.progress : null,
      ready: this.ready,
      checkedAt: this.checkedAt,
      error: this.error,
      unattended: this.mode.unattended,
    };
  }

  /**
   * Before a restart: checks the feed again and downloads a newer version than the downloaded one, so that the restart
   * installs the newest. A check that fails leaves the downloaded one. Resolves with the version that installs; throws
   * when there is none, as when the newer one didn't download.
   */
  async prepare(): Promise<string> {
    if (this.state !== "ready" && this.state !== "checking" && this.state !== "downloading") throw new Error("No update is ready to install.");
    await this.check();
    await this.downloaded();
    if (this.state !== "ready" || !this.ready) throw new Error(this.error ? `The new version didn't download: ${this.error}` : "No update is ready to install.");
    return this.ready;
  }

  /**
   * Restarts into the ready version: `beforeQuit` stops what the app runs first. The app quits when this works, so it
   * only ever throws (the version stays ready).
   */
  async install(beforeQuit: () => Promise<void>): Promise<never> {
    await this.checking;
    await this.downloaded();
    const updater = this.updater;
    const version = this.ready;
    if (!updater || this.state !== "ready" || !version) throw new Error("No update is ready to install.");
    log.info(`Updates: restarting to install ${version}`);
    this.setState("restarting");
    let failed: ((error: Error) => void) | null = null;
    try {
      await beforeQuit();
      // Installed for everyone who uses the computer.
      if (updater instanceof WindowsUpdater && !this.mode.unattended) await updater.startAsAdministrator();
      return await new Promise<never>((_resolve, reject) => {
        failed = reject;
        updater.once("error", reject);
        setTimeout(() => reject(new Error("The app didn't restart to install it.")), RESTART_MS);
        // macOS: Squirrel.Mac replaces the app once it quits, then opens it. Elsewhere the installer (or
        // the AppImage) runs without asking and starts the app again.
        if (process.platform === "darwin") updater.quitAndInstall();
        else updater.quitAndInstall(true, true);
      });
    } catch (error) {
      if (failed) updater.removeListener("error", failed);
      const why = describeUpdateError(error);
      this.error = why;
      // The downloaded file is gone, such as after a virus scanner took it: the next check downloads it again.
      const gone = (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
      if (gone) this.ready = null;
      this.setState(gone ? "error" : "ready");
      throw new Error(why, { cause: error });
    }
  }

  /** Resolves once no download is under way. */
  private downloaded(): Promise<void> {
    if (this.state !== "downloading") return Promise.resolve();
    return new Promise((resolve) => {
      const seen = (status: UpdateStatus) => {
        if (status.state === "downloading") return;
        this.removeListener("status", seen);
        resolve();
      };
      this.on("status", seen);
    });
  }

  private check(): Promise<UpdateStatus> {
    this.checking ??= this.runCheck().finally(() => {
      this.checking = null;
    });
    return this.checking;
  }

  private async runCheck(): Promise<UpdateStatus> {
    if (this.state === "restarting") return this.status();
    this.lastCheck = thisMoment();
    const mode = await (this.modeKnown ??= detectMode().then((value) => {
      this.mode = value;
      log.info(`Updates: ${value.mode}${value.reason ? ` (${value.reason})` : ""}`);
      return value;
    }));
    if (mode.mode === "none") return this.status();
    if (this.state !== "downloading") this.setState("checking");
    this.error = null;
    try {
      const release = await readRelease(mode.install);
      this.feed = release;
      this.checkedAt = new Date().toISOString();
      if (mode.mode === "automatic") await this.checkFeed();
      else {
        this.setState("idle");
        if (release.latest && compareVersions(release.latest, appVersion()) > 0) this.emit("available", release.latest);
      }
    } catch (error) {
      this.error = describeUpdateError(error);
      log.warn("Updates: the check failed:", this.error);
      if (this.state === "checking") this.setState(this.ready ? "ready" : "error");
    }
    this.changed();
    return this.status();
  }

  /** electron-updater's check and download (automatic mode). */
  private async checkFeed(): Promise<void> {
    const updater = (this.updater ??= this.createUpdater());
    const result = await updater.checkForUpdates();
    const info = result?.updateInfo ?? null;
    if (!result || !info) {
      if (this.state === "checking") this.setState(this.ready ? "ready" : "idle");
      return;
    }
    if (isReleaseVersion(info.version) && compareVersions(info.version, this.feed.latest ?? "0.0.0") > 0) this.feed = { ...this.feed, latest: info.version };
    // A download under way goes on; its end sets the state.
    if (this.state === "downloading") return;
    if (!result.isUpdateAvailable) {
      // The channel offers nothing newer than this version: a downloaded one was withdrawn (the channel went back).
      if (this.ready) log.info(`Updates: ${this.ready} is no longer offered: the app doesn't restart into it`);
      this.ready = null;
      this.setState("idle");
      return;
    }
    if (this.ready === info.version) {
      this.setState("ready");
      return;
    }
    const refusal = feedRefusal(info);
    if (refusal) throw new Error(refusal);
    this.ready = null;
    this.progress = 0;
    this.setState("downloading");
    // A copy downloaded before is reused once its checksum matches. Failures arrive as the updater's error event.
    updater.downloadUpdate().catch(() => undefined);
  }

  private createUpdater(): AppUpdater {
    // One byte range per request: the release host's CDN answers a single range, not several in one request.
    const options = { provider: "generic" as const, url: UPDATE_FEED!, useMultipleRangeRequest: false };
    const updater = process.platform === "darwin" ? new MacUpdater(options) : process.platform === "win32" ? new WindowsUpdater(options) : new AppImageUpdater(options);
    // Downloads start only after the check's files are checked (feedRefusal).
    updater.autoDownload = false;
    // Squirrel.Mac's install when the app quits replaces the app in one step. The Windows installer
    // or an AppImage's replacement could be cut off by a shutdown, so there only Restart to update installs.
    updater.autoInstallOnAppQuit = process.platform === "darwin";
    updater.allowPrerelease = false;
    updater.allowDowngrade = false;
    updater.disableWebInstaller = true;
    // electron-updater sends a random identifier it keeps for this computer, for staged rollouts the
    // channel doesn't use: the release host gets the same value from every computer instead.
    updater.requestHeaders = { "x-user-staging-id": "00000000-0000-0000-0000-000000000000" };
    updater.logger = {
      info: (message?: unknown) => log.info(`Updates: ${String(message)}`),
      warn: (message?: unknown) => log.warn(`Updates: ${String(message)}`),
      error: (message?: unknown) => log.error(`Updates: ${String(message)}`),
    };
    updater.on("download-progress", (progress: ProgressInfo) => {
      const percent = Math.max(0, Math.min(100, Math.floor(progress.percent)));
      if (percent === this.progress) return;
      this.progress = percent;
      this.changed();
    });
    updater.on("update-downloaded", (event: UpdateInfo) => {
      // macOS: Squirrel.Mac takes the file from the app now, and checks its signature: the version installs once it says
      // so (below).
      if (process.platform !== "darwin") return this.readyNow(event.version);
      this.staging = event.version;
      this.progress = null;
      this.changed();
    });
    if (process.platform === "darwin")
      nativeUpdater.on("update-downloaded", () => {
        if (this.staging) this.readyNow(this.staging);
      });
    updater.on("error", (error: Error) => {
      this.error = describeUpdateError(error);
      this.staging = null;
      if (this.state === "downloading") {
        this.progress = null;
        this.setState(this.ready ? "ready" : "error");
      }
      this.changed();
    });
    return updater;
  }

  private readyNow(version: string): void {
    this.staging = null;
    this.ready = version;
    this.progress = null;
    this.error = null;
    this.setState("ready");
    this.emit("ready", version);
  }

  private setState(state: NonNullable<UpdateStatus["state"]>): void {
    this.state = state;
    this.changed();
  }

  private changed(): void {
    this.emit("status", this.status());
  }
}

/** How this copy can update, once per run: see the class's comment. */
async function detectMode(): Promise<Mode> {
  const automatic = (install: InstallKind, unattended = true): Mode => ({ mode: "automatic", reason: null, install, unattended });
  const manual = (reason: string, install: InstallKind | null): Mode => ({ mode: "manual", reason, install, unattended: false });
  if (!app.isPackaged) return manual("This copy runs from its source folder, so it can't replace itself.", null);
  if (process.platform === "darwin") {
    const bundle = path.resolve(process.execPath, "..", "..", "..");
    if (bundle.includes("/AppTranslocation/") || bundle.startsWith("/Volumes/"))
      return manual(`It runs from a disk image or a quarantined folder: move ${APP_NAME} to Applications, and it updates itself.`, "dmg");
    return (await signingTeam(bundle)) ? automatic("dmg") : manual("This copy isn't signed, so it can't update itself.", "dmg");
  }
  if (process.platform === "win32") {
    // The installer leaves its uninstaller beside the app; a copy unpacked from the .zip has none.
    const uninstaller = path.join(path.dirname(process.execPath), `Uninstall ${path.parse(process.execPath).name}.exe`);
    return fs.existsSync(uninstaller) ? automatic("nsis", writable(path.dirname(process.execPath))) : manual("This copy was unpacked from a .zip: download the new one, or install with the installer to update automatically.", "zip");
  }
  if (process.env.APPIMAGE) return automatic("appimage", writable(path.dirname(process.env.APPIMAGE)));
  let packageType = "";
  try {
    packageType = fs.readFileSync(path.join(process.resourcesPath, "package-type"), "utf8").trim();
  } catch {
    // A .tar.gz has none.
  }
  // The .deb installs below /opt; the file can also end up in a .tar.gz packed beside it.
  return packageType === "deb" && process.execPath.startsWith("/opt/")
    ? manual("Installed from a .deb: install the new .deb to update.", "deb")
    : manual("Unpacked from a .tar.gz: download the new one to update.", "tar.gz");
}

/** Whether the app may write into `folder`. Not in an installation for all users (Program Files, say), which only an
 * administrator updates. */
function writable(folder: string): boolean {
  const probe = path.join(folder, `.otti-update-${process.pid}`);
  try {
    fs.writeFileSync(probe, "", { flag: "wx" });
    fs.rmSync(probe);
    return true;
  } catch {
    return false;
  }
}

/** The Developer ID team that signed the app, or null (unsigned, or signed ad hoc). */
function signingTeam(bundle: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("/usr/bin/codesign", ["-dv", "--verbose=2", bundle], { timeout: 15_000 }, (error, stdout, stderr) => {
      resolve(error ? null : (/^TeamIdentifier=([A-Z0-9]{10})$/m.exec(`${stdout}\n${stderr}`)?.[1] ?? null));
    });
  });
}

/** The channel's release manifest: the newest version, and the download that fits this copy. */
async function readRelease(install: InstallKind | null): Promise<{ latest: string | null; downloadUrl: string | null }> {
  const manifestUrl = new URL(RELEASE_MANIFEST, UPDATE_FEED!).toString();
  const result = await requestJson(manifestUrl, { timeoutMs: 20_000, headers: { "cache-control": "no-cache" } });
  // No release yet: nothing is newer.
  if (result.status === 404) return { latest: null, downloadUrl: null };
  if (!result.ok) throw new Error(`The update feed answered ${result.status}.`);
  const manifest = parseReleaseManifest(result.body);
  if (!manifest) throw new Error("The update feed's release.json isn't a release manifest.");
  const file = releaseDownload(manifest, { platform: process.platform, arch: process.arch, kind: install });
  return { latest: manifest.version, downloadUrl: file ? releaseFileUrl(file, manifestUrl, UPDATE_RELEASES_BASE!) : null };
}

/**
 * Why a check's files can't be downloaded, or null: every file the feed names must resolve inside
 * the new version's own folder of the releases (`<base><version>/`), over https (a test feed: http
 * on this computer).
 */
function feedRefusal(info: UpdateInfo): string | null {
  if (!isReleaseVersion(info.version)) return `The update feed names a version that isn't a release (${String(info.version).slice(0, 40)}).`;
  const folder = new URL(`${info.version}/`, UPDATE_RELEASES_BASE!);
  const files = Array.isArray(info.files) ? info.files : [];
  if (!files.length) return "The update feed names no files.";
  for (const file of files) {
    let url: URL;
    try {
      url = new URL(String(file.url), UPDATE_FEED!);
    } catch {
      return "The update feed names a file that isn't an address.";
    }
    const secure = url.protocol === "https:" || (!isOfficial && isLoopbackHttp(url));
    const inside = url.origin === folder.origin && url.pathname.startsWith(folder.pathname) && !url.pathname.slice(folder.pathname.length).includes("/");
    if (!secure || !inside || url.username || url.password || url.search || url.hash) return `The update feed names a file outside ${folder.toString()}.`;
  }
  return null;
}

/** An updater's failure in words, without its stack. */
function describeUpdateError(error: unknown): string {
  const text = describeError(error).split("\n")[0] ?? "";
  if (/ERR_UPDATER_INVALID_SIGNATURE|not signed by the application owner/i.test(text)) return "The new version's signature doesn't match this app's: it wasn't installed.";
  if (/code (failed to satisfy|signature)/i.test(text)) return "The new version's signature doesn't match this app's: it wasn't installed.";
  // The Windows installer, with its path or without.
  const notStarted = process.platform === "win32" ? /^spawn (?:.+ )?(E?[A-Z]+)$/.exec(text)?.[1] : null;
  if (notStarted === "ENOENT") return "The downloaded installer of the new version is gone. Check now downloads it again.";
  if (notStarted) return "Windows didn't let the new version's installer start. Smart App Control refuses programs that Microsoft doesn't know yet: try again tomorrow.";
  return text.length > 300 ? `${text.slice(0, 300)}…` : text || "Unknown error";
}

/** Whether `value` may be offered as the app's download: https on the connected server's own
 * origins, or in the official releases' folder (official builds; a test feed's folder for a test build). */
export function acceptedDownloadUrl(value: string | null, serverOrigins: string[]): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password) return null;
    if (url.protocol === "https:" && serverOrigins.some((origin) => URL.canParse(origin) && new URL(origin).origin === url.origin)) return url.toString();
    const base = isOfficial ? RELEASES_BASE : UPDATE_RELEASES_BASE;
    if (!base) return null;
    const root = new URL(base);
    const secure = url.protocol === "https:" || (!isOfficial && isLoopbackHttp(url));
    return secure && url.origin === root.origin && url.pathname.startsWith(root.pathname) ? url.toString() : null;
  } catch {
    return null;
  }
}
