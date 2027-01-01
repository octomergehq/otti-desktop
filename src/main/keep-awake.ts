/**
 * Keeps this computer awake while agents work on it.
 *
 * The worker, the browser client and Octomerge Connect each run a `KeepAwake`: while the program has work, it holds the system's
 * own means against going to sleep by itself, and lets go once the work has ended. The screen may turn off as the
 * person set it, and what the person does (closing a laptop's lid, choosing Sleep) still puts the computer to sleep.
 *
 * - macOS: `caffeinate -i`, which ends with the program that started it.
 * - Windows: a power request, which the program makes its own way (`KeepAwakeOptions.windowsHold`). In WSL, Windows' own
 *   PowerShell makes it, for as long as the program keeps its input open.
 * - Linux with a desktop: the inhibitor of the desktop's session (GNOME's and what follows it, or the freedesktop.org
 *   power management service that KDE Plasma and Xfce have), which ends with the connection that asked for it.
 * - Anything else, such as a server or a container, doesn't sleep by itself and needs nothing.
 *
 * What a computer's programs share is in one folder, `~/.local/share/otti-computer` (Windows' own in WSL, where
 * Windows is the computer that sleeps): `settings.json` holds the one setting, on unless someone turned it off, and
 * `awake/` a note of each program that keeps the computer awake now. Every program reads both, so they never disagree
 * about the setting, and each can tell whether the computer is kept awake.
 *
 * This file is the same in @ricsam/r5d-api, Octomerge Connect and the desktop app, which are built apart from each other. It
 * imports nothing but Node.js's own modules. Change the copies together.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

/** Whether a computer is kept awake while agents work on it. */
export type KeepAwakeState = {
  /** The computer's setting. */
  on: boolean;
  /** Since when one of the programs keeps it awake (ISO 8601); null while none does. */
  awakeSince: string | null;
};
/** What a program reports to its server about its computer. */
export type KeepAwakeReport = KeepAwakeState & {
  /** When the server was asked for the change of the setting that the computer's programs took last, as the server
   * named it; null when they took none. */
  askedAt: string | null;
};

/** The key of a program's `KeepAwakeReport` in its poll metadata: null on a computer that needs nothing. */
export const KEEP_AWAKE_METADATA_KEY = "keepAwake";
/** The field of a poll's answer that turns the setting on or off, `{ on, at }`: the change the server was asked for at
 * `at`, named until a report says that it was taken, or for KEEP_AWAKE_ASKED_MS. */
export const KEEP_AWAKE_POLL_FIELD = "keepAwake";
export const KEEP_AWAKE_ASKED_MS = 2 * 60_000;
/** The field of a poll's answer that says whether a chat is in the middle of a step that uses the program. */
export const AGENTS_AT_WORK_POLL_FIELD = "agentsAtWork";
/** What a poll's answer said of the chats counts this long: a program that lost its server knows nothing of them. */
const AGENTS_AT_WORK_MS = 60_000;

/** How often a program looks at its work, the setting and the notes. */
const CHECK_MS = 3_000;
/** The computer is let go this long after the last work: a gap between two steps must not put it to sleep. A computer
 * that nobody used for longer than its sleep time goes to sleep as soon as the last hold ends, Windows within seconds. */
const LET_GO_AFTER_MS = 30_000;
/** Windows ends a power request when the person puts the computer to sleep, so it is asked for again. */
const RENEW_MS = 60_000;
/** After a hold that failed, the next is tried this much later. */
const RETRY_MS = 60_000;
/** A Linux computer without a desktop session, and a Windows that didn't answer in WSL, are asked again: first after
 * this long, then less and less often. */
const ASK_AGAIN_MS = 60_000;
const ASK_AGAIN_MAX_MS = 60 * 60_000;
/** A note is touched this often, and one untouched for NOTE_STALE_MS is of a program that ended without removing it. */
const NOTE_TOUCH_MS = 30_000;
const NOTE_STALE_MS = 90_000;
const NOTE_FORGET_MS = 24 * 60 * 60_000;
/** The restart into an update takes seconds, in which macOS and Windows go to sleep when nobody used the computer for
 * longer than its sleep time: it is kept awake this much longer. */
const RESTART_SECONDS = 60;
const REPLY_TIMEOUT_MS = 5_000;
const POWERSHELL_TIMEOUT_MS = 30_000;

