import { APP_NAME } from "../shared/app-name";
import { APP_SCHEME } from "./build-info";
import { normalizeServerOrigin } from "./http";

/**
 * What a link of the app's own scheme asks for. The system hands the app such links (a browser, another app, a
 * notification clicked in the Windows Notification Center), so anyone can make one: the app follows one only as far
 * as its own rules allow (`openLink` in main.ts), and never loads an address a link names.
 *
 * - `otti-desktop://session/<id>`: the chat on the server the window shows;
 * - `otti-desktop://session/<id>?server=<origin>`: the chat on that server, which must be one the app keeps and is
 *   signed in to (the app's notifications carry these). With `&notification=<id>` the chat shows that message of its agent
 *   in full, as an email's or a phone's link does, and with `&todo=<id>` that to-do unfolded;
 * - `otti-desktop://new-chat`, `otti-desktop://settings`, `otti-desktop://settings/about`;
 * - anything else of the scheme only shows the app's window (`refused` says why when the link was malformed).
 */
export type AppLink =
  | ({ kind: "session"; sessionId: string; server: string | null } & SessionPlace)
  | { kind: "new-chat" }
  | { kind: "settings"; section: "about" | null }
  | { kind: "show"; refused: string | null };

/** What a chat shows when it is opened: a message its agent sent the person, or a to-do. */
export interface SessionPlace {
  notificationId?: string | null;
  todoId?: string | null;
}

const ID = /^[A-Za-z0-9_-]{1,200}$/;
/** No link the app makes comes close to this. */
const MAX_LINK_LENGTH = 2_048;

/** A link of the app's scheme, or null for anything else (another scheme, or not a URL). */
export function parseAppLink(value: string): AppLink | null {
  if (typeof value !== "string" || value.length > MAX_LINK_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== `${APP_SCHEME}:`) return null;
  const parts = url.pathname.split("/").filter(Boolean);
  switch (url.host) {
    case "session": {
      const sessionId = parts[0];
      if (!sessionId || !ID.test(sessionId)) return { kind: "show", refused: "it names no chat" };
      const named = url.searchParams.get("server");
      if (named === null) return { kind: "session", sessionId, server: null };
      let server: string;
      try {
        server = normalizeServerOrigin(named);
      } catch {
        return { kind: "show", refused: "its server isn't a server's address" };
      }
      // The whole origin, as the app writes it, and nothing more.
      if (named.replace(/\/$/, "") !== server) return { kind: "show", refused: "its server isn't a server's address" };
      const id = (key: string) => {
        const value = url.searchParams.get(key);
        return value !== null && ID.test(value) ? value : null;
      };
      return { kind: "session", sessionId, server, notificationId: id("notification"), todoId: id("todo") };
    }
    case "new-chat":
      return { kind: "new-chat" };
    case "settings":
      return { kind: "settings", section: parts[0] === "about" ? "about" : null };
    default:
      return { kind: "show", refused: null };
  }
}

/** The link that opens a chat of `server` (an origin as the app keeps it), at what `place` names. */
export function sessionLink(sessionId: string, server: string, { notificationId, todoId }: SessionPlace = {}): string {
  const query = new URLSearchParams({ server, ...(notificationId ? { notification: notificationId } : {}), ...(todoId ? { todo: todoId } : {}) });
  return `${APP_SCHEME}://session/${encodeURIComponent(sessionId)}?${query}`;
}

/** The link that shows Settings → This computer's About. */
export const ABOUT_LINK = `${APP_SCHEME}://settings/about`;
/** The link that only shows the app's window. */
export const SHOW_LINK = `${APP_SCHEME}://show`;

/** Text as XML content or an attribute value: escaped, without the characters XML can't hold. */
function xmlText(value: string): string {
  return value
    .toWellFormed()
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "")
    .replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[character]!);
}

/**
 * A Windows toast whose click opens `link` through the system (protocol activation), from the banner and from its card
 * in the Notification Center: Windows starts the app with the link if it isn't running and hands the link to the
 * running app otherwise (`second-instance`). For links of the app's scheme, while the app is that scheme's handler.
 */
export function protocolToastXml(title: string, body: string, link: string): string {
  const lines = [title, body].filter((line) => line.length > 0);
  const texts = (lines.length ? lines : [APP_NAME]).map((line) => `<text>${xmlText(line)}</text>`).join("");
  return `<toast activationType="protocol" launch="${xmlText(link)}"><visual><binding template="ToastGeneric">${texts}</binding></visual></toast>`;
}
