/**
 * The windows' session (UI_PARTITION) and how the web app's requests reach the server.
 *
 * The page calls its API as it does in a browser (fetch, server-sent events, WebSockets, images,
 * media, downloads). For each request, the main process decides here, before it is sent:
 * - to the connected server's API paths (`/api/`, and `/preview-api/` for the images and file
 *   previews the API serves) from the main frame of an app window showing the trusted UI: it adds
 *   the sign-in's token as `Authorization: Bearer`;
 * - to the UI host (a fork's UI on this computer, ui-host.ts) from such a frame: it adds the host's
 *   key, which the host requires before it answers anything;
 * - for every other request (another origin, an iframe, an MCP App's sandbox, a page the app
 *   doesn't trust): nothing.
 * Towards the server and the UI host it also drops what the page set itself (`Authorization`,
 * `Cookie`, the key), and the server's `Set-Cookie`: the window holds no web session. The page
 * never sees the token: it is added on the way out, outside the page.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { app, BrowserWindow, Notification, session, shell, type Session, type WebContents, type WebFrameMain } from "electron";
import { appVersion, UI_PARTITION } from "./build-info";
import { log } from "./log";

/** The header that carries the UI host's key (ui-host.ts). */
export const UI_HOST_KEY_HEADER = "x-otti-desktop-key";
/** The header that carries a one-time permission for a download the app starts itself (an API link opened in a new
 * window): only the main process knows its value. */
const DOWNLOAD_HEADER = "x-otti-desktop-download";

/** The server's paths that take the sign-in: its API, and the previews and images the API serves. */
export function isApiPath(pathname: string): boolean {
  return pathname.startsWith("/api/") || pathname.startsWith("/preview-api/");
}

export interface UiTrust {
  /** The connected server's origin, whose API paths take the sign-in. */
  server(): string | null;
  /** The UI host's origin while a fork's UI is shown, else null. */
  uiHost(): { origin: string; key: string } | null;
  /** Whether `frame` is the main frame of an app window showing the trusted UI. */
  isTrustedFrame(frame: WebFrameMain | null | undefined): boolean;
  /** Whether a request loads a page of the UI into an app window's main frame (the UI host's pages need its key from
   * the first one on, while the frame still shows the page before). */
  isUiNavigation(frame: WebFrameMain | null | undefined, url: string, resourceType: string): boolean;
  /** Whether these are an app window's contents. */
  isAppContents(contents: WebContents | null | undefined): boolean;
  /** Whether a permission request (main frame, its URL) comes from the trusted UI of an app window. */
  isTrustedPage(contents: WebContents | null | undefined, url: string | undefined, isMainFrame: boolean | undefined): boolean;
}

export interface UiSessionOptions {
  trust: UiTrust;
  /** The sign-in's token for `origin` (read when each request leaves). */
  token(origin: string): string | null;
  /** The server answered an API request of the trusted page with 401: the sign-in may have ended. */
  unauthorized(): void;
  /** Says what happened to a download, as the app's notifications do. */
  notify(title: string, body: string, onClick?: () => void): void;
}

/** ws: and wss: compare as http: and https:. */
function originOf(url: URL): string {
  const protocol = url.protocol === "ws:" ? "http:" : url.protocol === "wss:" ? "https:" : url.protocol;
  return `${protocol}//${url.host}`;
}

function headerName(headers: Record<string, unknown>, name: string): string | undefined {
  return Object.keys(headers).find((key) => key.toLowerCase() === name);
}

const ALLOWED_PERMISSIONS = new Set(["clipboard-sanitized-write", "fullscreen"]);

export function uiSession(): Session {
  return session.fromPartition(UI_PARTITION);
}

/** The one-time permissions for downloads the app starts itself, by value: the URL, and until when. */
const downloadPermits = new Map<string, { url: string; until: number }>();

/** Downloads `url` (the server's API or the UI host) in `contents`, with the sign-in: the page opened an API link in a
 * new window, which the app turns into a download. */
export function downloadWithSignIn(contents: WebContents, url: string): void {
  const permit = randomBytes(24).toString("hex");
  const now = performance.now();
  for (const [value, entry] of downloadPermits) if (entry.until < now) downloadPermits.delete(value);
  downloadPermits.set(permit, { url, until: now + 60_000 });
  contents.downloadURL(url, { headers: { [DOWNLOAD_HEADER]: permit } });
}

function takeDownloadPermit(value: string | undefined, url: string): boolean {
  if (!value) return false;
  const entry = downloadPermits.get(value);
  downloadPermits.delete(value);
  return !!entry && entry.url === url && entry.until >= performance.now();
}

/** A free file name in `folder` for `name`: "report.pdf", then "report (1).pdf", … */
function freePath(folder: string, name: string): string {
  const safe = path.basename(name || "download").replace(/[\0/\\]/g, "_") || "download";
  const extension = path.extname(safe);
  const stem = safe.slice(0, safe.length - extension.length);
  let candidate = path.join(folder, safe);
  for (let count = 1; fs.existsSync(candidate) && count < 1000; count++) candidate = path.join(folder, `${stem} (${count})${extension}`);
  return candidate;
}

