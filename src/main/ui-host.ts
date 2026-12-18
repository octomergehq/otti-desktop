/**
 * The UI host: shows a fork's UI in a build from source. It serves the UI on this computer at
 * `http://127.0.0.1:<random port>/`, from a folder with index.html, a development server on
 * `http://localhost`, or another server's web app, and passes the page's API requests (`/api/`,
 * `/preview-api/`; HTTP with streaming bodies, and WebSockets) to the connected server with the
 * sign-in's token. The page then calls its API at its own origin, as it does on a server, and never
 * sees the token.
 *
 * Only the app's window may use it:
 * - it listens on 127.0.0.1 only;
 * - every request must carry the host's key, a random value made when the app starts, which only
 *   the main process adds to requests of the trusted page's main frame (ui-session.ts): other
 *   programs on this computer, pages in a browser and iframes in the window are refused;
 * - the Host header must be the host's own address (no DNS rebinding);
 * - it sends no CORS headers, and passes on no cookie in either direction.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http, { type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import path from "node:path";
import type { Duplex } from "node:stream";
import { log } from "./log";
import { isApiPath, UI_HOST_KEY_HEADER } from "./ui-session";

export type UiHostSource = { kind: "folder"; folder: string } | { kind: "dev"; origin: string } | { kind: "web"; origin: string };

const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];

/** What a local UI setting names: a folder with index.html, an http://localhost development server, or another
 * server's https:// web app; null when it is none of them. */
export function parseUiHostSource(value: string | null): UiHostSource | null {
  const local = value?.trim();
  if (!local) return null;
  if (/^https?:\/\//i.test(local)) {
    let url: URL;
    try {
      url = new URL(local);
    } catch {
      return null;
    }
    if (url.username || url.password) return null;
    if (url.protocol === "http:") return LOOPBACK.includes(url.hostname) ? { kind: "dev", origin: url.origin } : null;
    return { kind: "web", origin: url.origin };
  }
  const folder = path.resolve(local);
  return path.isAbsolute(local) && fs.existsSync(path.join(folder, "index.html")) ? { kind: "folder", folder } : null;
}

/** The policy of the documents the host serves from a folder (as a server serves its web app's). */
const FOLDER_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://avatars.githubusercontent.com; media-src 'self' blob:; connect-src 'self'; worker-src 'self' blob:; frame-src https:; font-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

/** Request headers that are this hop's own, or that no upstream gets from the page. */
const DROPPED_REQUEST = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "cookie",
  "authorization",
  "origin",
  "referer",
  UI_HOST_KEY_HEADER,
]);
const DROPPED_RESPONSE = new Set(["connection", "keep-alive", "transfer-encoding", "set-cookie", "strict-transport-security", "alt-svc", "proxy-authenticate"]);

function requestHeaders(headers: IncomingHttpHeaders): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(headers)) if (value !== undefined && !DROPPED_REQUEST.has(name)) result[name] = value;
  return result;
}

export class UiHost {
  private server: http.Server | null = null;
  private port = 0;
  private source: UiHostSource | null = null;
  /** The key every request must carry (ui-session.ts adds it to the trusted page's requests). */
  readonly key = randomBytes(32).toString("hex");
  private readonly keyBytes = Buffer.from(this.key);

  /** `api()`: the connected server's origin and the sign-in's token there, read for each request. */
  constructor(private readonly api: () => { origin: string; token: string | null } | null) {}

  get origin(): string | null {
    return this.server && this.port ? `http://127.0.0.1:${this.port}` : null;
  }