/** What the system tells a person who asks it what keeps the computer awake. */
const REASON = "Agents are working on this computer";

// ---------------------------------------------------------------------------
// The computer's folder: the setting and the notes
// ---------------------------------------------------------------------------

const FOLDER = [".local", "share", "otti-computer"] as const;
const SETTINGS = "settings.json";
const NOTES = "awake";

/** What the programs of this version keep in `settings.json`; another field in it stays as it is. */
type Settings = {
  keepAwake?: unknown;
  /** `KeepAwakeReport.askedAt`. */
  keepAwakeAskedAt?: unknown;
};

/** This computer's folder; in WSL, the one of Windows' own programs, when Windows can be asked. */
export async function computerFolder(): Promise<string> {
  const windows = await wslComputer();
  return path.join(windows?.home ?? os.homedir(), ...FOLDER);
}

function readSettings(folder: string): Settings {
  try {
    const value: unknown = JSON.parse(readFileSync(path.join(folder, SETTINGS), "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    // None was saved, or it can't be read: the default.
    return {};
  }
}

/** The computer's setting: on unless someone turned it off. */
export function readKeepAwake(folder: string): boolean {
  return readSettings(folder).keepAwake !== false;
}

/**
 * Whether the computer took the change its server was asked for at `at`, or a later one, when the last change it took
 * was asked for at `askedAt`. Its programs take each change once and in the order they were asked for, whichever of them
 * hears of it: a change named to one of them after another took a later one must not undo that.
 */
export function keepAwakeTaken(askedAt: string | null, at: string): boolean {
  const later = Date.parse(askedAt ?? "") - Date.parse(at);
  // Later by more than a server names a change: a clock was wrong, which must not keep the changes since from the computer.
  return later >= 0 && later < KEEP_AWAKE_ASKED_MS;
}

/** Turns the computer's setting on or off, for every program on it. `askedAt`: when its server was asked for that. */
export function saveKeepAwake(folder: string, on: boolean, askedAt?: string): void {
  const settings = readSettings(folder);
  if ((settings.keepAwake !== false) === on && askedAt === undefined) return;
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = path.join(folder, SETTINGS), next = `${file}.${process.pid}.tmp`;
  writeFileSync(next, `${JSON.stringify({ ...settings, keepAwake: on, ...(askedAt === undefined ? {} : { keepAwakeAskedAt: askedAt }) } satisfies Settings, null, 2)}\n`, { mode: 0o600 });
  for (let attempt = 1; ; attempt++) {
    try {
      renameSync(next, file);
      return;
    } catch (error) {
      // On Windows a program that reads the file at this moment holds it.
      if (attempt >= 20 || !["EPERM", "EBUSY", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        rmSync(next, { force: true });
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
}

/** What a program notes while it keeps the computer awake. `where` tells whose process IDs `pid` is one of: a computer
 * with WSL has several systems' programs. */
type Note = { program: string; pid: number; where: string; since: string };

/** The system this process's ID is from: its platform and, on Linux, its PID namespace, which each WSL has of its own. */
function pidsAre(): string {
  if (process.platform !== "linux") return process.platform;
  try {
    return `linux ${readlinkSync("/proc/self/ns/pid")}`;
  } catch {
    return "linux";
  }
}

/** Whether a note's program runs; null where this one can't tell, as of a program in another system. */
function programRuns(note: Note): boolean | null {
  if (note.where !== pidsAre() || !Number.isSafeInteger(note.pid) || note.pid <= 0) return null;
  try {
    process.kill(note.pid, 0);
    return true;
  } catch (error) {
    // EPERM: it runs, as another user.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Each note as this program saw it last, and since when it stands still, by this program's own time: its own time says
 * nothing once the computer's clock was set, nor does that of a program in WSL, whose clock isn't Windows'. */
const notesSeen = new Map<string, { time: number; since: number }>();

/** How long a note stands still: one that is new to this program as long as it says itself. */
function stoodStill(file: string, time: number, now: number): number {
  const own = performance.now(), before = notesSeen.get(file);
  const seen = before?.time === time ? before : { time, since: before ? own : own - Math.max(0, now - time) };
  notesSeen.set(file, seen);
  return own - seen.since;
}

/** Since when the computer is kept awake, by the oldest note of a program that does; null while none does. */
export function readAwakeSince(folder: string, now = Date.now()): string | null {
  const notes = path.join(folder, NOTES);
  let names: string[];
  try {
    names = readdirSync(notes);
  } catch {
    return null;
  }
  let oldest: string | null = null;
  for (const name of names) {
    const file = path.join(notes, name);
    try {
      const time = statSync(file).mtimeMs, still = stoodStill(file, time, now);
      const note = JSON.parse(readFileSync(file, "utf8")) as Note, runs = programRuns(note);
      // A program of an earlier version leaves a note from ahead of now as it is until the clock, set back, has caught up.
      const fresh = still <= NOTE_STALE_MS || (runs === true && time - now > NOTE_STALE_MS);
      if (still > NOTE_FORGET_MS || runs === false) rmSync(file, { force: true });
      else if (fresh && Number.isFinite(Date.parse(note.since)) && (!oldest || Date.parse(note.since) < Date.parse(oldest))) oldest = note.since;
    } catch {
      // Its program removed it just now, or is writing it.
      notesSeen.delete(file);
    }
  }
  return oldest;
}

/** The computer's setting and, while it is on, since when it is kept awake now. */
export function keepAwakeReport(folder: string): KeepAwakeReport {
  const settings = readSettings(folder), on = settings.keepAwake !== false;
  // Turned off, every program lets go within seconds.
  return { on, awakeSince: on ? readAwakeSince(folder) : null, askedAt: typeof settings.keepAwakeAskedAt === "string" ? settings.keepAwakeAskedAt : null };
}

// ---------------------------------------------------------------------------
// The system's means
// ---------------------------------------------------------------------------

/** A hold on the system: the computer doesn't go to sleep by itself until it is released or this process ends. */
export type SystemHold = {
  /** False once the system or the helper that held it let go. */
  held(): boolean;
  /** Asks for it again, where the system may have ended it. */
  renew?(): void;
  /** `seconds`: the computer stays awake for that long all the same, also once this process has ended. */
  release(seconds?: number): void;
};
type TakeHold = () => Promise<SystemHold>;

/** This computer's folder, and how it is held awake: null for one that needs nothing, or can't be held. */
type Computer = { folder: string; take: TakeHold | null };

async function thisComputer(program: string, windowsHold: KeepAwakeOptions["windowsHold"]): Promise<Computer> {
  const windows = await wslComputer();
  if (windows) return { folder: path.join(windows.home, ...FOLDER), take: () => powerShellHold(windows.powerShell) };
  const folder = path.join(os.homedir(), ...FOLDER);
  if (process.platform === "darwin") return { folder, take: existsSync(CAFFEINATE) ? async () => caffeinateHold() : null };
  if (process.platform === "win32") return { folder, take: windowsHold ? async () => windowsHold(REASON) : null };
  if (process.platform === "linux") return { folder, take: await desktopHold(program) };
  return { folder, take: null };
}

/** Whether this computer goes to sleep by itself and a program can keep it awake, as far as can be told. */
export async function canBeKeptAwake(): Promise<boolean> {
  return process.platform === "win32" || (await thisComputer("otti", undefined)).take !== null;
}

/** A program that runs while the hold lasts. */
function helperHold(child: ChildProcess): Pick<SystemHold, "held"> {
  let running = true;
  const ended = () => {
    running = false;
  };
  child.once("error", ended);
  child.once("exit", ended);
  return { held: () => running };
}

const CAFFEINATE = "/usr/bin/caffeinate";

/** `-i`: the system doesn't sleep while it is idle. `-w`: until this process ends, however it ends. */
function caffeinateHold(): SystemHold {
  const child = spawn(CAFFEINATE, ["-i", "-w", String(process.pid)], { stdio: "ignore" });
  child.unref();
  return {
    ...helperHold(child),
    release: (seconds) => {
      if (seconds) {
        const apart = spawn(CAFFEINATE, ["-i", "-t", String(seconds)], { stdio: "ignore", detached: true });
        apart.on("error", () => {
          // The next process holds the computer a few seconds later.
        });
        apart.unref();
      }
      child.kill();
    },
  };
}

// --- WSL: the computer is the Windows one around this Linux ----------------

type WslComputer = { powerShell: string; home: string };
let wsl: Promise<WslComputer | null> | undefined;

/** Windows as this Linux reaches it inside WSL; null elsewhere, and where Windows' programs can't be run from here. */
async function wslComputer(): Promise<WslComputer | null> {
  wsl ??= findWslComputer().catch(() => null);
  const found = await wsl;
  // Windows may answer the next time it is asked.
  if (!found) wsl = undefined;
  return found;
}

const readText = (file: string): string => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

async function findWslComputer(): Promise<WslComputer | null> {
  if (process.platform !== "linux" || !/microsoft/i.test(readText("/proc/sys/kernel/osrelease"))) return null;
  // Windows' drives are under /mnt, unless /etc/wsl.conf names another folder.
  const drives = /^\s*root\s*=\s*"?([^"\n]*?)"?\s*$/m.exec(readText("/etc/wsl.conf"))?.[1] || "/mnt";
  const powerShell = path.join(drives, "c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe");
  if (!existsSync(powerShell)) return null;
  // Its first answer also says whether PowerShell may make a power request here: a computer's administrator can
  // forbid what the script needs.
  const { child, line } = await startPowerShell(powerShell);
  child.stdin!.end();
  const home = /^([A-Za-z]):\\(.+)$/.exec(line);
  if (!home) return null;
  const folder = path.join(drives, home[1]!.toLowerCase(), home[2]!.replaceAll("\\", "/"));
  return existsSync(folder) ? { powerShell, home: folder } : null;
}

/**
 * Makes a power request, says in which folder the person's files are, and keeps the request until its input ends,
 * which it does when this process does. An empty line makes the request anew; a number keeps it for that many seconds
 * more and ends the script.
 */
const POWER_REQUEST_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false",
  `Add-Type -Namespace Otti -Name Power -MemberDefinition '${[
    "[StructLayout(LayoutKind.Sequential)] public struct Reason { public uint Version; public uint Flags; [MarshalAs(UnmanagedType.LPWStr)] public string Text; public IntPtr Unused1; public IntPtr Unused2; }",
    '[DllImport("kernel32.dll")] public static extern IntPtr PowerCreateRequest(ref Reason reason);',
    '[DllImport("kernel32.dll")] public static extern bool PowerSetRequest(IntPtr request, int type);',
    '[DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);',
  ].join(" ")}'`,
  "$reason = New-Object Otti.Power+Reason",
  "$reason.Flags = 1",
  `$reason.Text = '${REASON}'`,
  // 1: PowerRequestSystemRequired.
  "function Request { $request = [Otti.Power]::PowerCreateRequest([ref]$reason); if (-not [Otti.Power]::PowerSetRequest($request, 1)) { throw 'refused' }; $request }",
  "$current = Request",
  "[Console]::Out.WriteLine([Environment]::GetFolderPath('UserProfile'))",
  "while ($null -ne ($line = [Console]::In.ReadLine())) { if ($line) { Start-Sleep ([int]$line); break }; $next = Request; [void][Otti.Power]::CloseHandle($current); $current = $next }",
].join("; ");

/** Windows' PowerShell with the request made, and the line it said then. */
async function startPowerShell(powerShell: string): Promise<{ child: ChildProcess; line: string }> {
  // Started in one of Windows' folders: Windows' programs don't take a Linux one as theirs.
  const child = spawn(powerShell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", POWER_REQUEST_SCRIPT], { cwd: path.dirname(powerShell), stdio: ["pipe", "pipe", "ignore"] });
  // Its input closes with this process, which is what ends it.
  child.stdin!.on("error", () => {
    // It ended: `held` says so.
  });
  try {
    const line = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Windows' PowerShell didn't answer")), POWERSHELL_TIMEOUT_MS);
      timer.unref();
      let text = "";
      child.stdout!.on("data", (chunk: Buffer) => {
        text += chunk.toString("utf8");
        if (!text.includes("\n")) return;
        clearTimeout(timer);
        resolve(text.slice(0, text.indexOf("\n")).trim());
      });
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`Windows' PowerShell couldn't ask Windows to stay awake (exit code ${code})`)));
    });
    return { child, line };
  } catch (error) {
    child.kill();
    throw error;
  }
}

async function powerShellHold(powerShell: string): Promise<SystemHold> {
  const { child } = await startPowerShell(powerShell);
  // It must not keep this process running.
  child.unref();
  for (const stream of [child.stdin, child.stdout]) (stream as unknown as { unref?(): void } | null)?.unref?.();
  return {
    ...helperHold(child),
    renew: () => void child.stdin!.write("\n"),
    release: (seconds) => {
      child.stdin!.end(seconds ? `${seconds}\n` : "");
    },
  };
}

// --- Linux with a desktop: the session's inhibitor, over D-Bus -------------

/** The desktops' services that keep a session's computer awake, and how each is asked. */
const INHIBITORS = [
  {
    // GNOME, and the desktops built on its session: Cinnamon, MATE, Budgie, Unity.
    service: "org.gnome.SessionManager",
    path: "/org/gnome/SessionManager",
    interface: "org.gnome.SessionManager",
    // The program, no window, why, and what: 4 is suspending the computer.
    call: (program: string) => ["susu", program, 0, REASON, 4] as const,
  },
  {
    // KDE Plasma, Xfce and others.
    service: "org.freedesktop.PowerManagement",
    path: "/org/freedesktop/PowerManagement/Inhibit",
    interface: "org.freedesktop.PowerManagement.Inhibit",
    call: (program: string) => ["ss", program, REASON] as const,
  },
];

async function desktopHold(program: string): Promise<TakeHold | null> {
  const bus = await SessionBus.open().catch(() => null);
  if (!bus) return null;
  try {
    for (const inhibitor of INHIBITORS) {
      const answer = await bus.call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "NameHasOwner", "s", inhibitor.service);
      if (answer.length < 4 || answer.readUInt32LE(0) === 0) continue;
      return async () => {
        // The inhibitor ends with the connection that asked for it, so with this process too.
        const held = await SessionBus.open();
        try {
          const [signature, ...values] = inhibitor.call(program);
          await held.call(inhibitor.service, inhibitor.path, inhibitor.interface, "Inhibit", signature, ...values);
        } catch (error) {
          held.close();
          throw error;
        }
        return { held: () => held.connected, release: () => held.close() };
      };
    }
    return null;
  } catch {
    return null;
  } finally {
    bus.close();
  }
}

