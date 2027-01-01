import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { app } from "electron";
import { findBun, findExecutable, searchPathOf } from "@ricsam/r5d-api/client-launch";
import { clientHeaders, describeError } from "./http";
import { log } from "./log";
import { extractZip } from "./zip";

/** The clients run on Bun; a worker needs 1.4 or newer, which covers the browser's 1.3. */
const MINIMUM_BUN = [1, 4, 0] as const;

/** The Bun release the app downloads when this computer has none that is new enough, with the
 * SHA-256 of each archive as Bun's SHASUMS256.txt for that release lists it. */
export const PINNED_BUN_VERSION = "1.4.5";
const PINNED_BUN_ARCHIVES: Record<string, string> = {
  "bun-darwin-aarch64": "b5d6bc2e13caf14e57c89661e89efd073ff16165b41bfe43882616410609cd10",
  "bun-darwin-x64-baseline": "fb0121739a7e80e7511b6bfe4d2116422b48ba18a013acadef0c425348e95891",
  "bun-linux-aarch64": "18656a3bf0ea5641f5796ae4213b75255579a70a0fded2f337933785568cdf84",
  "bun-linux-x64-baseline": "dcb23a18a1c2fff12d57bcef696dbbb42eb67fde29f43816ecb595459a24c463",
  "bun-windows-aarch64": "41f57d49c3c6811888d9633c569e40b4eb1f7e92b5e5336e3abd3af03187d77a",
  "bun-windows-x64-baseline": "3c081c73865e7a3453a9d514cc2ba3d699880621bcf67bb17241ff5194cb1d4b",
};

export type BunRuntime = { path: string; version: string; source: "system" | "downloaded" };

/** OTTI_DESKTOP_OWN_RUNTIMES=1: ignore this computer's Bun and Node.js and use the app's own
 * downloads (when the installed ones misbehave). */
const ownRuntimesOnly = () => process.env.OTTI_DESKTOP_OWN_RUNTIMES === "1";

function parseVersion(text: string): [number, number, number] | null {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function newEnough(version: [number, number, number]): boolean {
  for (let index = 0; index < 3; index += 1) {
    if (version[index]! > MINIMUM_BUN[index]!) return true;
    if (version[index]! < MINIMUM_BUN[index]!) return false;
  }
  return true;
}

/** The version `executable --version` prints, without blocking the app while it runs. */
function versionOf(executable: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile(executable, ["--version"], { encoding: "utf8", timeout: 15_000, windowsHide: true, env }, (error, stdout) => {
        const parsed = error ? null : parseVersion(stdout);
        resolve(parsed ? parsed.join(".") : null);
      });
    } catch {
      resolve(null);
    }
  });
}

const bunVersion = (executable: string) => versionOf(executable);

/** The archive of Bun for this computer, as Bun's releases name it. Baseline builds for x64 run on
 * every x64 processor. */
function bunArchiveName(): string | null {
  const arch = process.arch === "arm64" ? "aarch64" : process.arch === "x64" ? "x64" : null;
  if (!arch) return null;
  const platform = process.platform === "darwin" ? "darwin" : process.platform === "linux" ? "linux" : process.platform === "win32" ? "windows" : null;
  if (!platform) return null;
  return `bun-${platform}-${arch}${arch === "x64" ? "-baseline" : ""}`;
}

function runtimeDirectory(): string {
  return path.join(app.getPath("userData"), "runtime");
}

function downloadedBunPath(version = PINNED_BUN_VERSION): string {
  return path.join(runtimeDirectory(), `bun-${version}`, process.platform === "win32" ? "bun.exe" : "bun");
}

