import type { LocalClientKind } from "../shared/bridge";
import { describeError, requestJson } from "./http";
import { log } from "./log";

/** `GET /api/desktop/bootstrap`: what the connected server tells the app after sign-in. */
export interface DesktopBootstrap {
  server: { origin: string; productName: string; webOrigin: string };
  clients: {
    targetVersion: string;
    registry: string;
    frontDoors: boolean;
    packages: { cli: string; worker: string; browser: string; connect: string | null };
    connectVersion: string | null;
    /** The sha512 integrity of each package installed by name, as the registry serves it. */
    integrity?: Record<string, string>;
    /** The environment's client target as it was published: the working packages' integrity and their source revision. */
    release?: { revision: string; version: string; packages: Record<string, string> } | null;
  };
  desktop: {
    /** The app's newest release in the server's release channel, and its package for this computer. */
    latestAppVersion: string | null;
    downloadUrl: string | null;
  };
}

/** Where to install this computer's clients from, and at which version. */
export interface ClientRelease {
  targetVersion: string;
  registry: string;
  packages: Record<Exclude<LocalClientKind, "remote"> | "cli", string | null>;
  /** The version to pin Octomerge Connect to (its releases follow the server's). */
  connectVersion: string | null;
  /** The SHA-512 integrity the server gives for each package (front doors and working packages). */
  integrity: Record<string, string>;
  /** The source revision the working packages' metadata must name, when the server gives it. */
  revision: string | null;
  source: "bootstrap" | "user-browser";
}

const DEFAULT_PACKAGES = {
  cli: "@octomerge/otti",
  worker: "@octomerge/otti-worker",
  browser: "@octomerge/otti-browser",
  connect: "@octomerge/otti-connect",
} as const;

const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;

/** An npm registry the clients may install from: https only, no credentials, query or fragment. */
export function validRegistry(value: unknown): string | null {
  if (!isText(value) || value.length > 500) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

/** A version the installs may pin: an exact semver version (no ranges or tags). */
export function validVersion(value: unknown): string | null {
  return isText(value) && value.length <= 100 && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(value) ? value : null;
}

/** Package name → sha512 integrity, keeping only well-formed entries. */
function integrityMap(value: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (!value || typeof value !== "object") return result;
  for (const [name, integrity] of Object.entries(value as Record<string, unknown>))
    if (/^@(octomerge|ricsam)\/[a-z0-9][a-z0-9._-]*$/.test(name) && typeof integrity === "string" && /^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity)) result[name] = integrity;
  return result;
}

/** A package name of the @octomerge scope only: the app installs nothing else. */
function validPackage(value: unknown, fallback: string | null): string | null {
  if (value === null) return null;
  return isText(value) && /^@octomerge\/[a-z0-9][a-z0-9._-]*$/.test(value) ? value : fallback;
}

/** An http(s) origin, or null: what the app opens in the browser for the server's web app. */
export function webOrigin(value: unknown): string | null {
  if (!isText(value)) return null;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password ? url.origin : null;
  } catch {
    return null;
  }
}

export async function fetchBootstrap(origin: string, token: string): Promise<DesktopBootstrap | null> {
  try {
    const result = await requestJson(`${origin}/api/desktop/bootstrap`, { headers: { authorization: `Bearer ${token}` }, timeoutMs: 15_000 });
    if (!result.ok || !result.body || typeof result.body !== "object") return null;
    const body = result.body as DesktopBootstrap;
    // What the app opens or shows from it is checked here: an origin that isn't http(s) falls back to the server's.
    if (body.server && typeof body.server === "object") body.server.webOrigin = webOrigin(body.server.webOrigin) ?? origin;
    else body.server = { origin, productName: "", webOrigin: origin };
    if (!body.desktop || typeof body.desktop !== "object") body.desktop = { latestAppVersion: null, downloadUrl: null };
    body.desktop.latestAppVersion = validVersion(body.desktop.latestAppVersion);
    body.desktop.downloadUrl = webOrigin(body.desktop.downloadUrl) ? String(body.desktop.downloadUrl) : null;
    return body;
  } catch (error) {
    log.warn(`Can't read ${origin}'s desktop bootstrap:`, describeError(error));
    return null;
  }
}

/**
 * The release this computer's clients should run: from the bootstrap, else (a server that
 * predates it) from `GET /api/user/browser`, whose install command names the registry.
 */
export async function resolveClientRelease(origin: string, token: string, bootstrap: DesktopBootstrap | null): Promise<ClientRelease | null> {
  const clients = bootstrap?.clients;
  const target = validVersion(clients?.targetVersion);
  const registry = validRegistry(clients?.registry);
  if (clients && target && registry) {
    const connect = validPackage(clients.packages?.connect ?? null, null);
    return {
      targetVersion: target,
      registry,
      packages: {
        cli: validPackage(clients.packages?.cli, DEFAULT_PACKAGES.cli),
        worker: validPackage(clients.packages?.worker, DEFAULT_PACKAGES.worker),
        browser: validPackage(clients.packages?.browser, DEFAULT_PACKAGES.browser),
        connect,
      },
      connectVersion: connect ? (validVersion(clients.connectVersion) ?? target) : null,
      integrity: {
        ...integrityMap(clients.integrity),
        ...(clients.release && clients.release.version === target ? integrityMap(clients.release.packages) : {}),
      },
      revision: clients.release && clients.release.version === target && /^[a-f0-9]{40}$/.test(String(clients.release.revision)) ? clients.release.revision : null,
      source: "bootstrap",
    };
  }
  try {
    const result = await requestJson(`${origin}/api/user/browser`, { headers: { authorization: `Bearer ${token}` }, timeoutMs: 15_000 });
    const body = result.body as { targetVersion?: unknown; connect?: { installCommand?: unknown; frontDoors?: unknown }; installCommand?: unknown } | null;
    if (!result.ok || !body) return null;
    const version = validVersion(body.targetVersion);
    const command = isText(body.connect?.installCommand) ? body.connect.installCommand : isText(body.installCommand) ? body.installCommand : "";
    const registryFromCommand = validRegistry(/--registry\s+(\S+)/.exec(command)?.[1]);
    if (!version || !registryFromCommand) return null;
    return {
      targetVersion: version,
      registry: registryFromCommand,
      packages: { ...DEFAULT_PACKAGES },
      connectVersion: version,
      integrity: {},
      revision: null,
      source: "user-browser",
    };
  } catch (error) {
    log.warn(`Can't read ${origin}'s client release:`, describeError(error));
    return null;
  }
}