/** The socket of the desktop session's message bus: a path, or Linux's abstract name; null without a session. */
function sessionBusSocket(): string | null {
  for (const address of (process.env.DBUS_SESSION_BUS_ADDRESS ?? "").split(";")) {
    if (!address.startsWith("unix:")) continue;
    const keys = new Map(address.slice("unix:".length).split(",").map((pair) => [pair.slice(0, pair.indexOf("=")), decodeURIComponent(pair.slice(pair.indexOf("=") + 1))]));
    const socket = keys.get("path") ?? (keys.has("abstract") ? `\0${keys.get("abstract")}` : undefined);
    if (socket) return socket;
  }
  const usual = `/run/user/${process.getuid?.()}/bus`;
  return existsSync(usual) ? usual : null;
}

/** A connection to the session's message bus that calls methods and takes their answers: as much of D-Bus as the
 * inhibitors need. Numbers are unsigned 32-bit. */
class SessionBus {
  connected = true;
  private serial = 0;
  private received = Buffer.alloc(0);
  private ready = false;
  private readonly answers = new Map<number, { resolve(body: Buffer): void; reject(error: Error): void }>();
  private onReady!: { resolve(): void; reject(error: Error): void };

  private constructor(private readonly socket: net.Socket) {
    socket.on("data", (chunk: Buffer) => {
      this.received = Buffer.concat([this.received, chunk]);
      try {
        this.read();
      } catch (error) {
        this.end(error as Error);
      }
    });
    socket.on("error", (error) => this.end(error));
    socket.on("close", () => this.end(new Error("the desktop session's message bus closed the connection")));
  }