export function installUiSession(options: UiSessionOptions): Session {
  const ses = uiSession();
  const { trust } = options;
  // The server serves the web app, not the landing page, to the app's window (its document requests carry no
  // sign-in): it knows the window by this product token.
  ses.setUserAgent(`${ses.getUserAgent()} OttiDesktop/${appVersion()}`);

  const all = { urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] };

  ses.webRequest.onBeforeSendHeaders(all, (details, callback) => {
    let url: URL;
    try {
      url = new URL(details.url);
    } catch {
      callback({});
      return;
    }
    const origin = originOf(url);
    const server = trust.server();
    const host = trust.uiHost();
    const permitName = headerName(details.requestHeaders, DOWNLOAD_HEADER);
    if (origin !== server && origin !== host?.origin) {
      // A permit never leaves for another site (a download's redirect elsewhere).
      if (!permitName) {
        callback({});
        return;
      }
      const headers = { ...details.requestHeaders };
      delete headers[permitName];
      callback({ requestHeaders: headers });
      return;
    }
    const permitted = permitName ? takeDownloadPermit(details.requestHeaders[permitName], details.url) : false;
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(details.requestHeaders)) {
      const lower = name.toLowerCase();
      if (lower === "authorization" || lower === "cookie" || lower === UI_HOST_KEY_HEADER || lower === DOWNLOAD_HEADER) continue;
      headers[name] = value;
    }
    const trusted = permitted || trust.isTrustedFrame(details.frame);
    if (trusted && origin === server && isApiPath(url.pathname)) {
      const token = options.token(server);
      if (token) headers.Authorization = `Bearer ${token}`;
    }
    if (trusted && host && origin === host.origin) headers[UI_HOST_KEY_HEADER] = host.key;
    else if (host && origin === host.origin && trust.isUiNavigation(details.frame, details.url, details.resourceType)) headers[UI_HOST_KEY_HEADER] = host.key;
    callback({ requestHeaders: headers });
  });

  // No web session: what the server (or the UI host) would set as a cookie is dropped.
  ses.webRequest.onHeadersReceived(all, (details, callback) => {
    let origin: string;
    try {
      origin = originOf(new URL(details.url));
    } catch {
      callback({});
      return;
    }
    const headers = details.responseHeaders;
    const cookieHeader = headers ? headerName(headers, "set-cookie") : undefined;
    if (!headers || !cookieHeader || (origin !== trust.server() && origin !== trust.uiHost()?.origin)) {
      callback({});
      return;
    }
    const kept = { ...headers };
    delete kept[cookieHeader];
    callback({ responseHeaders: kept });
  });

  // A 401 to the trusted page's API request: the app checks its sign-in again (the page then shows the sign-in).
  ses.webRequest.onCompleted(all, (details) => {
    if (details.statusCode !== 401 || !trust.isAppContents(details.webContents)) return;
    try {
      const url = new URL(details.url);
      const origin = originOf(url);
      const viaHost = origin === trust.uiHost()?.origin;
      if ((origin === trust.server() || viaHost) && isApiPath(url.pathname) && !url.pathname.startsWith("/api/auth/")) options.unauthorized();
    } catch {
      // Not a URL: nothing to check.
    }
  });

  // Only the trusted page may copy to the clipboard (the web app's Copy buttons) and show a video full screen;
  // everything else is refused (what the page needs beyond that goes through the bridge).
  ses.setPermissionRequestHandler((contents, permission, callback, details) => {
    const request = details as { requestingUrl?: string; isMainFrame?: boolean };
    callback(ALLOWED_PERMISSIONS.has(permission) && trust.isTrustedPage(contents, request.requestingUrl, request.isMainFrame));
  });
  ses.setPermissionCheckHandler((contents, permission, requestingOrigin, details) =>
    ALLOWED_PERMISSIONS.has(permission) && trust.isTrustedPage(contents, details.requestingUrl ?? requestingOrigin, details.isMainFrame),
  );
  ses.setDevicePermissionHandler(() => false);

  // Downloads go to the Downloads folder, as a browser's do, with their progress on the app's icon.
  const active = new Set<Electron.DownloadItem>();
  const showProgress = () => {
    let received = 0;
    let total = 0;
    for (const item of active) {
      received += item.getReceivedBytes();
      total += item.getTotalBytes();
    }
    const value = active.size === 0 ? -1 : total > 0 ? Math.min(received / total, 1) : 2;
    for (const window of BrowserWindow.getAllWindows()) if (trust.isAppContents(window.webContents)) window.setProgressBar(value);
  };
  ses.on("will-download", (_event, item, contents) => {
    if (!trust.isAppContents(contents)) {
      item.cancel();
      return;
    }
    let folder: string;
    try {
      folder = app.getPath("downloads");
    } catch {
      folder = app.getPath("home");
    }
    const target = freePath(folder, item.getFilename());
    item.setSavePath(target);
    active.add(item);
    log.info(`Downloading ${item.getFilename()} to ${target}`);
    item.on("updated", showProgress);
    item.once("done", (_done, state) => {
      active.delete(item);
      showProgress();
      const name = path.basename(item.getSavePath() || target);
      if (state === "completed") {
        if (process.platform === "darwin") app.dock?.downloadFinished(item.getSavePath());
        options.notify(`Downloaded ${name}`, "It's in your Downloads folder.", () => shell.showItemInFolder(item.getSavePath()));
      } else if (state === "interrupted") options.notify(`${name} didn't download`, "The download was interrupted. Try again.");
    });
  });
  if (!Notification.isSupported()) log.info("Notifications aren't supported here: downloads finish silently.");
  return ses;
}
