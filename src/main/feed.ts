import { EventEmitter } from "node:events";
import { clientHeaders, describeError, requestJson, sleep } from "./http";
import { log } from "./log";

/** A session that needs the person, as the tray's "Needs you" menu and notifications show it. */
export interface NeedsYouSession {
  id: string;
  name: string;
  asks: { kind: string; text: string } | null;
}

export interface NeedsYou {
  count: number;
  sessions: NeedsYouSession[];
}

/** Families of the change feed whose changes can change the session list's counts. */
const LIST_FAMILIES = new Set(["sessions", "sessionArchives", "chatViews", "teamSessions", "projects", "branches"]);
/** Those whose changes can mean something to tell of a chat beside what it asks (chat-notices.ts): what the chats do, and
 * what their agents write the person while they work on. */
const NOTICE_FAMILIES = new Set(["sessions", "agentMessages"]);

/** What a row of the chat list is called: its name, or what it is while it has none. */
const rowName = (row: { name?: string | null; parentSessionId?: string | null }) => row.name || (row.parentSessionId ? "Untitled sub-agent" : "Untitled chat");

type FeedEvents = {
  event: [type: string, data: unknown];
  connected: [connected: boolean];
  "needs-you": [needsYou: NeedsYou];
  asked: [session: NeedsYouSession];
  /** Something changed in the chats, or may have while the feed wasn't connected. */
  chats: [];
};

type FeedEntry = { family?: string; scope?: string; fingerprint?: string };
/** What some families say in a stream's first state, to compare with the stream's before. */
const digestOf = (entries: FeedEntry[], families: ReadonlySet<string>) =>
  entries
    .filter((entry) => entry?.family && families.has(entry.family))
    .map((entry) => `${entry.family}\u0000${entry.scope}\u0000${entry.fingerprint}`)
    .sort()
    .join("\n");

/** The server a feed follows, and its sign-in. */
export interface FeedServer {
  origin: string;
  /** The sign-in's token for the server, read anew for each connection; null while signed out. */
  token(): string | null;
  /** The server refused the token: the app checks the sign-in again. */
  unauthorized(): void;
}

/**
 * A server's change feed (`GET /api/events/user?legacy=0`, server-sent events), one connection
 * held by the main process with the sign-in's token, for what works while the window is closed or
 * shows another server: when the chat list may have changed, the counts are read again for the
 * badge, the tray and notifications. (The web app in the window follows its own feed.)
 */
export class ChangeFeed extends EventEmitter<FeedEvents> {
  private abort: AbortController | null = null;
  private connected = false;
  private listTimer: NodeJS.Timeout | null = null;
  private knownAsks = new Set<string>();
  private seeded = false;
  private current: NeedsYou = { count: 0, sessions: [] };
  private helloDigest: string | null = null;
  private helloNotices: string | null = null;
  /** Whether the current stream sent its first state. */
  private helloSeen = false;

  constructor(private readonly server: FeedServer) {
    super();
  }

  needsYou(): NeedsYou {
    return this.current;
  }

  isConnected(): boolean {
    return this.connected;
  }

  /** (Re)connects with the server's sign-in. */
  restart(): void {
    this.stop();
    this.knownAsks.clear();
    this.seeded = false;
    this.helloDigest = null;
    this.helloNotices = null;
    const abort = new AbortController();
    this.abort = abort;
    void this.run(abort.signal);
  }

  /** Disconnects; `clear` also forgets what needed the person there (signed out, or the server removed). */
  stop(clear = false): void {
    this.abort?.abort();
    this.abort = null;
    if (this.listTimer) clearTimeout(this.listTimer);
    this.listTimer = null;
    this.setConnected(false);
    if (clear) {
      this.knownAsks.clear();
      this.seeded = false;
      this.publish({ count: 0, sessions: [] });
    }
  }

  private setConnected(connected: boolean) {
    if (this.connected === connected) return;
    this.connected = connected;
    this.emit("connected", connected);
  }

