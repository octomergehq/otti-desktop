/**
 * The app's own program in a WSL distribution, for a client that the person has there (wsl-home.ts). The app is a program of
 * Windows and reaches the distribution through wsl.exe alone. This one runs there, on the app's Node.js for Linux, does what
 * the app does itself on a Linux computer, and hears from the app on its input.
 *
 * - `node wsl-host.mjs run [--terminal-path] <program> [arguments…]` runs a client in a process group of its own, passes its
 *   output on, says when it ended (`WSL_CLIENT_ENDED`) and exits with its code. The line "stop" stops it as on a Linux
 *   computer: SIGINT to the group, as a terminal's Ctrl+C sends it, SIGTERM after 10 s and SIGKILL after 20 s. So does the
 *   end of the input: the app is gone, and nothing that it runs in Windows outlives it either. With `--terminal-path` the
 *   client gets the PATH of the person's terminal first; the worker reads that itself.
 * - `node wsl-host.mjs install` installs a client's packages, which the app has downloaded, checked and put there. What and
 *   where comes as JSON on the input (`WslInstall`).
 *
 * Both take the folders of the app's Bun and Node.js, which come first on the client's PATH, from OTTI_DESKTOP_PATH.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { clientEnvironment, installArchives, npmCliOf, type VerifiedPackage } from "./install-archives";
import { loadLoginShellPath } from "./login-shell";
import { WSL_CLIENT_ENDED } from "./wsl";

/** What `install` reads: the archives, all in `staging`, the folder that replaces `target` once everything is installed. */
export interface WslInstall {
  registry: string;
  archives: VerifiedPackage[];
  staging: string;
  target: string;
  ptyHelper?: string;
}

/** How long a client has after SIGINT until SIGTERM, and after that until SIGKILL. */
const STOP_GRACE_MS = 10_000;
const LAST_WORDS_MS = 1_000;

const environment = () => clientEnvironment((process.env.OTTI_DESKTOP_PATH ?? "").split(":"));

function run(program: string, args: string[]): void {
  const child = spawn(program, args, { env: environment(), stdio: ["ignore", "pipe", "pipe"], detached: true });
  // Without the app nobody reads the output any more. It is dropped then: a client that can't write ends at once, not in order.
  for (const [from, to] of [
    [child.stdout, process.stdout],
    [child.stderr, process.stderr],
  ] as const) {
    to.on("error", () => from.resume());
    from.pipe(to, { end: false });
  }
  const signal = (name: NodeJS.Signals) => {
    try {
      if (child.pid !== undefined) process.kill(-child.pid, name);
    } catch {
      // None of them is left.
    }
  };
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    signal("SIGINT");
    setTimeout(() => signal("SIGTERM"), STOP_GRACE_MS);
    setTimeout(() => signal("SIGKILL"), 2 * STOP_GRACE_MS);
  };
  child.once("error", (error) => {
    process.stderr.write(`Can't start ${program}: ${error.message}\n`);
    process.exit(1);
  });
  child.once("exit", (code) => {
    // Nothing of its group outlives it.
    signal("SIGKILL");
    // Its last words, for as long as a program outside the group doesn't hold the output open.
    const end = () => {
      process.stderr.write(`${WSL_CLIENT_ENDED}\n`);
      process.exit(code ?? 1);
    };
    child.once("close", end);
    setTimeout(end, LAST_WORDS_MS);
  });
  let said = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (text: string) => {
    said = (said + text).slice(-64);
    if (/^stop\b.*\n/m.test(said)) stop();
  });
  process.stdin.once("end", stop);
  process.stdin.once("error", stop);
  // The distribution shuts down, or somebody ends this program there.
  for (const name of ["SIGHUP", "SIGINT", "SIGTERM"] as const) process.on(name, stop);
}

async function install(): Promise<void> {
  const { registry, archives, staging, target, ptyHelper } = JSON.parse(fs.readFileSync(0, "utf8")) as WslInstall;
  const node = { node: process.execPath }, npmCli = npmCliOf(node);
  if (!npmCli) throw new Error(`npm wasn't found next to ${node.node}.`);
  await installArchives({
    node,
    npmCli,
    registry,
    archives,
    staging,
    target,
    env: { ...environment(), npm_config_update_notifier: "false", npm_config_fund: "false" },
    log: (text) => process.stdout.write(text.endsWith("\n") ? text : `${text}\n`),
    ...(ptyHelper ? { ptyHelper } : {}),
  });
}

const [command, ...rest] = process.argv.slice(2), terminalPath = rest[0] === "--terminal-path";
const [program, ...args] = terminalPath ? rest.slice(1) : rest;
// Windows starts it in the Windows folder that the app runs in. Every wsl.exe can do that, but not each knows `--cd`.
process.chdir(os.homedir());
if (command === "run" && program) {
  if (terminalPath) await loadLoginShellPath(process.env.SHELL || os.userInfo().shell || "/bin/bash");
  run(program, args);
} else if (command === "install")
  install().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
else {
  process.stderr.write("wsl-host: run [--terminal-path] <program> [arguments…], or install\n");
  process.exit(2);
}