/** A Bun on this computer that is new enough: on PATH or in ~/.bun/bin, else the one the app downloaded. */
export async function findRuntime(): Promise<BunRuntime | null> {
  const system = ownRuntimesOnly() ? undefined : findBun(process.env);
  if (system) {
    const version = await bunVersion(system);
    const parsed = version ? parseVersion(version) : null;
    if (version && parsed && newEnough(parsed)) return { path: system, version, source: "system" };
  }
  const downloaded = downloadedBunPath();
  if (fs.existsSync(downloaded)) {
    const version = await bunVersion(downloaded);
    if (version) return { path: downloaded, version, source: "downloaded" };
  }
  return null;
}

async function download(url: string): Promise<Buffer> {
  const response = await fetch(url, { headers: clientHeaders(), redirect: "follow", signal: AbortSignal.timeout(10 * 60_000) });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

/** Bun's release archive `archive` (such as `bun-windows-x64-baseline`), from Bun's GitHub releases, checked against both the
 * checksum pinned in this app and the SHASUMS256.txt published with that release. */
export async function downloadBunArchive(archive: string, onProgress?: (message: string) => void): Promise<Buffer> {
  const pinned = PINNED_BUN_ARCHIVES[archive];
  if (!pinned) throw new Error(`Bun has no release named ${archive}.`);
  const base = `https://github.com/oven-sh/bun/releases/download/bun-v${PINNED_BUN_VERSION}`;
  onProgress?.(`Downloading Bun ${PINNED_BUN_VERSION}…`);
  log.info(`Downloading ${base}/${archive}.zip`);
  const [zip, sums] = await Promise.all([download(`${base}/${archive}.zip`), download(`${base}/SHASUMS256.txt`).then((buffer) => buffer.toString("utf8"))]);
  checkArchive("Bun", `${archive}.zip`, zip, sums, pinned);
  return zip;
}

/** Throws where a downloaded archive isn't the one this app expects, or `sums`, the release's list of checksums, names
 * another one. */
function checkArchive(product: string, name: string, archive: Buffer, sums: string, pinned: string): void {
  const published = sums
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .find((parts) => parts[1]?.replace(/^\*/, "") === name)?.[0];
  if (!published) throw new Error(`${product}'s SHASUMS256.txt lists no ${name}.`);
  if (published !== pinned) throw new Error(`${product}'s published checksum for ${name} differs from the one this app expects; nothing was installed.`);
  if (createHash("sha256").update(archive).digest("hex") !== pinned) throw new Error(`The downloaded ${name} doesn't match its checksum; nothing was installed.`);
}

let pending: Promise<BunRuntime> | null = null;

/**
 * A Bun to run the clients: this computer's when it is new enough, else Bun's official release (`downloadBunArchive`),
 * unpacked into `<userData>/runtime/bun-<version>/`.
 */
export async function ensureRuntime(onProgress?: (message: string) => void): Promise<BunRuntime> {
  const found = await findRuntime();
  if (found) return found;
  pending ??= (async () => {
    const archive = bunArchiveName();
    if (!archive) throw new Error(`Bun has no release for ${process.platform} ${process.arch}.`);
    const zip = await downloadBunArchive(archive, onProgress);
    const target = path.dirname(downloadedBunPath());
    const staging = `${target}.partial-${process.pid}`;
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(staging, { recursive: true });
    const files = extractZip(zip, staging);
    const executable = files.find((file) => path.basename(file) === (process.platform === "win32" ? "bun.exe" : "bun"));
    if (!executable) throw new Error(`${archive}.zip holds no bun executable.`);
    fs.chmodSync(executable, 0o755);
    fs.rmSync(target, { recursive: true, force: true });
    fs.mkdirSync(target, { recursive: true });
    fs.renameSync(executable, downloadedBunPath());
    fs.rmSync(staging, { recursive: true, force: true });
    const version = await bunVersion(downloadedBunPath());
    if (!version) throw new Error("The downloaded Bun doesn't run on this computer.");
    log.info(`Bun ${version} installed in ${target}`);
    return { path: downloadedBunPath(), version, source: "downloaded" as const };
  })().finally(() => {
    pending = null;
  });
  return pending.catch((error) => {
    throw new Error(`Can't get Bun: ${describeError(error)}`);
  });
}

/** Node.js, which the worker's keeper (its terminals), its automatic updates (npm) and Octomerge Connect's
 * agents need. A Node.js on this computer from this major version on is used as it is. */
const MINIMUM_NODE_MAJOR = 20;

/** The Node.js release the app downloads when this computer has none, an LTS release, with the
 * SHA-256 of each archive as its SHASUMS256.txt lists it. */
export const PINNED_NODE_VERSION = "24.24.0";
const PINNED_NODE_ARCHIVES: Record<string, string> = {
  "darwin-arm64.tar.gz": "a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14",
  "darwin-x64.tar.gz": "584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272",
  "linux-arm64.tar.gz": "b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8",
  "linux-x64.tar.gz": "dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937",
  "win-arm64.zip": "e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f",
  "win-x64.zip": "97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc",
};

export type NodeRuntime = { binDirectory: string; node: string; version: string; source: "system" | "downloaded" };

const nodeVersion = (executable: string) => versionOf(executable, { ...process.env, ELECTRON_RUN_AS_NODE: undefined });

/** A `node` on PATH, or where Homebrew and the official installers put it. */
function systemNode(): string | null {
  const names = process.platform === "win32" ? ["node.exe"] : ["node"];
  const candidates: string[] = [];
  for (const directory of (process.env.PATH ?? process.env.Path ?? "").split(path.delimiter)) {
    if (directory) for (const name of names) candidates.push(path.join(directory.replace(/^"(.*)"$/, "$1"), name));
  }
  if (process.platform === "darwin") candidates.push("/opt/homebrew/bin/node", "/usr/local/bin/node");
  if (process.platform === "linux") candidates.push("/usr/local/bin/node", "/usr/bin/node");
  if (process.platform === "win32" && process.env.ProgramFiles) candidates.push(path.join(process.env.ProgramFiles, "nodejs", "node.exe"));
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Not here.
    }
  }
  return null;
}

