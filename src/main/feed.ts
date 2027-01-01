import { EventEmitter } from "node:events";
import { clientHeaders, describeError, requestJson, sleep } from "./http";
import { log } from "./log";
import { chatsThatNeedYou, listedSessions, needsYouOf, type ListedSession, type NeedsYou } from "./needs-you";

/** Families of the change feed whose changes can change what needs the person. */
const NEEDS_FAMILIES = new Set(["sessions", "sessionArchives", "chatViews", "teamSessions", "projects", "branches"]);
/** Those whose changes can mean something to tell of a chat (chat-notices.ts): what the chats do and ask, what their agents
 * write the person while they work on, and what the person has to do in them. */
const NOTICE_FAMILIES = new Set(["sessions", "agentMessages", "chatViews"]);
// Waiting times are counted by `performance.now()`: the computer's clock may be set meanwhile, and one set back would stretch them.

/** However much changes, what needs the person is read again after this at the earliest. */
const INTERVAL_MS = 3_000;
/** When a server that didn't have the to-do list is asked for it again: it may have a newer version by then. */
const NOT_THERE_MS = 60 * 60_000;

type FeedEvents = {
  event: [type: string, data: unknown];
  connected: [connected: boolean];
  "needs-you": [needsYou: NeedsYou];
  /** A session newly asks something, where the app finds that out itself. */
  asked: [session: ListedSession];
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
  /** Whether the app finds out itself what agents newly ask: the person wants to hear of it, and the server doesn't tell it
   * (chat-notices.ts). Null until the server said whether it does. */
  findsAsks(): boolean | null;
}

/**
 * A server's change feed (`GET /api/events/user?legacy=0`, server-sent events), one connection
 * held by the main process with the sign-in's token, for what works while the window is closed or
 * shows another server: when what needs the person may have changed, it is read again for the badge
 * and the tray, and what happened in the chats for notifications. (The web app in the window follows
 * its own feed.)
 */
