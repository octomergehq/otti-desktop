import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { app, shell, type BrowserWindow } from "electron";
import type { EditorSettings } from "../shared/bridge";
import type { StoredSettings } from "./settings";
import { showOpenDialog } from "./dialogs";

/**
 * This computer's copies of the account's projects, and what the web app may do with their folders: show one in the
 * file manager (`revealPath`) and open one in an editor (`openFolderInEditor`).
 *
 * A worker with a workspace keeps the account's workspace in its state folder, at `workspace/<installation>/`, with
 * each branch's checkout at `projects/<slug>/<branch>` in it (`workspaceIn`, this-computer.ts).
 *
 * The workspaces the app knows of are those of the workers that run on this computer: the app's own, and the
 * account's others that it found here, on the computer itself or in a WSL distribution that runs (this-computer.ts).
 * A folder opens in an editor only inside one of them; a page can't make the app open anything else, and never names
 * the program that opens it: the person chooses that in the app's own dialog (`chooseEditorApplication`).
 */

/** A workspace of a worker that runs on this computer, as this computer reaches it (`\\wsl.localhost\<name>\…` for a
 * worker in WSL), and the WSL distribution it is in. */
export interface LocalWorkspace {
  root: string;
  wsl: string | null;
}

const isDirectory = (target: string): boolean => {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
};

/** A path in a WSL distribution as Windows reaches it: `\\wsl.localhost\<name>\…` or `\\wsl$\<name>\…`. */
const WSL_PATH = /^\\\\(wsl\.localhost|wsl\$)\\([A-Za-z0-9][A-Za-z0-9._-]{0,99})(\\.*)?$/i;

/** The distribution and the Linux path of a path in WSL, or null for any other path. */
export function wslPathParts(target: string): { distribution: string; linuxPath: string } | null {
  const match = WSL_PATH.exec(target);
  if (!match) return null;
  const rest = (match[3] ?? "").replace(/\\+$/, "");
  return { distribution: match[2]!, linuxPath: rest ? rest.replace(/\\/g, "/") : "/" };
}

/** Whether paths of this computer compare without regard to case (Windows, and macOS's usual file systems). */
const caseInsensitive = process.platform === "win32" || process.platform === "darwin";

/** Whether `child` is `parent` or inside it (both already normalized or real). */
export function within(child: string, parent: string, separator: string): boolean {
  const key = (value: string) => (caseInsensitive ? value.toLowerCase() : value);
  const a = key(child),
    b = key(parent.endsWith(separator) ? parent.slice(0, -1) : parent);
  return a === b || a.startsWith(`${b}${separator}`);
}

/** A folder or file of one of `workspaces`: its path on this computer, whether anything is there yet (a branch's
 * checkout arrives a moment after the branch), and in WSL its distribution and Linux path. */
export interface WorkspaceEntry {
  path: string;
  exists: boolean;
  wsl: { distribution: string; linuxPath: string } | null;
}

/**
 * `target` when it is inside one of `workspaces` (the workspace itself included), else null. A local path is compared
 * at its real path, so a link can't lead outside (one not there yet, as written, after `.` and `..` are resolved); a
 * path in WSL, which Windows reaches through its WSL share, is compared as written, after `.` and `..` are resolved,
 * with the workspace of a worker found in that distribution.
 */
export function workspaceEntry(target: string, workspaces: LocalWorkspace[]): WorkspaceEntry | null {
  if (typeof target !== "string" || !target || target.length > 4096 || target.includes("\0")) return null;
  const inWsl = process.platform === "win32" ? wslPathParts(target) : null;
  if (inWsl) {
    const normalized = path.win32.normalize(target);
    const parts = wslPathParts(normalized);
    if (!parts || parts.distribution.toLowerCase() !== inWsl.distribution.toLowerCase()) return null;
    for (const workspace of workspaces) {
      if (!workspace.wsl || workspace.wsl.toLowerCase() !== parts.distribution.toLowerCase()) continue;
      if (within(normalized, path.win32.normalize(workspace.root), "\\")) return { path: normalized, exists: fs.existsSync(normalized), wsl: parts };
    }
    return null;
  }
  // Anything else must be a path of this computer itself: never a network or device path, which a lookup alone reaches.
  if (/^(\\\\|\/\/)/.test(target) || !path.isAbsolute(target)) return null;
  let real: string | null = null;
  try {
    real = fs.realpathSync(target);
  } catch {
    real = null;
  }
  const written = path.normalize(target);
  for (const workspace of workspaces) {
    if (workspace.wsl) continue;
    let root: string;
    try {
      root = fs.realpathSync(workspace.root);
    } catch {
      continue;
    }
    if (real !== null && within(real, root, path.sep)) return { path: real, exists: true, wsl: null };
    if (real === null && (within(written, root, path.sep) || within(written, path.normalize(workspace.root), path.sep))) return { path: written, exists: false, wsl: null };
  }
  return null;
}

