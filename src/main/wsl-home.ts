import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { appPath } from "./build-info";
import { binIn, downloadVerified, installedVersionIn } from "./install";
import type { VerifiedPackage } from "./install-archives";
import { wslPathParts } from "./local-folders";
import { downloadBunArchive, downloadNodeArchive, PINNED_BUN_VERSION, PINNED_NODE_VERSION } from "./runtime";
import { decodeWsl, wslDistributionRoot, wslDistributions, wslEnvironment, wslExecutable, wslPath } from "./wsl";
import type { WslInstall } from "./wsl-host";
import { extractZip } from "./zip";

/**
 * A WSL distribution where the app runs clients, for a person who chose it over Windows itself. The app reaches it through
 * wsl.exe alone, which starts it where it doesn't run.
 *
 * All that the app keeps there is in `~/.local/share/otti-desktop`, as on a Linux computer: the state of its worker and its
 * remote, and in `programs` what it runs: its Bun and Node.js, the clients' packages, and its own program there
 * (wsl-host.ts), which runs a client and stops it when the app asks, or is gone. Windows downloads and checks all of
 * it, as for its own, and writes it through wsl.exe: the distribution needs no program for that but sh and tar.
 */
export class WslHome {
  private readonly node: string;
  private readonly bun: string;
  private readonly host: string;
  private readonly hostProgram: Buffer;

  private constructor(
    readonly distribution: string,
    /** The person's home folder there, such as `/home/kim`. */
    private readonly home: string,
    private readonly arch: "x64" | "arm64",
    /** Whether its Git is where the worker runs it. */
    readonly hasGit: boolean,
  ) {
    this.node = this.folder("programs", `node-${PINNED_NODE_VERSION}`, "bin", "node");
    this.bun = this.folder("programs", `bun-${PINNED_BUN_VERSION}`, "bun");
    this.hostProgram = fs.readFileSync(appPath("dist", "main", "wsl-host.mjs"));
    this.host = this.folder("programs", `wsl-host-${createHash("sha256").update(this.hostProgram).digest("hex").slice(0, 12)}.mjs`);
  }

  /** Starts the distribution where it doesn't run, and looks at what it is. Throws, in words for the person, where the
   * clients can't run in it. */
  static async open(distribution: string): Promise<WslHome> {
    const facts = await runIn(distribution, ["/bin/sh", "-c", 'printf "%s\\n" "$HOME" "$(uname -m)" "$(getconf GNU_LIBC_VERSION 2>/dev/null)" "$([ -x /usr/bin/git ] && echo git)"']).catch(async (error: unknown) => {
      if ((await wslDistributions()).includes(distribution)) throw error;
      throw new Error(`${distribution} isn't in WSL on this computer any more. Choose another place in Settings → This computer.`);
    });
    const [home = "", machine = "", libc = "", git = ""] = facts.split("\n");
    const arch = machine === "x86_64" ? "x64" : machine === "aarch64" ? "arm64" : null;
    if (!home.startsWith("/")) throw new Error(`${distribution} doesn't say where your home folder is.`);
    if (!arch || !libc.startsWith("glibc")) throw new Error(`The app's programs don't run in ${distribution}. They need a Linux such as Ubuntu or Debian.`);
    return new WslHome(distribution, home, arch, !!git);
  }

  /** The path of something in the person's home folder there. */
  inHome(...parts: string[]): string {
    return path.posix.join(this.home, ...parts);
  }

  /** The path of something of the app's there. */
  folder(...parts: string[]): string {
    return this.inHome(".local", "share", "otti-desktop", ...parts);
  }

  /** The path of `file` there as Windows reaches it. */
  windowsPath(file: string): string {
    const root = wslDistributionRoot(this.distribution), found = root && wslPath(root, file);
    if (!found) throw new Error(`Windows can't reach the files in ${this.distribution}.`);
    return found;
  }

  /** Gets the app's Bun, Node.js and its own program into the distribution, those that aren't there yet: for one client at a
   * time, since they all use the same. */
  ensurePrograms(progress: (message: string) => void): Promise<void> {
    const next = (preparing.get(this.distribution) ?? Promise.resolve()).then(() => this.getPrograms(progress));
    preparing.set(this.distribution, next.catch(() => undefined));
    return next;
  }