export class ChangeFeed extends EventEmitter<FeedEvents> {
  private abort: AbortController | null = null;
  private connected = false;
  private current: NeedsYou = { count: 0, chats: [] };
  private readTimer: NodeJS.Timeout | null = null;
  private readAt = -Infinity;
  /** The connection for which `current` is read now, and whether something changed meanwhile. */
  private reading: AbortController | null = null;
  private readAgain = false;
  /** Whether the last reading succeeded. */
  private upToDate = false;
  private noTodosUntil = 0;
  /** What each session asked when the app last saw it in the chat list; null until its first look, which only learns that. */
  private knownAsks: Map<string, string> | null = null;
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
    this.knownAsks = null;
    this.upToDate = false;
    this.readAt = -Infinity;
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
    if (this.readTimer) clearTimeout(this.readTimer);
    this.readTimer = null;
    this.setConnected(false);
    if (clear) {
      this.knownAsks = null;
      this.upToDate = false;
      this.publish({ count: 0, chats: [] });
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
        this.publish({ count: 0, chats: [] });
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
        const openedAt = performance.now();
        this.helloSeen = false;
        retryMs = await this.read(response.body, streamSignal, () => stream.abort());
        // A stream that ended on its own after its first state, and not at once, is the server's bounded stream.
        endedCleanly = !stream.signal.aborted && this.helloSeen && performance.now() - openedAt > 3_000;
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
      const entries = event?.entries ?? [], digest = digestOf(entries, NEEDS_FAMILIES), notices = digestOf(entries, NOTICE_FAMILIES);
      if (digest !== this.helloDigest || !this.upToDate) this.readIn(0);
      if (notices !== this.helloNotices) this.emit("chats");
      this.helloDigest = digest;
      this.helloNotices = notices;
    } else if (type === "invalidate" || event?.type === "invalidate") {
      const changed = (families: ReadonlySet<string>) => event?.changes?.some((change) => change?.family && families.has(change.family)) ?? false;
      if (changed(NEEDS_FAMILIES)) this.readIn(400);
      if (changed(NOTICE_FAMILIES)) this.emit("chats");
    }
  }

  private readIn(delayMs: number) {
    if (this.readTimer) return;
    this.readTimer = setTimeout(
      () => {
        this.readTimer = null;
        void this.readNeeds();
      },
      Math.max(delayMs, this.readAt + INTERVAL_MS - performance.now()),
    );
  }

  /** Reads what needs the person, one reading at a time: what changes during one is read after it. */
  private async readNeeds(): Promise<void> {
    const live = this.abort;
    if (!live) return;
    if (this.reading === live) {
      this.readAgain = true;
      return;
    }
    this.reading = live;
    this.readAt = performance.now();
    this.readAgain = false;
    await this.refresh(live);
    if (this.reading !== live) return;
    this.reading = null;
    if (this.readAgain && this.abort === live) this.readIn(400);
  }

  /** What there is to do (`GET /api/todos`). The chat list is read beside it where the app finds out itself what agents newly
   * ask, and instead of it on a server that has no to-do list. */
  private async refresh(live: AbortController): Promise<void> {
    const token = this.server.token();
    if (!token) return;
    try {
      const todos = await this.todoList(token);
      const findsAsks = this.server.findsAsks();
      const list = !todos || findsAsks !== false ? await this.chatList(token) : null;
      // Stopped meanwhile (signed out, or the server removed): the answers change nothing.
      if (this.abort !== live) return;
      if (list && findsAsks !== false) this.learnAsks(listedSessions(list), findsAsks === true);
      else this.knownAsks = null;
      this.upToDate = true;
      this.publish(todos ?? chatsThatNeedYou(list));
    } catch (error) {
      if (this.abort !== live) return;
      // Read again with the next stream, also when nothing changes until then.
      this.upToDate = false;
      log.warn(`Can't read what needs you on ${this.server.origin}:`, describeError(error));
    }
  }

  private async get(path: string, token: string) {
    return await requestJson(`${this.server.origin}${path}`, { headers: { authorization: `Bearer ${token}` }, timeoutMs: 20_000 });
  }

  /** The server's to-do list, its words without their Markdown; null where it has none. */
  private async todoList(token: string): Promise<NeedsYou | null> {
    if (performance.now() < this.noTodosUntil) return null;
    const result = await this.get("/api/todos?plain=true", token);
    if (result.ok) return needsYouOf(result.body);
    if (result.status !== 404) throw new Error(`the to-do list answered ${result.status}`);
    this.noTodosUntil = performance.now() + NOT_THERE_MS;
    log.info(`${this.server.origin} has no to-do list: the app lists the chats that need you there.`);
    return null;
  }

  /** The chat list's first conversations, those that need the person before the others. */
  private async chatList(token: string): Promise<unknown> {
    const result = await this.get("/api/chats/list?open=*:0&limit=10&statusFirst=true", token);
    if (!result.ok) throw new Error(`the chat list answered ${result.status}`);
    return result.body;
  }

  /** Learns what the listed sessions ask, and tells what they didn't when the app last saw them. One that isn't listed keeps
   * what it asked: its chat leaves the first conversations, and comes back with it. */
  private learnAsks(sessions: readonly ListedSession[], tell: boolean) {
    const known = this.knownAsks ?? new Map<string, string>();
    tell &&= this.knownAsks !== null;
    this.knownAsks = known;
    for (const session of sessions) {
      const asks = session.asks && `${session.asks.kind}\u0000${session.asks.text}`;
      if (tell && asks && known.get(session.id) !== asks) this.emit("asked", session);
      if (asks) known.set(session.id, asks);
      else known.delete(session.id);
    }
  }

  private publish(next: NeedsYou) {
    const same = next.count === this.current.count && JSON.stringify(next.chats) === JSON.stringify(this.current.chats);
    this.current = next;
    if (!same) this.emit("needs-you", next);
  }
}