  private async run(signal: AbortSignal) {
    let backoffMs = 1_000;
    while (!signal.aborted) {
      const origin = this.server.origin;
      const token = this.server.token();
      if (!token) {
        this.setConnected(false);
        this.publish({ count: 0, sessions: [] });
        return; // Restarted when a sign-in arrives.
      }
      let retryMs = 1_000;
      let endedCleanly = false;
      // The server sends a heartbeat every few seconds: a stream silent for this long is dead
      // (a computer that slept, a network that changed), so it is dropped and opened again.
      const stream = new AbortController();
      const streamSignal = AbortSignal.any([signal, stream.signal]);
      try {
        const connecting = setTimeout(() => stream.abort(), 30_000);
        const response = await fetch(`${origin}/api/events/user?legacy=0`, {
          headers: { accept: "text/event-stream", authorization: `Bearer ${token}`, "cache-control": "no-store", ...clientHeaders() },
          signal: streamSignal,
          redirect: "manual",
        }).finally(() => clearTimeout(connecting));
        if (response.status === 401 || response.status === 403) {
          this.setConnected(false);
          log.warn(`The change feed of ${origin} refused the sign-in (${response.status}).`);
          this.server.unauthorized();
          await sleep(60_000, signal);
          continue;
        }
        if (!response.ok || !response.body) throw new Error(`the change feed answered ${response.status}`);
        if (!(response.headers.get("content-type") ?? "").includes("text/event-stream")) {
          await response.body.cancel().catch(() => undefined);
          throw new Error(`the change feed answered ${response.headers.get("content-type") || "something"} instead of an event stream`);
        }
        const openedAt = Date.now();
        this.helloSeen = false;
        retryMs = await this.read(response.body, streamSignal, () => stream.abort());
        // A stream that ended on its own after its first state, and not at once, is the server's bounded stream.
        endedCleanly = !stream.signal.aborted && this.helloSeen && Date.now() - openedAt > 3_000;
        if (endedCleanly) backoffMs = 1_000;
      } catch (error) {
        if (signal.aborted) return;
        log.warn(`The change feed of ${origin} failed:`, describeError(error));
      }
      if (signal.aborted) return;
      // Streams are bounded: one that ended on its own is opened again at once, and the feed stays
      // connected meanwhile; a failure waits longer each time.
      if (endedCleanly) {
        await sleep(retryMs, signal);
        continue;
      }
      this.setConnected(false);
      // Every computer waits a little differently, so a restarted server isn't met by all of them at once.
      await sleep(Math.max(retryMs, backoffMs) * (0.75 + Math.random() * 0.5), signal);
      backoffMs = Math.min(backoffMs * 2, 60_000);
    }
  }