function downloadedNodeDirectory(version = PINNED_NODE_VERSION): string {
  return path.join(runtimeDirectory(), `node-${version}`);
}

function nodeOf(directory: string): { binDirectory: string; node: string } {
  const binDirectory = process.platform === "win32" ? directory : path.join(directory, "bin");
  return { binDirectory, node: path.join(binDirectory, process.platform === "win32" ? "node.exe" : "node") };
}

/** Node.js on this computer when it is new enough, else the one the app downloaded. */
export async function findNodeRuntime(own = false): Promise<NodeRuntime | null> {
  const system = own || ownRuntimesOnly() ? null : systemNode();
  if (system) {
    const version = await nodeVersion(system);
    if (version && Number(version.split(".")[0]) >= MINIMUM_NODE_MAJOR) return { binDirectory: path.dirname(system), node: system, version, source: "system" };
  }
  const downloaded = nodeOf(downloadedNodeDirectory());
  if (fs.existsSync(downloaded.node)) {
    const version = await nodeVersion(downloaded.node);
    if (version) return { ...downloaded, version, source: "downloaded" };
  }
  return null;
}

/** The official release archive of Node.js for `platform` (such as `linux-x64.tar.gz`) from nodejs.org, checked against both
 * the checksum pinned in this app and the release's SHASUMS256.txt, and its name. */
export async function downloadNodeArchive(platform: string, onProgress?: (message: string) => void): Promise<{ name: string; archive: Buffer }> {
  const pinned = PINNED_NODE_ARCHIVES[platform];
  if (!pinned) throw new Error(`Node.js has no release for ${platform}.`);
  const name = `node-v${PINNED_NODE_VERSION}-${platform}`;
  const base = `https://nodejs.org/dist/v${PINNED_NODE_VERSION}`;
  onProgress?.(`Downloading Node.js ${PINNED_NODE_VERSION}…`);
  log.info(`Downloading ${base}/${name}`);
  const [archive, sums] = await Promise.all([download(`${base}/${name}`), download(`${base}/SHASUMS256.txt`).then((buffer) => buffer.toString("utf8"))]);
  checkArchive("Node.js", name, archive, sums, pinned);
  return { name, archive };
}

