/**
 * Automatic updates (Settings → This computer → Update automatically, on unless turned off): once a new version is
 * ready, the app restarts into it as Restart to update does, when nothing runs here and no window of the app has been in
 * front for a while. The clients it ran start again after it. On a computer that is never free for it, the app says
 * after a day that the version waits.
 */
import { app, BrowserWindow, powerMonitor } from "electron";
import { describeError } from "./http";
import { log } from "./log";

/** How long no window of the app may have been in front, also after the computer wakes. */
const OUT_OF_FRONT_MS = 5 * 60_000;
/** How long a version may wait for the app to restart into it before the app says so. */
const OVERDUE_MS = 24 * 60 * 60_000;
const LOOK_MS = 30_000;

/** Whether a window of the app is in front. After its page's process ended, Electron also names a hidden window as the
 * focused one. */
export const windowInFront = (): boolean => !!BrowserWindow.getFocusedWindow()?.isVisible();

export function startAutoUpdate(options: {
  /** The version a restart would install by itself now; null while none is. */
  pending(): string | null;
  /** Why the app can't restart now, in words for the log; null when nothing runs. */
  blocker(): Promise<string | null>;
  restart(): Promise<void>;
  /** Since when a version newer than this one has been pending (ms since the epoch). */
  waitingSince(): number;
  /** `version` has waited a day: the person should hear of it. */
  overdue(version: string): void;
}): void {
  let lastInFront = performance.now();
  let looking = false;
  let waitingFor: string | null = null;
  const inFront = () => {
    lastInFront = performance.now();
  };
  const outOfFront = () => !windowInFront() && performance.now() - lastInFront >= OUT_OF_FRONT_MS;
  app.on("browser-window-focus", inFront);
  app.on("browser-window-blur", inFront);
  powerMonitor.on("resume", inFront);
  const look = async () => {
    const version = options.pending();
    if (version && Date.now() - options.waitingSince() >= OVERDUE_MS) options.overdue(version);
    if (looking || !version || !outOfFront()) return;
    looking = true;
    try {
      const blocker = await options.blocker();
      if (blocker) {
        if (blocker !== waitingFor) log.info(`Updates: not restarting by itself yet: ${blocker}.`);
        waitingFor = blocker;
      } else if (outOfFront() && options.pending()) {
        waitingFor = null;
        await options.restart();
      }
    } catch (error) {
      log.warn("Updates: couldn't restart by itself:", describeError(error));
    } finally {
      looking = false;
    }
  };
  setInterval(() => void look(), LOOK_MS).unref();
}
