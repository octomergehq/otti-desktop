import { spawn } from "node:child_process";
import path from "node:path";

/** How long the shell's startup files may take. */
const ANSWER_MS = 5_000;

/**
 * Gives this process the PATH of the person's terminal, before its own: what their login shell makes of it, where nvm,
 * cargo, Homebrew and others add their folders. An app started from the Dock, Finder or a desktop launcher gets a minimal
 * one, and so does a program that Windows starts in WSL. A shell that doesn't answer leaves it as it is.
 */
export async function loadLoginShellPath(shell: string): Promise<void> {
  const marker = "__OTTI_DESKTOP_PATH__";
  await new Promise<void>((resolve) => {
    let output = "";
    const child = spawn(shell, ["-ilc", `printf '${marker}%s${marker}' "$PATH"`], { stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, DISABLE_AUTO_UPDATE: "true" } });
    const timer = setTimeout(() => child.kill(), ANSWER_MS);
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.once("error", () => {
      clearTimeout(timer);
      resolve();
    });
    child.once("exit", () => {
      clearTimeout(timer);
      const found = output.split(marker)[1];
      if (found) process.env.PATH = [...new Set([...found.split(path.delimiter), ...(process.env.PATH ?? "").split(path.delimiter)].filter(Boolean))].join(path.delimiter);
      resolve();
    });
  });
}