/**
 * Shows `target` in the file manager, selected in its folder: a file or folder of this computer, or of a workspace in
 * WSL. Nothing is ever opened, so a page can't make the app run a file. Network and device paths are refused before
 * anything touches them (a lookup alone reaches the network), but for a WSL worker's workspace.
 */
export function revealPath(target: string, workspaces: LocalWorkspace[]): { ok: boolean; error: string | null } {
  const file = String(target);
  if (process.platform === "win32" && wslPathParts(file)) {
    const entry = workspaceEntry(file, workspaces);
    if (!entry) return { ok: false, error: "Only folders of a workspace in WSL that a worker here runs can be shown." };
    if (!entry.exists) return { ok: false, error: "This isn't on this computer yet." };
    shell.showItemInFolder(entry.path);
    return { ok: true, error: null };
  }
  if (/^(\\\\|\/\/)/.test(file) || /^[a-z][a-z0-9+.-]+:\/\//i.test(file)) return { ok: false, error: "Only files on this computer can be shown." };
  if (!path.isAbsolute(file)) return { ok: false, error: "Only absolute paths can be shown." };
  let real: string;
  try {
    real = fs.realpathSync(file);
  } catch {
    // A folder of a workspace that the worker hasn't delivered yet (a branch made a moment ago) says so.
    return { ok: false, error: workspaceEntry(file, workspaces) ? "This isn't on this computer yet." : "This isn't on this computer." };
  }
  if (/^(\\\\|\/\/)/.test(real)) return { ok: false, error: "Only files on this computer can be shown." };
  shell.showItemInFolder(real);
  return { ok: true, error: null };
}

/** The link that opens `folder` in Visual Studio Code: `vscode://file/<path>/`, or for a folder in WSL,
 * `vscode://vscode-remote/wsl+<distribution>/<path>/` (VS Code's WSL extension). Each part of the path is
 * percent-encoded (a branch's name may hold `#`, `%` or `?`). */
export function vscodeUrl(entry: WorkspaceEntry): string {
  const encode = (value: string) =>
    value
      .split("/")
      .map((part, index) => (index === 1 && /^[A-Za-z]:$/.test(part) ? part : encodeURIComponent(part)))
      .join("/");
  if (entry.wsl) return `vscode://vscode-remote/wsl+${encodeURIComponent(entry.wsl.distribution)}${encode(entry.wsl.linuxPath)}/`;
  const posix = entry.path.replace(/\\/g, "/");
  return `vscode://file${encode(posix.startsWith("/") ? posix : `/${posix}`)}/`;
}

let vscodeCheck: { at: number; installed: boolean } | null = null;

/** Whether something on this computer opens `vscode://` links: VS Code is installed. Asked at most every 15 seconds
 * (on Linux it runs xdg-mime), and again when `fresh`. */
export function vscodeInstalled(fresh = false): boolean {
  if (!fresh && vscodeCheck && performance.now() - vscodeCheck.at < 15_000) return vscodeCheck.installed;
  let installed = false;
  try {
    installed = app.getApplicationNameForProtocol("vscode://open").trim().length > 0;
  } catch {
    installed = false;
  }
  vscodeCheck = { at: performance.now(), installed };
  return installed;
}

/** Whether `file` is an application the app can open folders with: an .app on macOS, an .exe on Windows, a program
 * (an executable file) on Linux. */
export function applicationAvailable(file: string): boolean {
  if (!file || !path.isAbsolute(file)) return false;
  try {
    const stat = fs.statSync(file);
    if (process.platform === "darwin") return /\.app$/i.test(file) && stat.isDirectory();
    if (process.platform === "win32") return /\.exe$/i.test(file) && stat.isFile();
    fs.accessSync(file, fs.constants.X_OK);
    return stat.isFile();
  } catch {
    return false;
  }
}

/** What the menus call an application at first: its name on macOS (`PyCharm.app`: PyCharm); elsewhere the folder of
 * a program in `<product>/bin/` (`PyCharm 2025.3\bin\pycharm64.exe`: PyCharm 2025.3), but for a system's own `bin`
 * folders (`/usr/bin/code`: code), else the program's name. */
export function applicationName(file: string): string {
  const base = path.basename(file);
  if (process.platform === "darwin") return base.replace(/\.app$/i, "").slice(0, 60) || "Editor";
  const parent = path.dirname(file);
  if (path.basename(parent).toLowerCase() === "bin") {
    const product = path.basename(path.dirname(parent));
    if (product && !product.startsWith(".") && !["usr", "local", "opt", "snap", "bin"].includes(product.toLowerCase())) return product.slice(0, 60);
  }
  return base.replace(/\.(exe|sh|appimage)$/i, "").slice(0, 60) || "Editor";
}

/** Asks the person, in the app's own dialog, for the application that opens folders; null when they cancel. */
export async function chooseEditorApplication(window: BrowserWindow | null): Promise<{ name: string; path: string } | null> {
  const options: Electron.OpenDialogOptions = {
    title: "Choose the editor that opens branches",
    buttonLabel: "Choose",
    defaultPath: process.platform === "darwin" ? "/Applications" : process.platform === "win32" ? (process.env.ProgramFiles ?? "C:\\Program Files") : os.homedir(),
    properties: ["openFile", "dontAddToRecent"],
    filters: process.platform === "darwin" ? [{ name: "Applications", extensions: ["app"] }] : process.platform === "win32" ? [{ name: "Programs", extensions: ["exe"] }] : [],
  };
  const result = await showOpenDialog(window, options);
  const file = result.canceled ? null : result.filePaths[0];
  if (!file) return null;
  if (!applicationAvailable(file))
    throw new Error(
      process.platform === "darwin"
        ? "Choose an application (.app)."
        : process.platform === "win32"
          ? "Choose a program (.exe), such as PyCharm's bin\\pycharm64.exe."
          : "Choose a program that can run, such as PyCharm's bin/pycharm.sh.",
    );
  return { name: applicationName(file), path: file };
}

/** The environment of an editor the app starts: the person's own, without what makes an Electron app run as Node or
 * what an AppImage of this app sets up for itself. */
function editorEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const appDirectory = process.env.APPIMAGE ? process.env.APPDIR : undefined;
  for (const name of Object.keys(env)) if (name.startsWith("ELECTRON_") || ["APPDIR", "APPIMAGE", "ARGV0", "OWD"].includes(name)) delete env[name];
  if (appDirectory) {
    for (const name of ["LD_LIBRARY_PATH", "PATH", "XDG_DATA_DIRS"]) {
      const value = env[name];
      if (!value) continue;
      const kept = value.split(path.delimiter).filter((entry) => entry && !entry.startsWith(appDirectory));
      if (kept.length) env[name] = kept.join(path.delimiter);
      else delete env[name];
    }
  }
  return env;
}

