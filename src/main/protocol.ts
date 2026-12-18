import fs from "node:fs";
import path from "node:path";
import { protocol, type Session } from "electron";
import { APP_SCHEME, appPath } from "./build-info";

/** The shell page's policy: its own files, and nothing to connect to (it talks to the app through the bridge only). */
export const SHELL_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'none'; object-src 'none'; frame-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

/** The scheme must be privileged before the app is ready: a standard, secure origin. */
export function registerAppScheme(): void {
  protocol.registerSchemesAsPrivileged([{ scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true } }]);
}

/** The shell page, built next to the main process (dist/shell). */
export function shellDirectory(): string {
  return appPath("dist", "shell");
}

export function shellAvailable(): boolean {
  return fs.existsSync(path.join(shellDirectory(), "index.html"));
}

/**
 * Serves otti-desktop://app/ from the shell page's folder in `session` (the windows' session): only files inside it;
 * a path without an extension gets index.html.
 */
export function serveShellPage(session: Session): void {
  session.protocol.handle(APP_SCHEME, async (request) => {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return new Response("Bad request", { status: 400 });
    }
    if (url.host !== "app" || request.method !== "GET") return new Response("Not found", { status: 404 });
    const base = path.resolve(shellDirectory());
    let pathname: string;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return new Response("Bad request", { status: 400 });
    }
    if (pathname.includes("\0")) return new Response("Bad request", { status: 400 });
    let file = path.resolve(base, `.${pathname.endsWith("/") ? `${pathname}index.html` : pathname}`);
    if (file !== base && !file.startsWith(base + path.sep)) return new Response("Not found", { status: 404 });
    let stat = await fs.promises.stat(file).catch(() => null);
    if (!stat?.isFile() && !path.extname(file)) {
      file = path.join(base, "index.html");
      stat = await fs.promises.stat(file).catch(() => null);
    }
    if (!stat?.isFile()) return new Response("Not found", { status: 404 });
    const headers: Record<string, string> = {
      "content-type": MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream",
      "x-content-type-options": "nosniff",
      "cache-control": "no-cache",
    };
    if (file.endsWith(".html")) {
      headers["content-security-policy"] = SHELL_CSP;
      headers["referrer-policy"] = "no-referrer";
    }
    return new Response(await fs.promises.readFile(file), { status: 200, headers });
  });
}
