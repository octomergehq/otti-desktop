/**
 * The desktop app's official releases: where they are published, what a release's manifest
 * (`release.json`) holds, and which of its files fits a computer. Plain TypeScript without imports:
 * the desktop reads it to update itself and to offer downloads, the release process writes
 * manifests with it, and a server reads its channel's manifest to tell signed-in desktops the
 * newest version.
 *
 * The layout below `RELEASES_BASE`:
 *
 *   <version>/   a release: its packages, electron-updater's files (latest*.yml and the .blockmap
 *                files), SHA256SUMS and release.json. Nothing in a version's folder changes once
 *                it is published.
 *   stable/      the stable channel, the one place that changes: copies of the newest release's
 *                latest*.yml and release.json, whose addresses point into its version's folder
 *                (`../<version>/<file>`).
 *
 * Official builds check the stable channel; forks and development builds never update.
 */

/** Where official releases are published. */
export const RELEASES_BASE = "https://downloads.octomerge.dev/otti-desktop/";
/** The stable channel: the update feed of official builds. */
export const STABLE_CHANNEL = `${RELEASES_BASE}stable/`;
/** A release's manifest, in its version's folder and in the channel. */
export const RELEASE_MANIFEST = "release.json";

export type ReleasePlatform = "darwin" | "win32" | "linux";
export type ReleaseArch = "x64" | "arm64";
/** What a file is: a package people install (dmg, zip, nsis, appimage, deb, tar.gz), or a file
 * electron-updater reads (`update-info`: latest*.yml; `blockmap`: for downloading only what changed). */
export type ReleaseFileKind = "dmg" | "zip" | "nsis" | "appimage" | "deb" | "tar.gz" | "blockmap" | "update-info";

export interface ReleaseFile {
  /** The file's name in its version's folder. */
  name: string;
  /** Its address, relative to the manifest that lists it: the name in the version's folder,
   * `../<version>/<name>` in the channel. */
  url: string;
  platform: ReleasePlatform;
  /** null for a file of every architecture of its platform (latest-mac.yml). */
  arch: ReleaseArch | null;
  kind: ReleaseFileKind;
  size: number;
  /** Lowercase hex. */
  sha256: string;
}

export interface PlatformRelease {
  arches: ReleaseArch[];
  /** Whether the platform's packages carry a code signature: Developer ID on macOS, Authenticode
   * on Windows. Linux packages are never code-signed: SHA256SUMS and this manifest give their checksums. */
  signed: boolean;
  /** macOS: notarized by Apple, with the ticket stapled to the app and the disk images. */
  notarized?: boolean;
  /** Who signed: the Apple team ID (macOS), the certificate's publisher (Windows). */
  signer?: string | null;
  /** The oldest system version the packages run on: macOS's `LSMinimumSystemVersion`, Windows's version. */
  minimumSystemVersion?: string | null;
  /** Linux: the newest glibc symbol version the app's executable needs. */
  minimumGlibcVersion?: string | null;
}

export interface ReleaseManifest {
  schemaVersion: 1;
  name: "otti-desktop";
  /** A release version: major.minor.patch. */
  version: string;
  /** The source revision it was built from: a 40-character git commit. */
  revision: string;
  /** When the release was assembled (ISO 8601). */
  createdAt: string;
  platforms: Partial<Record<ReleasePlatform, PlatformRelease>>;
  files: ReleaseFile[];
}

const PLATFORMS: readonly ReleasePlatform[] = ["darwin", "win32", "linux"];
const ARCHES: readonly ReleaseArch[] = ["x64", "arm64"];
const KINDS: readonly ReleaseFileKind[] = ["dmg", "zip", "nsis", "appimage", "deb", "tar.gz", "blockmap", "update-info"];
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const RELEASE_VERSION = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const OS_VERSION = /^\d{1,4}(?:\.\d{1,4}){0,3}$/;

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** Whether `value` is a release version (major.minor.patch, no prerelease or build). */
export function isReleaseVersion(value: unknown): value is string {
  return typeof value === "string" && RELEASE_VERSION.test(value);
}

/**
 * Compares two versions: major.minor.patch, then a release ranks above its prereleases, then
 * prereleases by their dot-separated identifiers (numbers numerically, below words), as semver
 * orders them. Build metadata (`+…`) is ignored. Returns a negative number, 0 or a positive number;
 * a value that isn't a version ranks below any version.
 */
export function compareVersions(a: string, b: string): number {
  const parse = (value: string) => {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value);
    return match ? { core: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] ? match[4].split(".") : [] } : null;
  };
  const left = parse(a);
  const right = parse(b);
  if (!left || !right) return left ? 1 : right ? -1 : 0;
  for (let index = 0; index < 3; index += 1) if (left.core[index] !== right.core[index]) return left.core[index]! - right.core[index]!;
  if (!left.pre.length || !right.pre.length) return left.pre.length ? -1 : right.pre.length ? 1 : 0;
  for (let index = 0; index < Math.max(left.pre.length, right.pre.length); index += 1) {
    const x = left.pre[index];
    const y = right.pre[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xNumber = /^\d+$/.test(x);
    const yNumber = /^\d+$/.test(y);
    if (xNumber && yNumber) return Number(x) - Number(y);
    if (xNumber !== yNumber) return xNumber ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

function parseFile(value: unknown): ReleaseFile | null {
  if (!isRecord(value)) return null;
  const { name, url, platform, arch, kind, size, sha256 } = value;
  if (typeof name !== "string" || !FILE_NAME.test(name)) return null;
  // The manifest checks its exact form: the name, or `../<version>/<name>`.
  if (typeof url !== "string" || url.length > 300) return null;
  if (!PLATFORMS.includes(platform as ReleasePlatform)) return null;
  if (arch !== null && !ARCHES.includes(arch as ReleaseArch)) return null;
  if (!KINDS.includes(kind as ReleaseFileKind)) return null;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) return null;
  if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) return null;
  return { name, url, platform: platform as ReleasePlatform, arch: arch as ReleaseArch | null, kind: kind as ReleaseFileKind, size, sha256 };
}

