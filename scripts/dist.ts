/**
 * `bun run dist:<platform>`: builds the app, then packages it with electron-builder into release/.
 *
 * Windows packages built on macOS or Linux without Wine skip editing the executable's icon and
 * version information (which needs Wine); build on Windows for a finished executable. macOS
 * packages need a Mac (dmg).
 *
 * Official builds (OTTI_DESKTOP_BUILD=official) also lock Electron's fuses, name the stable update
 * channel (electron-builder then writes the update files: latest*.yml, and app-update.yml in the
 * app), and build Linux for x64 and arm64.
 *
 * Signing, when the environment provides it:
 * - macOS: CSC_NAME, a Developer ID Application identity in the keychain (CSC_KEYCHAIN names one
 *   other than the default), with the hardened runtime and assets/entitlements.mac.plist; notarized
 *   and stapled when APPLE_API_KEY (the .p8 file), APPLE_API_KEY_ID and APPLE_API_ISSUER are set too.
 * - Windows: Azure Artifact Signing, with OTTI_DESKTOP_AZURE_SIGNING_ENDPOINT (such as
 *   https://weu.codesigning.azure.net), OTTI_DESKTOP_AZURE_SIGNING_ACCOUNT,
 *   OTTI_DESKTOP_AZURE_CERTIFICATE_PROFILE and OTTI_DESKTOP_WINDOWS_PUBLISHER (the certificate's
 *   subject name, which updates are checked against), and AZURE_TENANT_ID, AZURE_CLIENT_ID and
 *   AZURE_CLIENT_SECRET for Microsoft Entra ID.
 * Without them packages are unsigned.
 *
 * OTTI_DESKTOP_UPDATE_TEST_FEED (fork and development builds, for testing updates): the update
 * files name that feed on this computer instead of the stable channel.
 *
 * Usage: bun scripts/dist.ts mac|win|linux [extra electron-builder arguments…]
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { STABLE_CHANNEL } from "../src/shared/releases";

const root = path.join(import.meta.dir, "..");
const [platform, ...extra] = process.argv.slice(2);
if (platform !== "mac" && platform !== "win" && platform !== "linux") {
  console.error("Usage: bun scripts/dist.ts mac|win|linux [electron-builder arguments…]");
  process.exit(2);
}

function run(command: string, args: string[]) {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit", env: process.env });
  if (result.error) console.error(`Can't run ${command}: ${result.error.message}`);
  else if (result.status !== 0) console.error(`${path.basename(command)} ${args.slice(0, 2).join(" ")} failed (${result.signal ?? `exit code ${result.status}`}).`);
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

const official = process.env.OTTI_DESKTOP_BUILD === "official";
const testFeed = official ? "" : (process.env.OTTI_DESKTOP_UPDATE_TEST_FEED?.trim() ?? "");

const hasWine = spawnSync(process.platform === "win32" ? "where" : "which", ["wine"], { stdio: "ignore" }).status === 0;
const crossWindows = platform === "win" && process.platform !== "win32" && !hasWine;
if (crossWindows) console.warn("No Wine here: building the Windows zip only (the installer needs Windows or Wine), and its executable keeps Electron's icon and version information. Build on Windows for the finished packages.");

run(process.execPath, [path.join(root, "build.ts")]);
// electron-builder runs on Node; without Node, Bun runs it.
const node = spawnSync("node", ["--version"], { stdio: "ignore", shell: process.platform === "win32" }).status === 0 ? "node" : process.execPath;
const builder = path.join(root, "node_modules", "electron-builder", "cli.js");
const targets = crossWindows && !extra.some((argument) => !argument.startsWith("-")) ? ["zip"] : [];
// Targets named on the command line (`bun run dist:linux AppImage`) follow the platform's flag.
const namedTargets = extra.filter((argument) => !argument.startsWith("-"));
const options = extra.filter((argument) => argument.startsWith("-"));

type Config = Record<string, any>;
const config: Config = Bun.YAML.parse(fs.readFileSync(path.join(root, "electron-builder.yml"), "utf8")) as Config;
const notes: string[] = [];

if (official) {
  /** Official releases also lock Electron's fuses: no NODE_OPTIONS or --inspect, the app only from its
   * archive, whose integrity is checked. The clients still run in the app's executable acting as Node,
   * so that fuse stays on. Other builds keep them open, so they can be driven by test tools. */
  config.electronFuses = {
    runAsNode: true,
    // Off: the windows hold no cookies by design (the app drops the server's Set-Cookie and sends none), so there is
    // nothing to encrypt, and on macOS cookie encryption reads the "Otti Desktop Safe Storage" item from the keychain
    // when a window's first request opens the cookie store. Where macOS asks about that item (a build signed
    // differently than the one that made it, a locked keychain, or none at all), its dialog holds every request of the
    // window until someone answers it: the server's web app never loaded.
    enableCookieEncryption: false,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: true,
    onlyLoadAppFromAsar: true,
    grantFileProtocolExtraPrivileges: false,
    // Flipping fuses changes Electron's binaries: a macOS app is signed ad hoc again, so an arm64 build that
    // isn't signed with an identity still starts (a signed build is signed over it).
    resetAdHocDarwinSignature: true,
  };
  // Official Linux packages cover arm64 too.
  for (const target of config.linux.target as Array<{ arch: string[] }>) target.arch = ["x64", "arm64"];
}