  private async getPrograms(progress: (message: string) => void): Promise<void> {
    const missing = new Set((await this.run(["/bin/sh", "-c", 'for file in "$@"; do [ -e "$file" ] || printf "%s\\n" "$file"; done', "sh", this.host, this.node, this.bun])).split("\n"));
    if (missing.has(this.host)) await this.put(this.host, this.hostProgram);
    if (missing.has(this.node)) {
      const { archive } = await downloadNodeArchive(`linux-${this.arch}.tar.gz`, progress);
      const unpack = 'set -e; rm -rf "$1.part"; mkdir -p "$1.part"; tar -xzf - -C "$1.part" --strip-components=1; rm -rf "$1"; mv "$1.part" "$1"';
      await this.run(["/bin/sh", "-c", unpack, "sh", path.posix.dirname(path.posix.dirname(this.node))], { input: archive });
    }
    if (missing.has(this.bun)) {
      const zip = await downloadBunArchive(`bun-linux-${this.arch === "x64" ? "x64-baseline" : "aarch64"}`, progress);
      const program = inTemporaryFolder((directory) => {
        const file = extractZip(zip, directory).find((item) => path.basename(item) === "bun");
        if (!file) throw new Error("Bun's archive holds no bun.");
        return fs.readFileSync(file);
      });
      await this.put(this.bun, program, "700");
    }
    // Those of the app's earlier versions go: nothing that it runs in WSL outlives it.
    const programs = [this.host, this.node, this.bun].map((file) => path.posix.relative(this.folder("programs"), file).split("/")[0]!);
    if ([this.host, this.node, this.bun].some((file) => missing.has(file)))
      await this.run(["/bin/sh", "-c", 'cd "$1"; shift; for item in node-* bun-* wsl-host-*; do case " $* " in *" $item "*) ;; *) rm -rf "$item" ;; esac; done', "sh", this.folder("programs"), ...programs]);
  }

  /** Installs a client's packages into the folder `target` there as `installVerifiedPackages` does on this computer: the app
   * downloads and checks them, and npm installs them there without running package scripts. */
  async install(input: Omit<Parameters<typeof downloadVerified>[0], "directory"> & { target: string; ptyHelper?: string }): Promise<void> {
    const { target, registry, ptyHelper, log } = input, staging = `${target}.staging-${process.pid}`;
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "otti-desktop-"));
    try {
      const archives: VerifiedPackage[] = [];
      for (const archive of await downloadVerified({ ...input, directory })) {
        const there = path.posix.join(staging, path.basename(archive.archive));
        await this.put(there, fs.readFileSync(archive.archive));
        archives.push({ ...archive, archive: there });
      }
      const what: WslInstall = { registry, archives, staging, target, ...(ptyHelper ? { ptyHelper } : {}) };
      await this.run([...this.withPath(), this.node, this.host, "install"], { input: JSON.stringify(what), timeoutMs: 20 * 60_000, onOutput: log });
    } catch (error) {
      await this.run(["rm", "-rf", staging]).catch(() => undefined);
      throw error;
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }

  /** The version of the package `name` installed in the folder `prefix` there, or null. */
  installedVersion(prefix: string, name: string): string | null {
    return installedVersionIn(this.windowsPath(prefix), name);
  }

  /** The bin file that the package `name` in the folder `prefix` there names for its command. */
  binOf(prefix: string, name: string): string {
    return wslPathParts(binIn(this.windowsPath(prefix), name))!.linuxPath;
  }

  /** Writes a file that only the person can read, such as a sign-in. One that arrived in part is no file yet: the app may end
   * in the middle, and then `cat` ends as after all of it. */
  async put(file: string, content: Buffer | string, mode = "600"): Promise<void> {
    const write = 'set -e; umask 077; mkdir -p "$(dirname "$1")"; cat > "$1.part"; [ "$(wc -c < "$1.part")" -eq "$3" ]; chmod "$2" "$1.part"; mv -f "$1.part" "$1"';
    await this.run(["/bin/sh", "-c", write, "sh", file, mode, String(Buffer.byteLength(content))], { input: content });
  }

  async remove(file: string): Promise<void> {
    await this.run(["rm", "-f", file]);
  }

  /** What Windows starts to run `bin` there, a client's program for Node.js. It runs until it ends, the app writes "stop" on its
   * input, or the app is gone. `terminalPath`: it gets the PATH of the person's terminal. */
  client(bin: string, args: string[], { terminalPath = false } = {}): [program: string, args: string[]] {
    return [wslExecutable(), inWsl(this.distribution, [...this.withPath(), this.node, this.host, "run", ...(terminalPath ? ["--terminal-path"] : []), this.node, bin, ...args])];
  }

  private withPath(): string[] {
    return ["/usr/bin/env", `OTTI_DESKTOP_PATH=${path.posix.dirname(this.bun)}:${path.posix.dirname(this.node)}`];
  }

  private run(command: string[], options?: RunOptions): Promise<string> {
    return runIn(this.distribution, command, options);
  }
}

