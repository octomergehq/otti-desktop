import os from "node:os";
import type { MenuItemConstructorOptions } from "electron";
import { APP_NAME } from "../shared/app-name";

/** A chat that needs the person: its agent flagged it or asks them something, which `asks` says, with the session that does: a
 * sub-agent's stands under its chat. */
export interface NeedsYouChat {
  id: string;
  name: string;
  asks: { sessionId: string; text: string } | null;
}

/** What needs the person at a server: how many chats, and the first of them. */
export interface NeedsYou {
  count: number;
  chats: NeedsYouChat[];
}

/** A session of the chat list, and what it asks the person. */
export interface ListedSession {
  id: string;
  name: string;
  parentId: string | null;
  asks: { kind: string; text: string } | null;
}

/** The chat list's answer (`GET /api/chats/list`), as far as the app reads it. */
type ChatList = {
  counts?: { needsYou?: number };
  roots?: string[];
  sessions?: Array<{ id?: string; name?: string | null; parentSessionId?: string | null; asks?: { kind?: string; text?: string } | null }>;
};

export function listedSessions(answer: unknown): ListedSession[] {
  return ((answer as ChatList | null)?.sessions ?? []).flatMap((row) =>
    typeof row?.id === "string"
      ? [
          {
            id: row.id,
            name: row.name || (row.parentSessionId ? "Untitled sub-agent" : "Untitled chat"),
            parentId: row.parentSessionId ?? null,
            asks: typeof row.asks?.text === "string" ? { kind: String(row.asks.kind), text: row.asks.text } : null,
          },
        ]
      : [],
  );
}

/** What needs the person at a server, from its chat list grouped by status: its first chats, each with what it asks. */
export function chatsThatNeedYou(answer: unknown): NeedsYou {
  const { counts, roots } = (answer ?? {}) as ChatList;
  const count = typeof counts?.needsYou === "number" ? counts.needsYou : 0;
  const sessions = new Map(listedSessions(answer).map((session) => [session.id, session]));
  /** The chat a session is of, by the sessions above it that the list has. */
  const chatOf = (session: ListedSession): string => {
    const parent = session.parentId === null ? undefined : sessions.get(session.parentId);
    return parent && parent.id !== session.id ? chatOf(parent) : session.id;
  };
  const asking = new Map<string, NeedsYouChat["asks"]>();
  for (const session of sessions.values()) if (session.asks && !asking.has(chatOf(session))) asking.set(chatOf(session), { sessionId: session.id, text: session.asks.text });
  return {
    count,
    chats: (roots ?? []).slice(0, count).flatMap((id) => {
      const chat = sessions.get(id);
      return chat ? [{ id, name: chat.name, asks: asking.get(id) ?? null }] : [];
    }),
  };
}

const LABEL_MAX = 70;
/** Text as a menu item's label: one line, cut, without the Markdown that agents write, and `&` as itself, which would mark a key. */
function label(text: string): string {
  const characters = [...text.replace(/!?\[([^\]]*)\]\([^)\s]*\)/g, "$1").replace(/`|\*\*/g, "").replace(/\s+/g, " ").trim()];
  return (characters.length > LABEL_MAX ? `${characters.slice(0, LABEL_MAX - 1).join("").trimEnd()}…` : characters.join("")).replaceAll("&", "&&");
}

/** A chat's name over what it asks. macOS has headers in menus since version 14 (Darwin 23). */
const heading = (name: string): MenuItemConstructorOptions =>
  process.platform === "darwin" && Number(os.release().split(".")[0]) >= 23 ? { type: "header", label: label(name) } : { label: label(name), enabled: false };

/** The tray menu's Needs you: the chats, and under the name of one that asks something what it asks. Selecting one opens it. */
export function needsYouItem({ count, chats }: NeedsYou, actions: { open(sessionId: string): void; showApp(): void }): MenuItemConstructorOptions {
  if (count === 0) return { label: "Needs you (0)", enabled: false };
  const items = chats.flatMap(({ id, name, asks }): MenuItemConstructorOptions[] =>
    asks ? [heading(name), { label: label(asks.text), click: () => actions.open(asks.sessionId) }] : [{ label: label(name), click: () => actions.open(id) }],
  );
  if (!chats.length) items.push({ label: `Open ${APP_NAME} to see them`, click: () => actions.showApp() });
  else if (count > chats.length) items.push({ type: "separator" }, { label: `${count - chats.length} more in ${APP_NAME}`, click: () => actions.showApp() });
  return { label: `Needs you (${count})`, submenu: items };
}
