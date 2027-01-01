import os from "node:os";
import type { MenuItemConstructorOptions } from "electron";
import { APP_NAME } from "../shared/app-name";

/** One thing the person has to do: a to-do that an agent left them, or what a chat asks them. */
export interface NeedsYouEntry {
  id: string;
  text: string;
  /** The session to open for it: the one that asks, which can be a sub-agent's. */
  sessionId: string;
}

/** A chat with something to do in it. From a server that doesn't list what there is to do, it has no entries. */
export interface NeedsYouChat {
  id: string;
  name: string;
  entries: NeedsYouEntry[];
}

/** What needs the person at a server: how many things there are to do (`count`), each chat once with its own under it. */
export interface NeedsYou {
  count: number;
  chats: NeedsYouChat[];
}

/** A session of the chat list, and what it asks the person. */
export interface ListedSession {
  id: string;
  name: string;
  asks: { kind: string; text: string } | null;
}

/** What a chat is called that has no name yet. */
const UNTITLED_CHAT = "Untitled chat";

/** A server's to-do list (`GET /api/todos`), its chats in the order of their newest entry, and a chat's own in the order they were
 * added, or where an agent put one among the others (`place`). What is snoozed isn't due. */
export function needsYouOf(answer: unknown): NeedsYou {
  const { entries, count } = (answer ?? {}) as { entries?: unknown; count?: unknown };
  const chats = new Map<string, { id: string; name: string; entries: Array<NeedsYouEntry & { at: string }> }>();
  for (const value of Array.isArray(entries) ? entries : []) {
    const entry = value as { id?: unknown; text?: unknown; at?: unknown; place?: unknown; chatId?: unknown; name?: unknown; opens?: { sessionId?: unknown }; snoozedUntil?: unknown } | null;
    if (!entry || typeof entry.id !== "string" || typeof entry.text !== "string" || typeof entry.chatId !== "string" || entry.snoozedUntil) continue;
    const chat = chats.get(entry.chatId) ?? { id: entry.chatId, name: typeof entry.name === "string" && entry.name.trim() ? entry.name : UNTITLED_CHAT, entries: [] };
    chat.entries.push({ id: entry.id, text: entry.text, sessionId: typeof entry.opens?.sessionId === "string" ? entry.opens.sessionId : entry.chatId, at: String(entry.place ?? entry.at ?? "") });
    chats.set(entry.chatId, chat);
  }
  return {
    count: typeof count === "number" ? count : 0,
    chats: [...chats.values()].map(({ entries, ...chat }) => ({
      ...chat,
      entries: entries.sort((left, right) => left.at.localeCompare(right.at)).map(({ at: _at, ...entry }) => entry),
    })),
  };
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
            name: row.name || (row.parentSessionId ? "Untitled sub-agent" : UNTITLED_CHAT),
            asks: typeof row.asks?.text === "string" ? { kind: String(row.asks.kind), text: row.asks.text } : null,
          },
        ]
      : [],
  );
}

/** What needs the person at a server that has no to-do list, from its chat list grouped by status: its first chats, with what
 * one asks. */
export function chatsThatNeedYou(answer: unknown): NeedsYou {
  const { counts, roots } = (answer ?? {}) as ChatList;
  const count = typeof counts?.needsYou === "number" ? counts.needsYou : 0;
  const sessions = new Map(listedSessions(answer).map((session) => [session.id, session]));
  return {
    count,
    chats: (roots ?? []).slice(0, count).flatMap((id) => {
      const session = sessions.get(id);
      return session ? [{ id, name: session.name, entries: session.asks ? [{ id, text: session.asks.text, sessionId: id }] : [] }] : [];
    }),
  };
}

/** How many rows the menu has at most, the chats' names among them; the app has the rest. */
const ROWS = 24;
const LABEL_MAX = 70;
/** Text as a menu item's label: one line, cut, and `&` as itself, which would mark a key. */
function label(text: string): string {
  const characters = [...text.replace(/\s+/g, " ").trim()];
  return (characters.length > LABEL_MAX ? `${characters.slice(0, LABEL_MAX - 1).join("").trimEnd()}…` : characters.join("")).replaceAll("&", "&&");
}

/** A chat's name over its entries. macOS has headers in menus since version 14 (Darwin 23). */
const heading = (name: string): MenuItemConstructorOptions =>
  process.platform === "darwin" && Number(os.release().split(".")[0]) >= 23 ? { type: "header", label: label(name) } : { label: label(name), enabled: false };

/** The tray menu's Needs you: what there is to do, each under its chat's name, as the app lists it. Selecting one opens it. */
export function needsYouItem({ count, chats }: NeedsYou, actions: { open(sessionId: string, entryId?: string): void; showApp(): void }): MenuItemConstructorOptions {
  if (count === 0) return { label: "Needs you (0)", enabled: false };
  const items: MenuItemConstructorOptions[] = [];
  let listed = 0;
  for (const chat of chats) {
    // A name needs room for something under it.
    if (items.length > ROWS - 2) break;
    if (!chat.entries.length) {
      items.push({ label: label(chat.name), click: () => actions.open(chat.id) });
      listed++;
      continue;
    }
    items.push(heading(chat.name));
    for (const entry of chat.entries.slice(0, ROWS - items.length)) {
      items.push({ label: label(entry.text), click: () => actions.open(entry.sessionId, entry.id) });
      listed++;
    }
  }
  if (!listed) items.push({ label: `Open ${APP_NAME} to see them`, click: () => actions.showApp() });
  else if (count > listed) items.push({ type: "separator" }, { label: `${count - listed} more in ${APP_NAME}`, click: () => actions.showApp() });
  return { label: `Needs you (${count})`, submenu: items };
}