/** An empty file in the app's own folder, in Windows and in each distribution: the app started Octomerge Connect with its
 * usual folder there (`noteUsualFolder` in supervisor.ts). */
export const USUAL_FOLDER_NOTE = "connect-in-usual-folder";

/** `$1`: the app's folder. In Octomerge Connect's usual folder the agents go if the app started it with that one, and stay
 * while somebody's runs with it: its lock names a process. One that ended by force left that behind, and its number may be
 * another program's. */
const LEAVE = [
  `if [ -e "$1/programs/${USUAL_FOLDER_NOTE}" ]; then pid=$(sed -n 's/.*"pid":\\([0-9]*\\).*/\\1/p' ~/.otti-connect/connect.lock 2>/dev/null)`,
  `grep -q otti-connect "/proc/\${pid:-none}/cmdline" 2>/dev/null || rm -rf ~/.otti-connect/agents`,
  `fi`,
  `rm -rf "$1/programs" "$1/sign-in" "$1"/connect/*/agents`,
].join("; ");

/** Deletes what the app runs in WSL, since it is uninstalled: its programs, its sign-ins and the coding agents that Octomerge
 * Connect installed for it. What its worker and its remote kept stays, as in Windows. `folders`: the app's folder in each
 * distribution that it used. */
export async function leaveWsl(folders: Record<string, string>): Promise<void> {
  const present = await wslDistributions();
  await Promise.allSettled(
    Object.entries(folders).map(([distribution, folder]) => (present.includes(distribution) ? runIn(distribution, ["/bin/sh", "-c", LEAVE, "sh", folder], { timeoutMs: 60_000 }) : undefined)),
  );
}

/** The last start that got the app's programs into a distribution, for the next one to wait for. */
const preparing = new Map<string, Promise<void>>();

function inTemporaryFolder<T>(work: (directory: string) => T): T {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "otti-desktop-"));
  try {
    return work(directory);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

const inWsl = (distribution: string, command: string[]): string[] => ["--distribution", distribution, "--exec", ...command];

interface RunOptions {
  input?: Buffer | string;
  timeoutMs?: number;
  onOutput?: (text: string) => void;
}

/** Runs a command in a distribution and answers what it wrote. Throws its last words when it fails, or wsl.exe's where the
 * distribution doesn't start. */
function runIn(distribution: string, command: string[], { input = "", timeoutMs = 5 * 60_000, onOutput }: RunOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(wslExecutable(), inWsl(distribution, command), { env: wslEnvironment(), cwd: os.homedir(), stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const output: Buffer[] = [], errors: Buffer[] = [];
    const collect = (into: Buffer[]) => (chunk: Buffer) => {
      into.push(chunk);
      onOutput?.(chunk.toString("utf8"));
    };
    child.stdout.on("data", collect(output));
    child.stderr.on("data", collect(errors));
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      const said = decodeWsl(Buffer.concat(output)).trim();
      if (code === 0) return resolve(said);
      const words = (decodeWsl(Buffer.concat(errors)).trim() || said).split(/\r?\n/).filter((line) => line.trim()).slice(-3).join(" ");
      reject(new Error(words || `${distribution} didn't answer in time.`));
    });
    // A command that ended before it read all of it says why itself.
    child.stdin.on("error", () => undefined);
    child.stdin.end(input);
  });
}