function parsePlatform(value: unknown): PlatformRelease | null {
  if (!isRecord(value)) return null;
  const arches = Array.isArray(value.arches) ? value.arches.filter((arch): arch is ReleaseArch => ARCHES.includes(arch as ReleaseArch)) : [];
  if (!arches.length || arches.length !== (value.arches as unknown[]).length || typeof value.signed !== "boolean") return null;
  const text = (field: unknown, pattern: RegExp) => (typeof field === "string" && pattern.test(field) ? field : null);
  return {
    arches,
    signed: value.signed,
    ...(typeof value.notarized === "boolean" ? { notarized: value.notarized } : {}),
    signer: typeof value.signer === "string" && value.signer.length <= 200 ? value.signer : null,
    minimumSystemVersion: text(value.minimumSystemVersion, OS_VERSION),
    minimumGlibcVersion: text(value.minimumGlibcVersion, OS_VERSION),
  };
}

/** A release manifest as published, or null when it isn't one: every field is checked, and
 * every file named once. */
export function parseReleaseManifest(value: unknown): ReleaseManifest | null {
  if (!isRecord(value) || value.schemaVersion !== 1 || value.name !== "otti-desktop") return null;
  if (!isReleaseVersion(value.version)) return null;
  if (typeof value.revision !== "string" || !/^[0-9a-f]{40}$/.test(value.revision)) return null;
  if (typeof value.createdAt !== "string" || Number.isNaN(Date.parse(value.createdAt))) return null;
  if (!Array.isArray(value.files) || value.files.length === 0 || value.files.length > 200 || !isRecord(value.platforms)) return null;
  const files: ReleaseFile[] = [];
  for (const entry of value.files) {
    const file = parseFile(entry);
    if (!file || files.some((other) => other.name === file.name)) return null;
    if (file.url !== file.name && file.url !== `../${value.version}/${file.name}`) return null;
    files.push(file);
  }
  const platforms: ReleaseManifest["platforms"] = {};
  for (const [key, entry] of Object.entries(value.platforms)) {
    if (!PLATFORMS.includes(key as ReleasePlatform)) return null;
    const platform = parsePlatform(entry);
    if (!platform) return null;
    platforms[key as ReleasePlatform] = platform;
  }
  if (files.some((file) => !platforms[file.platform])) return null;
  return { schemaVersion: 1, name: "otti-desktop", version: value.version, revision: value.revision, createdAt: value.createdAt, platforms, files };
}

/**
 * A file's address: `file.url` resolved against the manifest's own address. Only an https address
 * inside `base` (the releases' folder the manifest belongs to) is returned; anything else is null.
 */
export function releaseFileUrl(file: Pick<ReleaseFile, "url" | "name">, manifestUrl: string, base: string): string | null {
  try {
    const resolved = new URL(file.url, manifestUrl);
    const root = new URL(base);
    if (resolved.protocol !== root.protocol || (resolved.protocol !== "https:" && !isLoopbackHttp(resolved))) return null;
    if (resolved.host !== root.host || !resolved.pathname.startsWith(root.pathname) || !resolved.pathname.endsWith(`/${file.name}`)) return null;
    if (resolved.username || resolved.password || resolved.search || resolved.hash) return null;
    return resolved.toString();
  } catch {
    return null;
  }
}

/** http on this computer: what a test feed may use (fork and development builds only). */
export function isLoopbackHttp(url: URL): boolean {
  return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

/** How an installed copy came to the computer, which decides the download that replaces it. */
export type InstallKind = "dmg" | "nsis" | "zip" | "appimage" | "deb" | "tar.gz";

/** The package for a computer: the one matching how it was installed (`kind`), else the platform's
 * usual one (the disk image on macOS, the installer on Windows, the AppImage on Linux). */
export function releaseDownload(manifest: ReleaseManifest, target: { platform: string; arch: string; kind?: InstallKind | null }): ReleaseFile | null {
  const usual: Record<ReleasePlatform, InstallKind> = { darwin: "dmg", win32: "nsis", linux: "appimage" };
  if (!PLATFORMS.includes(target.platform as ReleasePlatform)) return null;
  const platform = target.platform as ReleasePlatform;
  const packages = manifest.files.filter((file) => file.platform === platform && file.arch === target.arch);
  // On macOS the zip carries the same app as the disk image.
  const wanted = target.kind === "zip" && platform === "darwin" ? "dmg" : (target.kind ?? usual[platform]);
  return packages.find((file) => file.kind === wanted) ?? packages.find((file) => file.kind === usual[platform]) ?? null;
}