  /** Serves `source` (starting the host on first use); resolves with the host's origin. */
  async start(source: UiHostSource): Promise<string> {
    this.source = source;
    if (!this.server) {
      const server = http.createServer((request, response) => this.handle(request, response));
      server.on("upgrade", (request, socket, head) => this.upgrade(request, socket, head));
      server.on("clientError", (_error, socket) => socket.destroy());
      // Event streams and long polls stay open: no time limit on a request.
      server.requestTimeout = 0;
      server.headersTimeout = 60_000;
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
      const address = server.address();
      this.port = typeof address === "object" && address ? address.port : 0;
      this.server = server;
      log.info(`The UI host listens on 127.0.0.1:${this.port}`);
    }
    log.info(`The UI host shows ${source.kind === "folder" ? source.folder : source.origin}`);
    return this.origin!;
  }

  stop(): void {
    this.source = null;
    this.server?.close();
    this.server?.closeAllConnections();
    this.server = null;
    this.port = 0;
  }

  /** The request names the host as its Host and carries the key. */
  private allowed(request: IncomingMessage): boolean {
    if (request.headers.host !== `127.0.0.1:${this.port}`) return false;
    const given = request.headers[UI_HOST_KEY_HEADER];
    if (typeof given !== "string") return false;
    const bytes = Buffer.from(given);
    return bytes.length === this.keyBytes.length && timingSafeEqual(bytes, this.keyBytes);
  }

  private refuse(response: ServerResponse, status: number, message: string) {
    if (response.headersSent) {
      response.destroy();
      return;
    }
    response.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
    response.end(message);
  }

  private handle(request: IncomingMessage, response: ServerResponse) {
    if (!this.allowed(request)) return this.refuse(response, 403, "This address answers only Otti Desktop's window.");
    const source = this.source;
    const pathname = new URL(request.url ?? "/", "http://host").pathname;
    if (isApiPath(pathname)) {
      const api = this.api();
      if (!api) return this.refuse(response, 503, "No server is chosen.");
      const target = new URL(request.url ?? "/", api.origin);
      if (target.origin !== api.origin) return this.refuse(response, 400, "Bad request");
      const headers = requestHeaders(request.headers);
      if (api.token) headers.authorization = `Bearer ${api.token}`;
      return this.forward(request, response, target, headers);
    }
    if (!source) return this.refuse(response, 503, "No UI is chosen.");
    if (source.kind === "folder") return void this.serveFolder(request, response, source.folder, pathname);
    // Another server's web app: its pages and files only.
    if (source.kind === "web" && request.method !== "GET" && request.method !== "HEAD") return this.refuse(response, 405, "Method not allowed");
    this.forward(request, response, new URL(request.url ?? "/", source.origin), requestHeaders(request.headers));
  }

  /** Passes the request on to `target` and its answer back, both streamed. */
  private forward(request: IncomingMessage, response: ServerResponse, target: URL, headers: Record<string, string | string[]>) {
    const client = target.protocol === "https:" ? https : http;
    const upstream = client.request(target, { method: request.method, headers: { ...headers, host: target.host } });
    upstream.on("response", (answer) => {
      const out: Record<string, string | string[]> = {};
      for (const [name, value] of Object.entries(answer.headers)) if (value !== undefined && !DROPPED_RESPONSE.has(name)) out[name] = value;
      // A redirect within the upstream stays on the host.
      if (typeof out.location === "string" && out.location.startsWith(`${target.origin}/`)) out.location = out.location.slice(target.origin.length);
      response.writeHead(answer.statusCode ?? 502, answer.statusMessage, out);
      answer.pipe(response);
      answer.on("error", () => response.destroy());
    });
    upstream.on("error", (error) => this.refuse(response, 502, `Can't reach ${target.host}: ${error.message}`));
    // The page went away (a closed event stream, a cancelled request): so does the request upstream.
    response.on("close", () => {
      if (!response.writableFinished) upstream.destroy();
    });
    request.pipe(upstream);
  }