  static async open(): Promise<SessionBus> {
    const address = sessionBusSocket();
    if (!address) throw new Error("no desktop session");
    const bus = new SessionBus(net.connect({ path: address }));
    const ready = new Promise<void>((resolve, reject) => {
      bus.onReady = { resolve, reject };
    });
    try {
      // The bus knows the user by the socket; the name in the message is the user ID in hexadecimal digits.
      bus.socket.write(`\0AUTH EXTERNAL ${Buffer.from(String(process.getuid?.() ?? 0)).toString("hex")}\r\n`);
      await inTime(ready);
      await bus.call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "Hello", "");
      bus.socket.unref();
      return bus;
    } catch (error) {
      bus.close();
      throw error;
    }
  }

  close(): void {
    this.end(new Error("closed"));
    this.socket.destroy();
  }

  private end(error: Error): void {
    this.connected = false;
    this.onReady.reject(error);
    for (const answer of this.answers.values()) answer.reject(error);
    this.answers.clear();
  }

  /** Calls a method and answers the body of what it returned. */
  call(service: string, objectPath: string, interfaceName: string, method: string, signature: string, ...values: Array<string | number>): Promise<Buffer> {
    if (!this.connected) return Promise.reject(new Error("the desktop session's message bus is gone"));
    const serial = ++this.serial;
    const body = new Marshalled();
    values.forEach((value) => (typeof value === "number" ? body.number(value) : body.text(value)));
    // Its header's fields: the object, the interface, the method, the service and the types of the arguments.
    const fields = new Marshalled();
    fields.field(1, "o", objectPath);
    fields.field(2, "s", interfaceName);
    fields.field(3, "s", method);
    fields.field(6, "s", service);
    if (signature) fields.field(8, "g", signature);
    const message = new Marshalled();
    // Little-endian, a method call, no flags, version 1.
    message.bytes(Buffer.from([0x6c, 1, 0, 1]));
    message.number(body.length);
    message.number(serial);
    message.number(fields.length);
    message.bytes(fields.buffer());
    message.align(8);
    message.bytes(body.buffer());
    const answer = new Promise<Buffer>((resolve, reject) => this.answers.set(serial, { resolve, reject }));
    this.socket.write(message.buffer());
    return inTime(answer).finally(() => this.answers.delete(serial));
  }

  private read(): void {
    if (!this.ready) {
      const end = this.received.indexOf("\r\n");
      if (end < 0) return;
      const line = this.received.subarray(0, end).toString("latin1");
      this.received = this.received.subarray(end + 2);
      if (!line.startsWith("OK ")) throw new Error("the desktop session's message bus refused this program");
      this.ready = true;
      this.socket.write("BEGIN\r\n");
      this.onReady.resolve();
    }
    while (this.received.length >= 16) {
      if (this.received[0] !== 0x6c) throw new Error("the desktop session's message bus sent what can't be read");
      const fieldsEnd = 16 + this.received.readUInt32LE(12), bodyStart = (fieldsEnd + 7) & ~7, end = bodyStart + this.received.readUInt32LE(4);
      if (this.received.length < end) return;
      const message = this.received.subarray(0, end), type = message[1];
      this.received = this.received.subarray(end);
      // 2 answers a call, 3 is its error; anything else is a signal, which nothing here waits for.
      if (type !== 2 && type !== 3) continue;
      const fields = readFields(message, 16, fieldsEnd);
      const answer = this.answers.get(Number(fields.get(5)));
      if (type === 2) answer?.resolve(Buffer.from(message.subarray(bodyStart)));
      else answer?.reject(new Error(String(fields.get(4) ?? "the desktop session refused it")));
    }
  }
}

