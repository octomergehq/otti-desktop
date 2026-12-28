import type { KeepAwake } from "../shared/bridge";
import { canBeKeptAwake, computerFolder, keepAwakeReport, saveKeepAwake } from "./keep-awake";

/** How often the app looks at the computer's setting and at the programs' notes. */
const LOOK_MS = 3_000;
/** A Linux desktop session that still starts can't say yet how it is kept awake: it is asked again. */
const ASK_AGAIN_MS = 60_000;

/**
 * Whether this computer is kept awake while agents work on it, and whether it is now (keep-awake.ts). The app keeps
 * nothing awake itself: the worker, browser and Octomerge Connect that run here do, whoever started them. It shows the one
 * setting they share, and changes it.
 */
export class ComputerAwake {
  /** Null while it isn't known, and on a computer that doesn't go to sleep by itself. */
  view: KeepAwake | null = null;
  private folder: string | null = null;

  constructor(private readonly changed: (view: KeepAwake) => void) {}

  async start(): Promise<void> {
    if (!(await canBeKeptAwake().catch(() => false))) {
      if (process.platform === "linux") setTimeout(() => void this.start(), ASK_AGAIN_MS).unref();
      return;
    }
    this.folder = await computerFolder();
    this.look();
    setInterval(() => this.look(), LOOK_MS).unref();
  }

  /** Turns the setting on or off, for every program on this computer. */
  set(on: boolean): KeepAwake {
    if (!this.folder) throw new Error("This computer doesn't go to sleep by itself.");
    saveKeepAwake(this.folder, on);
    this.look();
    return this.view!;
  }

  private look(): void {
    const { on, awakeSince } = keepAwakeReport(this.folder!);
    if (this.view && this.view.on === on && this.view.awakeSince === awakeSince) return;
    this.view = { on, awakeSince };
    this.changed(this.view);
  }
}