  /** Reads one stream until it ends; returns the server's retry hint. `silent` is called when
   * nothing arrived for 30 seconds. */
  private async read(body: ReadableStream<Uint8Array>, signal: AbortSignal, silent: () => void): Promise<number> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let retryMs = 1_000;
    let watchdog = setTimeout(silent, 30_000);
    try {
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        clearTimeout(watchdog);
        watchdog = setTimeout(silent, 30_000);
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        if (buffer.length > 4 * 1024 * 1024) throw new Error("the change feed sent an event larger than 4 MB");
        let boundary: RegExpExecArray | null;
        while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
          const frame = buffer.slice(0, boundary.index);
          buffer = buffer.slice(boundary.index + boundary[0].length);
          let type = "message";
          const data: string[] = [];
          for (const line of frame.split(/\r?\n/)) {
            if (!line || line.startsWith(":")) continue;
            const colon = line.indexOf(":");
            const field = colon === -1 ? line : line.slice(0, colon);
            const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "");
            if (field === "event") type = value;
            else if (field === "data") data.push(value);
            else if (field === "retry" && /^\d+$/.test(value)) retryMs = Math.min(Math.max(Number(value), 1_000), 60_000);
          }
          if (!data.length) continue;
          let parsed: unknown = data.join("\n");
          try {
            parsed = JSON.parse(parsed as string);
          } catch {
            // Not JSON: passed on as text.
          }
          this.handle(type, parsed);
        }
      }
    } finally {
      clearTimeout(watchdog);
      reader.releaseLock();
    }
    return retryMs;
  }

  private handle(type: string, data: unknown) {
    if (type === "heartbeat") return;
    this.emit("event", type, data);
    const event = data as { type?: string; changes?: Array<{ family?: string }>; entries?: FeedEntry[] } | null;
    if (type === "hello" || event?.type === "hello") {
      this.helloSeen = true;
      this.setConnected(true);
      // Every stream starts with the whole state, a few times a minute: only what changed in it is read again.
      const entries = event?.entries ?? [], digest = digestOf(entries, LIST_FAMILIES), notices = digestOf(entries, NOTICE_FAMILIES);
      if (digest !== this.helloDigest || !this.seeded) this.scheduleListRefresh(0);
      if (notices !== this.helloNotices) this.emit("chats");
      this.helloDigest = digest;
      this.helloNotices = notices;
    } else if (type === "invalidate" || event?.type === "invalidate") {
      const changed = (families: ReadonlySet<string>) => event?.changes?.some((change) => change?.family && families.has(change.family)) ?? false;
      if (changed(LIST_FAMILIES)) this.scheduleListRefresh(400);
      if (changed(NOTICE_FAMILIES)) this.emit("chats");
    }
  }

  private scheduleListRefresh(delayMs: number) {
    if (this.listTimer) return;
    this.listTimer = setTimeout(() => {
      this.listTimer = null;
      void this.refreshList();
    }, delayMs);
  }

  /** Reads the list's counts and its first conversations (`GET /api/chats/list`, grouped by status:
   * the first bucket is what needs the person). */
  async refreshList(): Promise<void> {
    const origin = this.server.origin;
    const token = this.server.token();
    const live = this.abort;
    if (!token || !live) return;
    try {
      const result = await requestJson(`${origin}/api/chats/list?open=*:0&limit=10&statusFirst=true`, { headers: { authorization: `Bearer ${token}` }, timeoutMs: 20_000 });
      // Stopped meanwhile (signed out, or the server removed): its answer changes nothing.
      if (this.abort !== live) return;
      if (!result.ok || !result.body || typeof result.body !== "object") return;
      const body = result.body as {
        counts?: { needsYou?: number };
        roots?: string[];
        sessions?: Array<{ id?: string; name?: string | null; parentSessionId?: string | null; asks?: { kind?: string; text?: string } | null }>;
      };
      const count = typeof body.counts?.needsYou === "number" ? body.counts.needsYou : 0;
      const rows = new Map((body.sessions ?? []).filter((row) => typeof row?.id === "string").map((row) => [row.id as string, row]));
      const sessions: NeedsYouSession[] = [];
      for (const id of (body.roots ?? []).slice(0, Math.min(10, count))) {
        const row = rows.get(id);
        if (!row) continue;
        sessions.push({
          id,
          name: rowName(row),
          asks: row.asks && typeof row.asks.text === "string" ? { kind: String(row.asks.kind ?? "question"), text: row.asks.text } : null,
        });
      }
      // A question that is new since the last read: notify (the first read only learns what's open).
      const asking = [...rows.values()].filter((row) => row.asks && typeof row.asks.text === "string" && typeof row.id === "string");
      const keys = new Set(asking.map((row) => `${row.id}\u0000${row.asks!.kind}\u0000${row.asks!.text}`));
      if (this.seeded)
        for (const row of asking) {
          const key = `${row.id}\u0000${row.asks!.kind}\u0000${row.asks!.text}`;
          if (!this.knownAsks.has(key)) this.emit("asked", { id: row.id as string, name: rowName(row), asks: { kind: String(row.asks!.kind), text: row.asks!.text! } });
        }
      this.knownAsks = keys;
      this.seeded = true;
      this.publish({ count, sessions });
    } catch (error) {
      log.warn(`Can't read the session list of ${origin}:`, describeError(error));
    }
  }

  private publish(next: NeedsYou) {
    const same = next.count === this.current.count && JSON.stringify(next.sessions) === JSON.stringify(this.current.sessions);
    this.current = next;
    if (!same) this.emit("needs-you", next);
  }
}
