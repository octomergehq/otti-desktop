import fs from "node:fs";
import path from "node:path";
import { app } from "electron";

/** Rotate a log once it passes this size, keeping one older copy (`<name>.1.log`). */
const MAX_LOG_BYTES = 2 * 1024 * 1024;

export function logsDirectory(): string {
  const directory = path.join(app.getPath("userData"), "logs");
  fs.mkdirSync(directory, { recursive: true });
  return directory;
}

/** Appends to a log file under the app's logs folder, rotating it when it grows too large. */
export class RotatingLog {
  readonly file: string;
  private size: number;

  constructor(name: string) {
    this.file = path.join(logsDirectory(), `${name}.log`);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    try {
      this.size = fs.statSync(this.file).size;
    } catch {
      this.size = 0;
    }
  }

  write(text: string): void {
    try {
      if (this.size > MAX_LOG_BYTES) {
        fs.renameSync(this.file, this.file.replace(/\.log$/, ".1.log"));
        this.size = 0;
      }
      fs.appendFileSync(this.file, text);
      this.size += Buffer.byteLength(text);
    } catch {
      // Logging never fails the app.
    }
  }

  /** The last `maxLines` lines of the log (and of its rotated copy, when the current one is short). */
  tail(maxLines = 400): string {
    const read = (file: string) => {
      try {
        const stat = fs.statSync(file);
        const length = Math.min(stat.size, 256 * 1024);
        const handle = fs.openSync(file, "r");
        try {
          const buffer = Buffer.alloc(length);
          fs.readSync(handle, buffer, 0, length, stat.size - length);
          return buffer.toString("utf8");
        } finally {
          fs.closeSync(handle);
        }
      } catch {
        return "";
      }
    };
    let text = read(this.file);
    if (text.split("\n").length < maxLines) text = read(this.file.replace(/\.log$/, ".1.log")) + text;
    return text.split("\n").slice(-maxLines).join("\n");
  }
}

let mainLog: RotatingLog | null = null;

function line(level: string, parts: unknown[]): string {
  const text = parts.map((part) => (part instanceof Error ? (part.stack ?? part.message) : typeof part === "string" ? part : JSON.stringify(part))).join(" ");
  return `${new Date().toISOString()} [${level}] ${text}\n`;
}

/** The main process's log: <userData>/logs/main.log, and the console. */
export const log = {
  info(...parts: unknown[]) {
    const text = line("info", parts);
    process.stdout.write(text);
    (mainLog ??= new RotatingLog("main")).write(text);
  },
  warn(...parts: unknown[]) {
    const text = line("warn", parts);
    process.stderr.write(text);
    (mainLog ??= new RotatingLog("main")).write(text);
  },
  error(...parts: unknown[]) {
    const text = line("error", parts);
    process.stderr.write(text);
    (mainLog ??= new RotatingLog("main")).write(text);
  },
};