let pendingNode: Promise<NodeRuntime> | null = null;

/**
 * Node.js for the clients: this computer's when it is new enough, else the official release
 * (`downloadNodeArchive`), unpacked into `<userData>/runtime/node-<version>/`.
 */
export async function ensureNodeRuntime(onProgress?: (message: string) => void, own = false): Promise<NodeRuntime> {
  const found = await findNodeRuntime(own);
  if (found) return found;
  pendingNode ??= (async () => {
    const arch = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "x64" : null;
    const platform = process.platform === "darwin" ? "darwin" : process.platform === "linux" ? "linux" : process.platform === "win32" ? "win" : null;
    if (!arch || !platform) throw new Error(`Node.js has no release for ${process.platform} ${process.arch}.`);
    const { name, archive } = await downloadNodeArchive(`${platform}-${arch}.${platform === "win" ? "zip" : "tar.gz"}`, onProgress);
    const target = downloadedNodeDirectory();
    const staging = `${target}.partial-${process.pid}`;
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(staging, { recursive: true });
    if (name.endsWith(".zip")) extractZip(archive, staging);
    else {
      // tar keeps the archive's symlinks (bin/npm, bin/npx), which npm needs.
      const file = path.join(staging, name);
      fs.writeFileSync(file, archive);
      const failure = await new Promise<string | null>((resolve) => {
        const child = spawn("tar", ["-xzf", file, "-C", staging], { stdio: ["ignore", "ignore", "pipe"] });
        let stderr = "";
        child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
        const timer = setTimeout(() => child.kill(), 5 * 60_000);
        child.once("error", (error) => {
          clearTimeout(timer);
          resolve(error.message);
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          resolve(code === 0 ? null : stderr.trim() || `tar failed (${code})`);
        });
      });
      fs.rmSync(file, { force: true });
      if (failure) throw new Error(`Can't unpack ${name}: ${failure}`);
    }
    const unpacked = path.join(staging, name.replace(/\.(tar\.gz|zip)$/, ""));
    if (!fs.existsSync(nodeOf(unpacked).node)) throw new Error(`${name} holds no node executable.`);
    fs.rmSync(target, { recursive: true, force: true });
    fs.renameSync(unpacked, target);
    fs.rmSync(staging, { recursive: true, force: true });
    const installed = nodeOf(target);
    const version = await nodeVersion(installed.node);
    if (!version) throw new Error("The downloaded Node.js doesn't run on this computer.");
    log.info(`Node.js ${version} installed in ${target}`);
    return { ...installed, version, source: "downloaded" as const };
  })().finally(() => {
    pendingNode = null;
  });
  return pendingNode.catch((error) => {
    throw new Error(`Can't get Node.js: ${describeError(error)}`);
  });
}

/** Git for Windows, which a worker's repositories need on Windows and whose Git Bash runs agents' commands there: the
 * release the app downloads when this computer has none, in its portable edition, with the SHA-256 of each archive as
 * the release lists it. */
const PINNED_GIT = { tag: "v2.56.1.windows.2", version: "2.56.1.2" };
const PINNED_GIT_ARCHIVES: Record<string, { name: string; sha256: string }> = {
  x64: { name: `PortableGit-${PINNED_GIT.version}-64-bit.7z.exe`, sha256: "61c3b2828a05e801c8b0f70abfd6df3d8af8c25dfd117d96aadb28f6f326f391" },
  arm64: { name: `PortableGit-${PINNED_GIT.version}-arm64.7z.exe`, sha256: "6f417e0941afd7fb2db81ffea2984bb77b8df23e595cb183bc38fb3b6d43e30e" },
};