function inTime<T>(answer: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    answer,
    new Promise<T>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("the desktop session didn't answer")), REPLY_TIMEOUT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** A D-Bus message's header fields, by their number. */
function readFields(message: Buffer, start: number, end: number): Map<number, string | number> {
  const fields = new Map<number, string | number>();
  let at = start;
  while (at < end) {
    at = (at + 7) & ~7;
    const code = message[at]!, type = String.fromCharCode(message[at + 2]!);
    // The field's number, then its type as a signature: its length, the letter and a zero.
    at += 4;
    if (type === "g") {
      const length = message[at]!;
      fields.set(code, message.toString("utf8", at + 1, at + 1 + length));
      at += length + 2;
      continue;
    }
    at = (at + 3) & ~3;
    const value = message.readUInt32LE(at);
    at += 4;
    if (type === "u") fields.set(code, value);
    else {
      fields.set(code, message.toString("utf8", at, at + value));
      at += value + 1;
    }
  }
  return fields;
}

/** D-Bus' own way of writing values: numbers at multiples of 4 bytes, text with its length and a zero after it. */
class Marshalled {
  private readonly parts: Buffer[] = [];
  length = 0;

  bytes(bytes: Buffer): void {
    this.parts.push(bytes);
    this.length += bytes.length;
  }

