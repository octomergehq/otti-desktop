import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { clientHeaders } from "./http";
import type { NodeRuntime } from "./runtime";

/** The most a client package may weigh. */
const MAX_TARBALL_BYTES = 128 * 1024 * 1024;
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const FIRST_PARTY = /^@(octomerge|ricsam)\/[a-z0-9][a-z0-9._-]*$/;

export type VerifiedPackage = { name: string; version: string; integrity: string; archive: string };

/** The registry's URL of a package's metadata, at one version. */
function metadataUrl(registry: string, name: string, version: string): string {
  return new URL(`${name.replace("/", "%2f")}/${encodeURIComponent(version)}`, registry.endsWith("/") ? registry : `${registry}/`).href;
}

async function fetchStrict(url: string, timeoutMs: number): Promise<Response> {
  // Never redirected: what is installed comes from the registry that answered, nowhere else.
  return fetch(url, { headers: { accept: "application/json", ...clientHeaders() }, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
}

/**
 * Downloads `packages` (exact versions of first-party packages) and the first-party packages they
 * depend on from `registry`, and verifies each: its metadata names it at that version, its tarball
 * comes from the registry's own origin, and the tarball's SHA-512 is the integrity the server gave
 * (`expected`) or, where it gave none, the one the registry's metadata states. Returns the archives.
 */
export async function downloadVerified(input: {
  registry: string;
  packages: Array<{ name: string; version: string }>;
  expected: Record<string, string>;
  /** The source revision the working packages (@ricsam/*) must name, when the server gives one. */
  revision: string | null;
  directory: string;
  log: (line: string) => void;
}): Promise<VerifiedPackage[]> {
  const registryOrigin = new URL(input.registry).origin;
  const queue = [...input.packages];
  const seen = new Map<string, VerifiedPackage>();
  while (queue.length) {
    const { name, version } = queue.shift()!;
    if (seen.has(name)) {
      if (seen.get(name)!.version !== version) throw new Error(`${name} is needed at two versions (${seen.get(name)!.version} and ${version}).`);
      continue;
    }
    if (!FIRST_PARTY.test(name) || !EXACT_VERSION.test(version)) throw new Error(`Refusing ${name}@${version}: only exact versions of the clients' own packages are installed.`);
    const response = await fetchStrict(metadataUrl(input.registry, name, version), 30_000);
    if (!response.ok) throw new Error(`${input.registry} has no ${name}@${version} (${response.status}).`);
    const manifest = (await response.json()) as { name?: unknown; version?: unknown; r5dSourceRevision?: unknown; dependencies?: Record<string, unknown>; dist?: { tarball?: unknown; integrity?: unknown } };
    if (manifest.name !== name || manifest.version !== version) throw new Error(`${input.registry} answered for ${String(manifest.name)}@${String(manifest.version)} instead of ${name}@${version}.`);
    if (input.revision && name.startsWith("@ricsam/") && manifest.r5dSourceRevision !== input.revision) throw new Error(`${name}@${version} wasn't built from the release's source.`);
    const stated = typeof manifest.dist?.integrity === "string" ? manifest.dist.integrity : "";
    const expected = input.expected[name] ?? stated;
    if (!/^sha512-[A-Za-z0-9+/]{86}==$/.test(expected)) throw new Error(`${name}@${version} has no SHA-512 integrity to check.`);
    if (input.expected[name] && stated && stated !== input.expected[name]) throw new Error(`${name}@${version}: the registry's integrity differs from the server's.`);
    const tarball = new URL(String(manifest.dist?.tarball ?? ""));
    if (tarball.origin !== registryOrigin || tarball.username || tarball.password) throw new Error(`${name}@${version} would download from ${tarball.origin}, not from ${registryOrigin}.`);
    const download = await fetchStrict(tarball.href, 120_000);
    if (!download.ok || !download.body) throw new Error(`Can't download ${name}@${version} (${download.status}).`);
    if (Number(download.headers.get("content-length")) > MAX_TARBALL_BYTES) throw new Error(`${name}@${version} is too large.`);
    const pieces: Uint8Array[] = [];
    let size = 0;
    const reader = download.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > MAX_TARBALL_BYTES) throw new Error(`${name}@${version} is too large.`);
        pieces.push(value);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    const bytes = Buffer.concat(pieces);
    if (`sha512-${createHash("sha512").update(bytes).digest("base64")}` !== expected) throw new Error(`${name}@${version} doesn't match its integrity; nothing was installed.`);
    const archive = path.join(input.directory, `${name.replace("/", "__")}-${version}.tgz`);
    fs.writeFileSync(archive, bytes, { mode: 0o600 });
    seen.set(name, { name, version, integrity: expected, archive });
    input.log(`Verified ${name}@${version} (${expected.slice(0, 20)}…)`);
    for (const [dependency, range] of Object.entries(manifest.dependencies ?? {}))
      if (FIRST_PARTY.test(dependency)) {
        if (typeof range !== "string" || !EXACT_VERSION.test(range)) throw new Error(`${name}@${version} depends on ${dependency}@${String(range)}, not an exact version.`);
        queue.push({ name: dependency, version: range });
      }
  }
  return [...seen.values()];
}

/** npm's own script next to `node`, as Node.js's releases and installers lay it out. */
export function npmCliOf(node: NodeRuntime): string | null {
  const directory = path.dirname(node.node);
  const real = (() => {
    try {
      return path.dirname(fs.realpathSync(node.node));
    } catch {
      return directory;
    }
  })();
  const candidates =
    process.platform === "win32"
      ? [path.join(directory, "node_modules", "npm", "bin", "npm-cli.js")]
      : [
          path.join(directory, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
          path.join(real, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
          "/usr/share/nodejs/npm/bin/npm-cli.js",
        ];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

/**
 * Installs verified archives with npm, which runs no package scripts (`--ignore-scripts`), into a
 * fresh folder that replaces `target` once everything installed. Third-party dependencies come
 * from the same registry, checked by npm against the registry's integrity.
 */
export async function installArchives(input: {
  node: NodeRuntime;
  npmCli: string;
  registry: string;
  archives: VerifiedPackage[];
  staging: string;
  target: string;
  env: NodeJS.ProcessEnv;
  log: (text: string) => void;
  /** The worker's PTY helper (relative to the folder): checked after the install, and node-pty rebuilt
   * when its prebuilt binary doesn't load here, as the worker's own updates do. */
  ptyHelper?: string;
}): Promise<void> {
  fs.writeFileSync(path.join(input.staging, "package.json"), `${JSON.stringify({ name: "otti-desktop-clients", private: true }, null, 2)}\n`);
  const args = [
    input.npmCli,
    "install",
    "--ignore-scripts",
    "--omit=dev",
    "--no-audit",
    "--no-fund",
    "--package-lock=false",
    "--no-update-notifier",
    "--registry",
    input.registry,
    ...input.archives.map((archive) => archive.archive),
  ];
  const run = (argv: string[], what: string) =>
    new Promise<string>((resolve, reject) => {
      const child = spawn(input.node.node, argv, { cwd: input.staging, env: input.env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      const output: string[] = [];
      const collect = (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        input.log(text);
        output.push(text);
      };
      child.stdout?.on("data", collect);
      child.stderr?.on("data", collect);
      const timer = setTimeout(() => child.kill(), 10 * 60_000);
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(output.join(""));
        else reject(new Error(`${what} failed (${code ?? "stopped"}): ${output.join("").trim().split("\n").slice(-3).join(" ")}`));
      });
    });
  await run(args, "npm install");
  if (input.ptyHelper) {
    const helper = path.join(input.staging, input.ptyHelper);
    const preflight = () => run([helper, "--preflight"], "The terminal check").then((out) => out.trim().endsWith("pty-preflight-ok"), () => false);
    if (fs.existsSync(helper) && !(await preflight())) {
      input.log("The worker's terminal helper didn't load its prebuilt binary here: rebuilding node-pty.");
      await run([input.npmCli, "rebuild", "node-pty", "--no-audit", "--no-fund"], "npm rebuild node-pty").catch(() => undefined);
      if (!(await preflight())) input.log("The worker's terminals may not work on this computer; the worker says why when it starts.");
    }
  }
  // Every first-party package is the verified one, and no other copy of it was installed elsewhere.
  for (const archive of input.archives) {
    const installed = JSON.parse(fs.readFileSync(path.join(input.staging, "node_modules", ...archive.name.split("/"), "package.json"), "utf8")) as { version?: string };
    if (installed.version !== archive.version) throw new Error(`${archive.name} installed at ${installed.version}, not ${archive.version}.`);
  }
  const nested = (directory: string, depth: number): string | null => {
    if (depth > 6) return null;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const child = path.join(directory, entry.name);
      if (entry.name === "node_modules" && depth > 0) {
        for (const scope of ["@octomerge", "@ricsam"]) if (fs.existsSync(path.join(child, scope))) return path.join(child, scope);
      }
      const found = nested(child, depth + 1);
      if (found) return found;
    }
    return null;
  };
  const duplicate = nested(path.join(input.staging, "node_modules"), 0);
  if (duplicate) throw new Error(`npm installed a second, unverified copy of a client package (${duplicate}).`);
  for (const archive of input.archives) fs.rmSync(archive.archive, { force: true });
  fs.rmSync(input.target, { recursive: true, force: true });
  fs.renameSync(input.staging, input.target);
}
