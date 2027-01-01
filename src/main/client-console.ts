/**
 * Runs a client on Windows in a console of its own, as a terminal does, and presses Ctrl+C there when the app asks for
 * its stop. Windows has no signals: what a client stops in order on is the Ctrl+C that its console gives to every process
 * in it (its launchers, a worker's life vest and the client itself). A worker then gives the commands it runs their time
 * to clean up, a browser leaves its Chrome open, and Octomerge Connect tells its server which turns it ended. The app has
 * no console, and only a program in the client's console can press Ctrl+C there: this one, which Bun runs, since Node.js
 * can't call Windows.
 *
 * The app starts it hidden, so the console has no window. A console that one of the client's processes made for itself
 * would have one, which could show on the screen, and closing it would stop the client.
 *
 * Usage: bun client-console.mjs <program> [arguments…]
 * It runs the program and exits with its code. The line "stop" on its stdin presses Ctrl+C, and again every second until
 * the program has ended ("stop <milliseconds>": that often).
 */
import { dlopen, FFIType } from "bun:ffi";
import { spawn } from "node:child_process";

const CTRL_C_EVENT = 0;
/** Every process of the console. */
const WHOLE_CONSOLE = 0;
/** How often Ctrl+C is pressed again while the client still runs: one of its processes that was only just starting may
 * have missed it. The others heard it, and are stopping already. */
const AGAIN_MS = 1_000;

const [program, ...args] = process.argv.slice(2);
if (!program) {
  process.stderr.write("client-console: no program to run\n");
  process.exit(2);
}

/** Presses Ctrl+C in this console; false when it can't. */
let pressCtrlC = () => false;
try {
  const { SetConsoleCtrlHandler, GenerateConsoleCtrlEvent } = dlopen("kernel32.dll", {
    SetConsoleCtrlHandler: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    GenerateConsoleCtrlEvent: { args: [FFIType.u32, FFIType.u32], returns: FFIType.i32 },
  }).symbols;
  // A process may ignore Ctrl+C because the one that started it did (a program started in a process group of its own
  // does, and passes that on): turned on here, it is on for everything the client runs in this console.
  SetConsoleCtrlHandler(null, 0);
  pressCtrlC = () => GenerateConsoleCtrlEvent(CTRL_C_EVENT, WHOLE_CONSOLE) !== 0;
} catch (error) {
  process.stderr.write(`client-console: can't press Ctrl+C here: ${error instanceof Error ? error.message : String(error)}\n`);
}

// What the console tells its processes is the program's to act on: this one waits for its end.
for (const signal of ["SIGINT", "SIGBREAK", "SIGHUP", "SIGTERM"] as const) process.on(signal, () => undefined);

// Its stdin is this program's own: the client gets none, as before.
const child = spawn(program, args, { stdio: ["ignore", "inherit", "inherit"] });
child.once("error", (error) => {
  process.stderr.write(`client-console: can't start ${program}: ${error.message}\n`);
  process.exit(1);
});
child.once("exit", (code) => process.exit(code ?? 1));

const stop = () => {
  if (pressCtrlC()) return;
  // Without Ctrl+C there is only the end by force, of the client and every process it started.
  spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).once("error", () => child.kill());
};
let stopping = false;
let said = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (text: string) => {
  said += text;
  // Once the line is whole: the pipe may bring it in pieces.
  const asked = said.endsWith("\n") && /stop(?: (\d+))?/.exec(said);
  if (stopping || !asked) return;
  stopping = true;
  stop();
  setInterval(stop, Number(asked[1] ?? AGAIN_MS));
});
// The app is gone, or closed the pipe: the client goes on.
process.stdin.on("error", () => undefined);