/** Opens `folder` with the application at `file`: `open -a` on macOS, the program with the folder as its argument
 * elsewhere. Resolves once it started, or with why it couldn't. */
function openWithApplication(file: string, name: string, folder: string): Promise<{ ok: boolean; error: string | null }> {
  if (!applicationAvailable(file)) return Promise.resolve({ ok: false, error: `${name} isn't at ${file} any more: choose it again in Settings → This computer.` });
  return new Promise((resolve) => {
    const child =
      process.platform === "darwin"
        ? spawn("/usr/bin/open", ["-a", file, folder], { stdio: "ignore" })
        : spawn(file, [folder], { stdio: "ignore", detached: true, windowsHide: false, cwd: os.homedir(), env: editorEnvironment() });
    let settled = false;
    const done = (result: { ok: boolean; error: string | null }) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    child.once("error", (error) => done({ ok: false, error: `${name} didn't start: ${error.message}` }));
    if (process.platform === "darwin") {
      // `open` answers once Launch Services handed the folder over.
      const timer = setTimeout(() => done({ ok: true, error: null }), 15_000);
      child.once("exit", (code) => {
        clearTimeout(timer);
        done(code === 0 ? { ok: true, error: null } : { ok: false, error: `${name} couldn't open the folder (open exited with ${code}).` });
      });
      return;
    }
    child.once("spawn", () => {
      child.unref();
      done({ ok: true, error: null });
    });
  });
}

/** The editor settings as the bridge reports them. */
export function editorSettings(stored: StoredSettings["editor"]): EditorSettings {
  const application = stored.application ? { ...stored.application, available: applicationAvailable(stored.application.path) } : null;
  return { use: stored.use === "application" && application ? "application" : "vscode", vscode: vscodeInstalled(), application };
}

/**
 * Opens `target`, a folder of one of `workspaces`, in the editor the settings name: VS Code by its link, or the chosen
 * application. Anything outside those workspaces is refused, and so is a file: only folders open.
 */
export async function openFolderInEditor(target: string, workspaces: LocalWorkspace[], stored: StoredSettings["editor"]): Promise<{ ok: boolean; error: string | null }> {
  const entry = workspaceEntry(String(target), workspaces);
  if (!entry) return { ok: false, error: "Only folders of a workspace on this computer open in the editor." };
  if (!entry.exists) return { ok: false, error: "This folder isn't on this computer yet." };
  if (!isDirectory(entry.path)) return { ok: false, error: "Only folders open in the editor." };
  const editor = editorSettings(stored);
  if (editor.use === "application" && editor.application) return openWithApplication(editor.application.path, editor.application.name, entry.path);
  if (!vscodeInstalled(true)) return { ok: false, error: "Visual Studio Code isn't installed on this computer. Install it, or choose another editor in Settings → This computer." };
  try {
    await shell.openExternal(vscodeUrl(entry));
    return { ok: true, error: null };
  } catch (error) {
    return { ok: false, error: `VS Code didn't open: ${error instanceof Error ? error.message : String(error)}` };
  }
}