/** 7-Zip's console program, which unpacks those archives without a window (`unpackGit`), with its SHA-256. */
const PINNED_7ZR = { url: "https://github.com/ip7z/7zip/releases/download/26.06/7zr.exe", sha256: "e80db2dad715a6c5adabe292d31ed54e11f4e9b99ca349827b50573b175891bc" };

const gitFolder = () => path.join(runtimeDirectory(), `git-${PINNED_GIT.version}`);
/** Written last: without it the folder is what an interrupted download left. */
const gitIsWhole = () => fs.existsSync(path.join(gitFolder(), ".whole"));

/** Where the app's own Git for Windows has the programs that belong on PATH; null where it has none. A computer with a
 * Git for Windows of its own uses that one. */
export function ownGitDirectory(): string | null {
  return process.platform === "win32" && gitIsWhole() && !hasInstalledGitBash() ? path.join(gitFolder(), "cmd") : null;
}

let pendingGit: Promise<void> | null = null;

/** Git for Windows for the app's worker: this computer's, else its official portable edition from its GitHub release,
 * checked against the checksum pinned in this app, which unpacks itself into `<userData>/runtime/git-<version>/`. */
export async function ensureGit(onProgress?: (message: string) => void): Promise<void> {
  if (process.platform !== "win32" || hasGitBash()) return;
  pendingGit ??= (async () => {
    const pinned = PINNED_GIT_ARCHIVES[process.arch];
    if (!pinned) throw new Error(`Git for Windows has no release for ${process.arch}.`);
    const url = `https://github.com/git-for-windows/git/releases/download/${PINNED_GIT.tag}/${pinned.name}`;
    onProgress?.(`Downloading Git for Windows ${PINNED_GIT.version}…`);
    log.info(`Downloading ${url}`);
    const archive = await download(url);
    if (createHash("sha256").update(archive).digest("hex") !== pinned.sha256) throw new Error(`The downloaded ${pinned.name} doesn't match its checksum; nothing was installed.`);
    const target = gitFolder();
    fs.mkdirSync(runtimeDirectory(), { recursive: true });
    const program = path.join(runtimeDirectory(), `${process.pid}-${pinned.name}`);
    fs.writeFileSync(program, archive);
    onProgress?.("Installing Git for Windows…");
    try {
      const failure = await unpackGit(program, target);
      if (failure || !fs.existsSync(path.join(target, "bin", "bash.exe"))) throw new Error(`Can't unpack ${pinned.name}: ${failure ?? "it holds no Git Bash"}`);
    } finally {
      discard(program);
    }
    const version = await versionOf(path.join(target, "cmd", "git.exe"));
    if (!version) throw new Error("The downloaded Git for Windows doesn't run on this computer.");
    fs.writeFileSync(path.join(target, ".whole"), "");
    log.info(`Git for Windows ${version} installed in ${target}`);
  })().finally(() => {
    pendingGit = null;
  });
  return pendingGit.catch((error) => {
    throw new Error(`Can't get Git for Windows: ${describeError(error)}`);
  });
}

/** Deletes a program that has done its work. A virus scanner may hold it for longer than that: what is left does no harm. */
function discard(file: string): void {
  try {
    fs.rmSync(file, { force: true, maxRetries: 5 });
  } catch (error) {
    log.warn(`${file} can't be deleted yet: ${describeError(error)}`);
  }
}

/**
 * Unpacks the portable Git for Windows, an archive that is a program and unpacks itself, into `target`; answers why it
 * couldn't, or null. 7-Zip does it where it can: the archive's own program has a window, hidden but with the keyboard for
 * as long as it works, and when that closes, Windows brings back to the front what the person used before, such as the
 * browser they signed in with, over the app's setup. 7-Zip's program isn't signed, so where Smart App Control is on, the
 * archive still does it itself.
 */
