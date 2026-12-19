import { app, Notification, type NativeImage } from "electron";
import { APP_SCHEME } from "./build-info";
import { protocolToastXml } from "./links";
import { log } from "./log";

/** What a click on a notification does. */
export type NotificationClick =
  /** Opens a link of the app's scheme (links.ts). On Windows the system opens it, so it works from the Notification
   * Center too, also once the app was quit. */
  | { link: string }
  /** Something only this run of the app can do, such as showing a file it downloaded. */
  | { run: () => void };

export interface NotificationContent {
  title: string;
  body: string;
  /** Replaces the notification shown before with the same tag. */
  tag?: string;
  click: NotificationClick;
}

/** How many notifications the app keeps clickable at once: the newest. */
const KEPT = 50;

interface Kept {
  notification: Notification;
  link: string | null;
}

/**
 * The app's notifications. A notification answers a click only while the app holds on to it (the system tells that
 * notification's object, which goes once nothing holds it), and the system keeps notifications in its notification
 * center after their banner went: the app holds each one until it is clicked or replaced (the newest `KEPT`), not
 * merely while its banner shows. On Windows a notification with a link is a toast whose link the system opens
 * (protocol activation), so its card in the Notification Center works whatever the app holds, also once the app was
 * quit or restarted.
 */
export class Notifications {
  private readonly kept = new Map<string, Kept>();
  private serial = 0;

  constructor(
    private readonly options: {
      /** The icon a notification shows on Linux (the other systems show the app's own). */
      icon: () => NativeImage | null;
      openLink: (link: string) => void;
    },
  ) {}

  show(content: NotificationContent): void {
    if (!Notification.isSupported()) {
      log.info(`Notifications aren't supported here; skipped "${String(content.title).slice(0, 80)}"`);
      return;
    }
    const title = String(content.title).slice(0, 200);
    const body = String(content.body).slice(0, 500);
    log.info(`Notification: ${title.slice(0, 80)}`);
    const key = content.tag ? `tag:${String(content.tag).slice(0, 200)}` : `shown:${++this.serial}`;
    const previous = this.kept.get(key);
    if (previous) {
      this.kept.delete(key);
      previous.notification.close();
    }
    const click = content.click;
    const link = "link" in click ? click.link : null;
    const clicked = () => ("link" in click ? this.options.openLink(click.link) : click.run());
    if (link !== null && this.systemOpensLinks()) {
      const toast = this.hold(key, new Notification({ title, body, toastXml: protocolToastXml(title, body, link) }), link, clicked);
      toast.notification.once("failed", (_event, error) => {
        // Windows refused the toast's description: the same notification without the link, whose banner still answers
        // a click.
        log.warn(`Windows didn't show the notification with its link (${error}); showing it without.`);
        if (this.kept.get(key) !== toast) return;
        this.showPlain(key, title, body, link, clicked);
      });
      toast.notification.show();
      return;
    }
    this.showPlain(key, title, body, link, clicked);
  }

  /** Closes the notifications whose link `matches`, such as those of a server the app no longer keeps. */
  closeWhere(matches: (link: string) => boolean): void {
    for (const [key, entry] of this.kept)
      if (entry.link !== null && matches(entry.link)) {
        this.kept.delete(key);
        entry.notification.close();
      }
  }

  private showPlain(key: string, title: string, body: string, link: string | null, clicked: () => void): void {
    const icon = this.options.icon();
    const plain = this.hold(key, new Notification({ title, body, ...(icon ? { icon } : {}) }), link, clicked);
    plain.notification.on("failed", (_event, error) => log.warn(`The system didn't show the notification: ${error}`));
    plain.notification.show();
  }

  /** Whether the system opens the app's links with this app. Windows opens a toast's link with the scheme's handler,
   * which may be another copy of the app (another installation started since, or a build from source). */
  private systemOpensLinks(): boolean {
    if (process.platform !== "win32") return false;
    try {
      return app.isDefaultProtocolClient(APP_SCHEME);
    } catch {
      return false;
    }
  }

  /** Holds `notification` as the one of `key` until it is clicked, replaced, or among the oldest past `KEPT`. */
  private hold(key: string, notification: Notification, link: string | null, clicked: () => void): Kept {
    const entry: Kept = { notification, link };
    this.kept.delete(key);
    this.kept.set(key, entry);
    notification.on("click", () => {
      if (this.kept.get(key) === entry) this.kept.delete(key);
      clicked();
    });
    // Past `KEPT`, the oldest ones are let go (not closed): the system goes on showing them as long as it keeps them.
    for (const oldest of this.kept.keys()) {
      if (this.kept.size <= KEPT) break;
      this.kept.delete(oldest);
    }
    return entry;
  }
}
