/**
 * `bun run dev`: builds a development build and runs it in Electron. Changes under src/shell
 * rebuild the shell page and reload it; changes to the main process or the preload rebuild them
 * and restart the app. (The UI is the server's web app, or the local UI chosen in Settings.)
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = path.join(import.meta.dir, "..");
const env = { ...process.env, OTTI_DESKTOP_BUILD: "development" };

function run(args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(root, "build.ts"), "--no-minify", ...args], { cwd: root, env, stdio: "inherit" });
    child.once("exit", (code) => resolve(code === 0));
  });
}

/** The Electron binary the `electron` package downloaded (its install script, which Bun may skip). */
async function electronBinary(): Promise<string> {
  const pathFile = path.join(root, "node_modules", "electron", "path.txt");
  if (!fs.existsSync(pathFile)) {
    console.log("Downloading Electron…");
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(root, "node_modules", "electron", "install.js")], { cwd: root, stdio: "inherit" });
      child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error("Electron's download failed"))));
    });
  }
  return path.join(root, "node_modules", "electron", "dist", fs.readFileSync(pathFile, "utf8").trim());
}

if (!(await run([]))) process.exit(1);
const electron = await electronBinary();
let app: ChildProcess | null = null;
let restarting = false;

/** On Linux, Chromium's sandbox needs either unprivileged user namespaces or a chrome-sandbox helper
 * owned by root with mode 4755; a development copy in node_modules has neither on some systems
 * (Ubuntu 24.04 restricts user namespaces), and Electron aborts. Then run without it. */
function sandboxArguments(): string[] {
  if (process.platform !== "linux") return [];
  try {
    const helper = fs.statSync(path.join(path.dirname(electron), "chrome-sandbox"));
    if (helper.uid === 0 && (helper.mode & 0o4755) === 0o4755) return [];
  } catch {
    return [];
  }
  const restricted = (() => {
    try {
      return fs.readFileSync("/proc/sys/kernel/apparmor_restrict_unprivileged_userns", "utf8").trim() === "1";
    } catch {
      return false;
    }
  })();
  if (!restricted) return [];
  console.warn("Chromium's sandbox can't start here (restricted user namespaces, chrome-sandbox not set up): running the development build with --no-sandbox.");
  return ["--no-sandbox"];
}

function start() {
  app = spawn(electron, [...sandboxArguments(), root, ...process.argv.slice(2)], { cwd: root, env, stdio: "inherit" });
  app.once("exit", (code) => {
    if (restarting) return;
    process.exit(code ?? 0);
  });
}

async function restart() {
  restarting = true;
  if (app && app.exitCode === null) {
    const exited = new Promise((resolve) => app!.once("exit", resolve));
    app.kill("SIGTERM");
    await exited;
  }
  restarting = false;
  start();
}

let timer: NodeJS.Timeout | null = null;
const changed = new Set<string>();
fs.watch(path.join(root, "src"), { recursive: true }, (_event, file) => {
  if (!file) return;
  changed.add(String(file).split(path.sep)[0] ?? "");
  if (timer) clearTimeout(timer);
  timer = setTimeout(async () => {
    const parts = new Set(changed);
    changed.clear();
    if (parts.has("main") || parts.has("preload") || parts.has("shared")) {
      if (await run([])) await restart();
    } else if (parts.has("shell")) await run(["--only", "shell"]);
  }, 250);
});

start();