// The update files (latest*.yml beside the packages, app-update.yml in the app) name the feed. The
// app itself checks the feed built into it (src/main/build-info.ts), never the one a file names.
const feed = official ? STABLE_CHANNEL : testFeed || null;
if (feed) {
  config.publish = [{ provider: "generic", url: feed }];
  // The disk image isn't an update (Squirrel.Mac takes the zip): the update files leave it out, so it
  // can be notarized and stapled after packaging.
  config.dmg = { ...config.dmg, writeUpdateInfo: false };
  notes.push(`update feed ${feed}`);
}

if (platform === "mac" && process.env.CSC_NAME?.trim()) {
  const identity = process.env.CSC_NAME.trim().replace(/^Developer ID Application:\s*/, "");
  const notarize = ["APPLE_API_KEY", "APPLE_API_KEY_ID", "APPLE_API_ISSUER"].map((name) => !!process.env[name]?.trim());
  if (notarize.some(Boolean) && !notarize.every(Boolean)) fail("Notarizing needs all of APPLE_API_KEY, APPLE_API_KEY_ID and APPLE_API_ISSUER.");
  config.mac = {
    ...config.mac,
    identity,
    hardenedRuntime: true,
    entitlements: "assets/entitlements.mac.plist",
    entitlementsInherit: "assets/entitlements.mac.plist",
    notarize: notarize.every(Boolean),
  };
  notes.push(`macOS: signed as ${identity}${notarize.every(Boolean) ? ", notarized" : ", not notarized"}`);
}

if (platform === "win") {
  const azure = {
    endpoint: process.env.OTTI_DESKTOP_AZURE_SIGNING_ENDPOINT?.trim() ?? "",
    codeSigningAccountName: process.env.OTTI_DESKTOP_AZURE_SIGNING_ACCOUNT?.trim() ?? "",
    certificateProfileName: process.env.OTTI_DESKTOP_AZURE_CERTIFICATE_PROFILE?.trim() ?? "",
    publisherName: process.env.OTTI_DESKTOP_WINDOWS_PUBLISHER?.trim() ?? "",
  };
  const given = Object.values(azure).filter(Boolean).length;
  if (given > 0 && given < 4)
    fail("Azure Artifact Signing needs all of OTTI_DESKTOP_AZURE_SIGNING_ENDPOINT, OTTI_DESKTOP_AZURE_SIGNING_ACCOUNT, OTTI_DESKTOP_AZURE_CERTIFICATE_PROFILE and OTTI_DESKTOP_WINDOWS_PUBLISHER.");
  if (given === 4) {
    if (!/^https:\/\/[a-z0-9-]+\.codesigning\.azure\.net\/?$/.test(azure.endpoint)) fail("OTTI_DESKTOP_AZURE_SIGNING_ENDPOINT is a region's endpoint, such as https://weu.codesigning.azure.net");
    const credentials = ["AZURE_TENANT_ID", "AZURE_CLIENT_ID", "AZURE_CLIENT_SECRET"].filter((name) => !process.env[name]?.trim());
    if (credentials.length) fail(`Azure Artifact Signing signs in with ${credentials.join(", ")}, which aren't set.`);
    config.win = { ...config.win, azureSignOptions: azure };
    notes.push(`Windows: signed with Azure Artifact Signing (${azure.codeSigningAccountName}/${azure.certificateProfileName}) as ${azure.publisherName}`);
  }
}

fs.mkdirSync(path.join(root, "release"), { recursive: true });
const configFile = path.join("release", "electron-builder.effective.json");
fs.writeFileSync(path.join(root, configFile), `${JSON.stringify(config, null, 2)}\n`);
console.log(`Packaging ${official ? "an official" : "a"} ${platform} build${notes.length ? `: ${notes.join("; ")}` : ""}`);
run(node, [
  builder,
  `--${platform}`,
  ...targets,
  ...namedTargets,
  "--config",
  configFile,
  // electron-builder uploads nothing: releases are published by the release process.
  "--publish",
  "never",
  ...(crossWindows ? ["-c.win.signAndEditExecutable=false"] : []),
  ...options,
]);
