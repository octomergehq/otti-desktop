/**
 * Builds the desktop app into dist/:
 * - dist/main/main.cjs and dist/main/client-host.cjs: the main process (Node, CommonJS), and dist/main/client-console.mjs,
 *   which runs the clients on Windows (Bun), and dist/main/wsl-host.mjs, which runs them in WSL (Node);
 * - dist/preload/preload.cjs: the preload script (sandboxed, CommonJS), and dist/preload/setup.cjs, the macOS VM setup
 *   window's own;
 * - dist/shell/: the shell page (src/shell), the app's own small page: the server picker, and why the server's web
 *   app can't be shown; and macos-vm.html, the macOS VM setup window's page. The UI itself is the connected server's
 *   web app.
 *
 * OTTI_DESKTOP_BUILD chooses the kind of build: "fork" (the default for any build from source),
 * "official" (set by the official release process) or "development" (`bun run dev`).
 *
 * OTTI_DESKTOP_UPDATE_TEST_FEED, for testing updates only: a fork or development build checks this
 * update feed on this computer (an http://localhost or http://127.0.0.1 folder) as an official build
 * checks the stable channel. Official builds refuse it.
 *
 * Usage: bun build.ts [--only main|preload|shell] [--no-minify]
 */
import fs from "node:fs";
import path from "node:path";

const root = import.meta.dir;
const dist = path.join(root, "dist");
const args = process.argv.slice(2);
const only = args.includes("--only") ? args[args.indexOf("--only") + 1] : null;
const minify = !args.includes("--no-minify");

const requested = process.env.OTTI_DESKTOP_BUILD;
const build = requested === "official" || requested === "development" ? requested : "fork";

const testFeed = process.env.OTTI_DESKTOP_UPDATE_TEST_FEED?.trim() ?? "";
if (testFeed) {
  if (build === "official") throw new Error("OTTI_DESKTOP_UPDATE_TEST_FEED is for testing fork and development builds; official builds check the stable channel only.");
  const url = URL.canParse(testFeed) ? new URL(testFeed) : null;
  if (!url || url.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || !url.pathname.endsWith("/"))
    throw new Error("OTTI_DESKTOP_UPDATE_TEST_FEED must be a folder on this computer, such as http://127.0.0.1:8080/stable/");
}

function check(result: Awaited<ReturnType<typeof Bun.build>>, what: string) {
  if (result.success) return;
  for (const message of result.logs) console.error(message);
  throw new Error(`The ${what} build failed.`);
}

async function buildMain() {
  const result = await Bun.build({
    entrypoints: [path.join(root, "src/main/main.ts"), path.join(root, "src/main/client-host.ts")],
    outdir: path.join(dist, "main"),
    target: "node",
    format: "cjs",
    external: ["electron"],
    naming: "[name].cjs",
    minify: false,
    sourcemap: "linked",
    define: {
      OTTI_DESKTOP_BUILD: JSON.stringify(build),
      OTTI_DESKTOP_UPDATE_TEST_FEED: JSON.stringify(testFeed),
      "process.env.NODE_ENV": JSON.stringify(build === "development" ? "development" : "production"),
    },
    tsconfig: path.join(root, "tsconfig.json"),
  });
  check(result, "main process");
  // On Windows the worker and the browser run in a console of their own, which this gives its Ctrl+C: Bun runs it (src/main/client-console.ts).
  const inConsole = await Bun.build({
    entrypoints: [path.join(root, "src/main/client-console.ts")],
    outdir: path.join(dist, "main"),
    target: "bun",
    format: "esm",
    naming: "[name].mjs",
    minify: false,
    tsconfig: path.join(root, "tsconfig.json"),
  });
  check(inConsole, "clients' console");
  // For the clients that a person has in WSL: the app writes it into the distribution, where its Node.js runs it (src/main/wsl-host.ts).
  const inWsl = await Bun.build({
    entrypoints: [path.join(root, "src/main/wsl-host.ts")],
    outdir: path.join(dist, "main"),
    target: "node",
    format: "esm",
    naming: "[name].mjs",
    minify: false,
    tsconfig: path.join(root, "tsconfig.json"),
  });
  check(inWsl, "program for WSL");
}

async function buildPreload() {
  const result = await Bun.build({
    entrypoints: [path.join(root, "src/preload/preload.ts"), path.join(root, "src/preload/setup.ts")],
    outdir: path.join(dist, "preload"),
    target: "browser",
    format: "cjs",
    external: ["electron"],
    naming: "[name].cjs",
    minify: false,
  });
  check(result, "preload");
}

/** The shell page and the setup window's page, with relative addresses, for otti-desktop://app/. */
async function buildShell() {
  const out = path.join(dist, "shell");
  fs.rmSync(out, { recursive: true, force: true });
  const result = await Bun.build({
    entrypoints: [path.join(root, "src/shell/index.html"), path.join(root, "src/shell/macos-vm.html")],
    outdir: out,
    target: "browser",
    minify,
    // index.html keeps its name; the files it loads carry their content hash.
    naming: { entry: "[name].[ext]", chunk: "[name]-[hash].[ext]", asset: "[name]-[hash].[ext]" },
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
  });
  check(result, "shell page");
}

const started = performance.now();
if (!only) fs.rmSync(path.join(dist, "main"), { recursive: true, force: true });
// What earlier versions built: the app's own UI, which the server's web app replaced.
if (!only) fs.rmSync(path.join(dist, "renderer"), { recursive: true, force: true });
if (!only || only === "main") await buildMain();
if (!only || only === "preload") await buildPreload();
if (!only || only === "shell") await buildShell();
console.log(`Built the desktop app (${build}${only ? `, ${only} only` : ""}${testFeed ? `, test update feed ${testFeed}` : ""}) in ${Math.round(performance.now() - started)} ms`);
