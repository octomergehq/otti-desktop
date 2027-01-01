import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * Installs the clients' packages with npm, and the environment that they and npm run in. Apart from what downloads the
 * packages (install.ts), and without Electron, since the app's program in a WSL distribution does the same there
 * (wsl-host.ts).
 */

/** A package that was downloaded and checked, and its archive. */
export type VerifiedPackage = { name: string; version: string; integrity: string; archive: string };

/** The environment a client runs in: the person's own, with `binDirectories` first on PATH (the Bun and Node.js the
 * app chose) and nothing that would make a client use another sign-in than the machine's saved one. */
export function clientEnvironment(binDirectories: Array<string | null | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(env)) if (name.startsWith("OTTI_") || name.startsWith("R5D_") || name === "ELECTRON_RUN_AS_NODE" || name.startsWith("npm_")) delete env[name];
  const pathName = Object.keys(env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
  env[pathName] = [...binDirectories, env[pathName]].filter(Boolean).join(path.delimiter);
  return env;
}

/** npm's own script next to `node`, as Node.js's releases and installers lay it out. */
export function npmCliOf(node: { node: string }): string | null {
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
  /** The Node.js that runs npm. */
  node: { node: string };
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
