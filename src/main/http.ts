import os from "node:os";
import { appVersion, BUILD } from "./build-info";

/** Identifies the app to the server in every request it makes. */
export function clientHeaders(): Record<string, string> {
  return { "user-agent": `OttiDesktop/${appVersion()} (${BUILD}; ${process.platform} ${os.arch()}) Electron/${process.versions.electron}` };
}

export type JsonResult = { status: number; ok: boolean; body: unknown; text: string };

/** A JSON request with a timeout. Network failures throw; any HTTP status resolves. */
export async function requestJson(
  url: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<JsonResult> {
  const timeout = AbortSignal.timeout(init.timeoutMs ?? 30_000);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  const response = await fetch(url, {
    method: init.method ?? "GET",
    headers: {
      accept: "application/json",
      ...clientHeaders(),
      ...(init.headers ?? {}),
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    signal,
    // A request with the sign-in is answered by the server itself: a redirect elsewhere is returned as it is, never followed.
    redirect: Object.keys(init.headers ?? {}).some((name) => name.toLowerCase() === "authorization") ? "manual" : "follow",
  });
  const text = await response.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  return { status: response.status, ok: response.ok, body, text };
}

/** The server's own words for a failed answer: its `error` (or `message`) and `code`. */
export function errorOf(result: Pick<JsonResult, "status" | "body">): { code: string | null; message: string } {
  const body = result.body && typeof result.body === "object" ? (result.body as Record<string, unknown>) : {};
  const message = typeof body.error === "string" ? body.error : typeof body.message === "string" ? body.message : `Request failed (${result.status})`;
  return { code: typeof body.code === "string" ? body.code : null, message };
}

export function describeError(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError") return "the request timed out";
    if (error.name === "AbortError") return "the request was cancelled";
    const cause = (error as Error & { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message) return `${error.message} (${cause.message})`;
    return error.message;
  }
  return String(error);
}

/** A server origin from what a person typed: https:// is added when no scheme is given;
 * only http(s) origins without credentials, query or fragment are accepted. */
export function normalizeServerOrigin(value: string): string {
  const trimmed = value.trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const url = new URL(withScheme);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("The server must be an http(s) address.");
  if (url.username || url.password) throw new Error("The server address must not carry credentials.");
  // Plain http would send the sign-in in clear text and let the network change the UI: only for this computer.
  if (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw new Error("Use the server's https:// address (plain http works only for localhost).");
  return url.origin;
}

export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