  align(to: number): void {
    const missing = (to - (this.length % to)) % to;
    if (missing) this.bytes(Buffer.alloc(missing));
  }

  number(value: number): void {
    this.align(4);
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32LE(value);
    this.bytes(bytes);
  }

  text(value: string): void {
    const bytes = Buffer.from(value, "utf8");
    this.number(bytes.length);
    this.bytes(bytes);
    this.bytes(Buffer.alloc(1));
  }

  field(code: number, type: "o" | "s" | "g", value: string): void {
    this.align(8);
    this.bytes(Buffer.from([code, 1, type.charCodeAt(0), 0]));
    if (type !== "g") return this.text(value);
    this.bytes(Buffer.from([value.length]));
    this.bytes(Buffer.from(`${value}\0`, "latin1"));
  }

  buffer(): Buffer {
    return Buffer.concat(this.parts);
  }
}

// ---------------------------------------------------------------------------
// A program that keeps the computer awake while it has work
// ---------------------------------------------------------------------------

export type KeepAwakeOptions = {
  /** The program, as its note names it, such as `otti-worker`. */
  program: string;
  /** What agents do through it now, for its log, such as "2 commands run"; null while they do nothing. */
  working(): string | null;
  log(line: string): void;
  /** What its start was given (`--keep-awake`, `--no-keep-awake`): the computer's setting from then on. */
  setting?: boolean;
  /** Its report changed. */
  changed?(report: KeepAwakeReport | null): void;
  /** Holds Windows awake for this process, until it is released or the process ends. */
  windowsHold?(reason: string): SystemHold | Promise<SystemHold>;
};