async function unpackGit(archive: string, target: string): Promise<string | null> {
  const run = (program: string, args: string[]) =>
    new Promise<string | null>((resolve) => {
      fs.mkdirSync(target, { recursive: true });
      execFile(program, args, { cwd: target, timeout: 10 * 60_000, windowsHide: true }, (error) => resolve(error ? describeError(error) : null));
    });
  const empty = () => fs.rmSync(target, { recursive: true, force: true, maxRetries: 5 });
  const sevenZip = path.join(runtimeDirectory(), `${process.pid}-7zr.exe`);
  empty();
  if (!(await smartAppControlIsOn()))
    try {
      const program = await download(PINNED_7ZR.url);
      if (createHash("sha256").update(program).digest("hex") !== PINNED_7ZR.sha256) throw new Error("the downloaded program doesn't match its checksum");
      fs.writeFileSync(sevenZip, program);
      const failure = await run(sevenZip, ["x", archive, `-o${target}`, "-y", "-bso0", "-bsp0"]);
      if (failure) throw new Error(failure);
      // What the archive starts when it has unpacked itself. The script deletes itself at its end, so the exit code says nothing.
      const setUp = await run(path.join(target, "git-bash.exe"), ["--needs-console", "--hide", "--no-cd", "--command=post-install.bat"]);
      if (fs.existsSync(path.join(target, "post-install.bat"))) throw new Error(`its own setup didn't end: ${setUp ?? "no reason"}`);
      return null;
    } catch (error) {
      log.warn(`7-Zip couldn't unpack Git for Windows, so it unpacks itself: ${describeError(error)}`);
      empty();
    } finally {
      discard(sevenZip);
    }
  return run(archive, ["-y", `-o${target}`]);
}

/** Whether Smart App Control is on, which refuses programs that aren't signed and says so to the person. While it only
 * evaluates a new Windows, it refuses nothing; a Windows 10 has none. True also where it can't be told. */
function smartAppControlIsOn(): Promise<boolean> {
  const reg = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe");
  const query = ["query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\CI\\Policy", "/v", "VerifiedAndReputablePolicyState"];
  // Its exit code 1 says that there is no such value. Any other failure is none of its answers.
  const answer = (error: Error | null, stdout: string) => (error && typeof (error as { code?: unknown }).code !== "number" ? true : /\b0x1\b/.test(stdout));
  return new Promise<boolean>((resolve) => execFile(reg, query, { encoding: "utf8", windowsHide: true, timeout: 5_000 }, (error, stdout) => resolve(answer(error, stdout)))).catch(() => true);
}

/** Whether agents' commands can run in Git Bash on this Windows computer: its own, or the app's. Without it, a remote
 * only starts when it is told which shell to use. */
export const hasGitBash = (): boolean => gitIsWhole() || hasInstalledGitBash();

/**
 * Whether Git for Windows is installed on this computer. Looks where otti-worker does: on PATH, beside the git.exe on
 * PATH, and where Git for Windows installs itself, for everyone or for this user (the app's PATH may be from before
 * that). WSL's bash.exe, in System32 or from the Store in WindowsApps, starts a Linux instead.
 */
function hasInstalledGitBash(): boolean {
  const searchPath = (searchPathOf(process.env) ?? "")
    .split(path.delimiter)
    .filter((directory) => !/\\(?:system32|sysnative|windowsapps)\\?"?$/i.test(directory))
    .join(path.delimiter);
  if (findExecutable("bash.exe", searchPath)) return true;
  const git = findExecutable("git.exe", searchPath);
  const { ProgramW6432, ProgramFiles, "ProgramFiles(x86)": ProgramFilesX86, LOCALAPPDATA } = process.env;
  const folders = [
    // <Git>\cmd\git.exe, or <Git>\mingw64\bin\git.exe.
    git && path.resolve(git, "..", ".."),
    git && path.resolve(git, "..", "..", ".."),
    ...[ProgramW6432, ProgramFiles, ProgramFilesX86].map((folder) => folder && path.join(folder, "Git")),
    LOCALAPPDATA && path.join(LOCALAPPDATA, "Programs", "Git"),
  ];
  return folders.some((folder) => !!folder && fs.existsSync(path.join(folder, "bin", "bash.exe")));
}