  private async serveFolder(request: IncomingMessage, response: ServerResponse, folder: string, pathname: string) {
    if (request.method !== "GET" && request.method !== "HEAD") return this.refuse(response, 405, "Method not allowed");
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return this.refuse(response, 400, "Bad request");
    }
    if (decoded.includes("\0")) return this.refuse(response, 400, "Bad request");
    const base = path.resolve(folder);
    let file = path.resolve(base, `.${decoded.endsWith("/") ? `${decoded}index.html` : decoded}`);
    if (file !== base && !file.startsWith(base + path.sep)) return this.refuse(response, 404, "Not found");
    let stat = await fs.promises.stat(file).catch(() => null);
    // A view the UI routes itself: its document.
    if (!stat?.isFile() && !path.extname(file)) {
      file = path.join(base, "index.html");
      stat = await fs.promises.stat(file).catch(() => null);
    }
    if (!stat?.isFile()) return this.refuse(response, 404, "Not found");
    const headers: Record<string, string> = {
      "content-type": MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream",
      "content-length": String(stat.size),
      "x-content-type-options": "nosniff",
      "cache-control": "no-cache",
    };
    if (file.endsWith(".html")) {
      headers["content-security-policy"] = FOLDER_CSP;
      headers["x-frame-options"] = "DENY";
      headers["referrer-policy"] = "strict-origin-when-cross-origin";
    }
    response.writeHead(200, headers);
    if (request.method === "HEAD") return void response.end();
    fs.createReadStream(file)
      .on("error", () => response.destroy())
      .pipe(response);
  }

  /** WebSockets: the API's (with the sign-in) to the server, and a development server's own (its live reload). */
  private upgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    const end = (status: string) => {
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    };
    socket.on("error", () => socket.destroy());
    if (!this.allowed(request)) return end("403 Forbidden");
    const pathname = new URL(request.url ?? "/", "http://host").pathname;
    const headers = requestHeaders(request.headers);
    let target: URL;
    if (isApiPath(pathname)) {
      const api = this.api();
      if (!api) return end("503 Service Unavailable");
      target = new URL(request.url ?? "/", api.origin);
      if (target.origin !== api.origin) return end("400 Bad Request");
      if (api.token) headers.authorization = `Bearer ${api.token}`;
    } else if (this.source?.kind === "dev") {
      target = new URL(request.url ?? "/", this.source.origin);
    } else return end("404 Not Found");
    const client = target.protocol === "https:" ? https : http;
    const upstream = client.request(target, {
      method: "GET",
      headers: { ...headers, host: target.host, connection: "Upgrade", upgrade: String(request.headers.upgrade ?? "websocket") },
    });
    upstream.on("upgrade", (answer, upstreamSocket, upstreamHead) => {
      const lines = ["HTTP/1.1 101 Switching Protocols"];
      for (let index = 0; index + 1 < answer.rawHeaders.length; index += 2) {
        const name = answer.rawHeaders[index]!;
        if (name.toLowerCase() === "set-cookie") continue;
        lines.push(`${name}: ${answer.rawHeaders[index + 1]}`);
      }
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (upstreamHead.length) socket.write(upstreamHead);
      if (head.length) upstreamSocket.write(head);
      upstreamSocket.on("error", () => socket.destroy());
      socket.on("close", () => upstreamSocket.destroy());
      upstreamSocket.on("close", () => socket.destroy());
      upstreamSocket.pipe(socket);
      socket.pipe(upstreamSocket);
    });
    // Refused upstream: its answer goes back as it is.
    upstream.on("response", (answer) => {
      const lines = [`HTTP/1.1 ${answer.statusCode ?? 502} ${answer.statusMessage ?? ""}`];
      for (let index = 0; index + 1 < answer.rawHeaders.length; index += 2) {
        const name = answer.rawHeaders[index]!;
        if (DROPPED_RESPONSE.has(name.toLowerCase())) continue;
        lines.push(`${name}: ${answer.rawHeaders[index + 1]}`);
      }
      lines.push("Connection: close");
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
      answer.pipe(socket);
    });
    upstream.on("error", () => end("502 Bad Gateway"));
    upstream.end();
  }
}