export class KeepAwake {
  private computer: Computer | null = null;
  private hold: SystemHold | null = null;
  private taking = false;
  private since: string | null = null;
  // Its waits are counted by how long this program runs: the computer's clock may be set meanwhile, by hours where Windows
  // starts with the time that another system left it.
  private lastWork = Number.NEGATIVE_INFINITY;
  /** When a poll's answer last said that chats are in the middle of a step here. */
  private chatsAt = Number.NEGATIVE_INFINITY;
  private setting: boolean | undefined;
  /** When the server was asked for a change that couldn't be saved. */
  private unsavedAt: string | null = null;
  private renewedAt = 0;
  private notedAt = 0;
  private retryAt = 0;
  private problem: string | null = null;
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;
  private last: KeepAwakeReport | null = null;

  constructor(private readonly options: KeepAwakeOptions) {
    this.setting = options.setting;
  }

  /** Finds out how this computer is held awake, and starts to look after it. Never fails: a computer that can't be
   * held awake is left as it is, and reported as one that needs nothing. */
  async start(askAgainMs = ASK_AGAIN_MS): Promise<void> {
    const computer = await thisComputer(this.options.program, this.options.windowsHold).catch(() => null);
    if (this.stopped) return;
    if (computer && this.setting !== undefined) this.save(computer, this.setting);
    this.setting = undefined;
    if (!computer?.take) {
      if (process.platform === "linux") setTimeout(() => void this.start(Math.min(ASK_AGAIN_MAX_MS, askAgainMs * 2)), askAgainMs).unref();
      return;
    }
    this.computer = computer;
    this.timer = setInterval(() => this.check(), CHECK_MS);
    this.timer.unref();
    this.check();
  }

  /** What to report of this computer: null for one that needs nothing, and until that is known. */
  get report(): KeepAwakeReport | null {
    return this.last;
  }

  /** Turns the computer's setting on or off, as its owner asked the server at `at`, unless its programs took that change
   * or a later one already. */
  set(on: boolean, at: string): void {
    if (!this.computer || !Number.isFinite(Date.parse(at))) return;
    if (!keepAwakeTaken(this.look(this.computer).askedAt, at) && !this.save(this.computer, on, at)) this.unsavedAt = at;
    this.check();
  }

  /** Takes what a poll's answer says: whether chats are in the middle of a step here, and the setting asked for. */
  observe(answer: Record<string, unknown>): void {
    const chats = answer[AGENTS_AT_WORK_POLL_FIELD], asked = answer[KEEP_AWAKE_POLL_FIELD] as { on?: unknown; at?: unknown } | null | undefined;
    if (typeof chats === "boolean") this.chatsAt = chats ? performance.now() : Number.NEGATIVE_INFINITY;
    if (typeof asked?.on === "boolean" && typeof asked.at === "string") this.set(asked.on, asked.at);
  }

  /** Looks at the work and the setting now. */
  check(): void {
    const { computer } = this;
    if (!computer || this.stopped) return;
    const now = performance.now(), on = readKeepAwake(computer.folder), work = on ? this.options.working() ?? (now - this.chatsAt < AGENTS_AT_WORK_MS ? "agents work" : null) : null;
    this.lastWork = work ? now : on ? this.lastWork : Number.NEGATIVE_INFINITY;
    const wanted = on && now - this.lastWork < LET_GO_AFTER_MS;
    if (this.hold && !this.hold.held()) {
      this.hold = null;
      this.removeNote();
    }
    if (!wanted) this.letGo();
    else if (!this.hold) void this.take(work ?? "agents work");
    else {
      if (this.hold.renew && now - this.renewedAt >= RENEW_MS) {
        this.renewedAt = now;
        this.hold.renew();
      }
      if (now - this.notedAt >= NOTE_TOUCH_MS) this.note();
    }
    this.see();
  }

  /** Lets the computer go, for good. `restarting`: this program starts again within seconds, into an update. */
  stop(options: { restarting?: boolean } = {}): void {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.timer);
    this.hold?.release(options.restarting ? RESTART_SECONDS : 0);
    this.hold = null;
    this.removeNote();
  }

  /** False when the setting couldn't be saved. */
  private save(computer: Computer, on: boolean, askedAt?: string): boolean {
    const changes = readKeepAwake(computer.folder) !== on;
    try {
      saveKeepAwake(computer.folder, on, askedAt);
      if (changes) this.options.log(on ? "this computer is kept awake while agents work" : "this computer isn't kept awake while agents work any more");
      return true;
    } catch (error) {
      this.options.log(`could not save whether this computer is kept awake while agents work: ${(error as Error).message}`);
      return false;
    }
  }

  /** What the computer's folder says now. A change that couldn't be saved counts as taken, or the server would name it
   * again and again; the report says that the setting stayed as it was. */
  private look(computer: Computer): KeepAwakeReport {
    const report = keepAwakeReport(computer.folder);
    return this.unsavedAt && !keepAwakeTaken(report.askedAt, this.unsavedAt) ? { ...report, askedAt: this.unsavedAt } : report;
  }

  private async take(work: string): Promise<void> {
    if (this.taking || performance.now() < this.retryAt) return;
    this.taking = true;
    try {
      const hold = await this.computer!.take!();
      if (this.stopped) return hold.release();
      this.hold = hold;
      this.renewedAt = performance.now();
      this.since = new Date().toISOString();
      this.problem = null;
      this.note();
      this.options.log(`keeping this computer awake: ${work}`);
    } catch (error) {
      this.retryAt = performance.now() + RETRY_MS;
      const problem = error instanceof Error ? error.message : String(error);
      if (problem !== this.problem) this.options.log(`could not keep this computer awake while agents work: ${problem}`);
      this.problem = problem;
    } finally {
      this.taking = false;
    }
    // The work may have ended meanwhile, and the note says that the computer is held.
    this.check();
  }

  private letGo(): void {
    if (!this.hold) return;
    this.hold.release();
    this.hold = null;
    this.removeNote();
    this.options.log("this computer may go to sleep again");
  }

  private get noteFile(): string {
    return path.join(this.computer!.folder, NOTES, `${this.options.program}-${process.platform}-${process.pid}.json`);
  }

  private note(): void {
    this.notedAt = performance.now();
    const file = this.noteFile;
    try {
      if (existsSync(file)) return utimesSync(file, new Date(), new Date());
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const note: Note = { program: this.options.program, pid: process.pid, where: pidsAre(), since: this.since! };
      writeFileSync(file, `${JSON.stringify(note)}\n`, { mode: 0o600 });
    } catch {
      // Without its note, the other programs don't know that this one holds the computer: it is held all the same.
    }
  }

  private removeNote(): void {
    this.since = null;
    if (!this.computer) return;
    try {
      rmSync(this.noteFile, { force: true });
    } catch {
      // It counts for a minute and a half more.
    }
  }

  private see(): void {
    const report = this.look(this.computer!);
    // Without its note (its folder can't be written), it still knows of itself.
    report.awakeSince ??= report.on ? this.since : null;
    if (this.last && this.last.on === report.on && this.last.awakeSince === report.awakeSince && this.last.askedAt === report.askedAt) return;
    this.last = report;
    this.options.changed?.(report);
  }
}
