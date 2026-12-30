import { describeError, requestJson } from "./http";
import { log } from "./log";

/** What a server says happened in a chat, beside what the chat asks: an agent's message, a finished task, or a chat that
 * stopped without being asked to. */
export interface ChatNotice {
  /** The same whenever the server says it again. */
  id: string;
  kind: ChatNoticeKind;
  sessionId: string;
  /** The chat's name. */
  title: string;
  body: string;
  /** The agent's message, which the chat can show in full. */
  notificationId?: string | null;
}
export type ChatNoticeKind = "message" | "finished" | "attention";
const KINDS: ReadonlySet<unknown> = new Set<ChatNoticeKind>(["message", "finished", "attention"]);

/** However much happens in the chats, the server is asked again after this at the earliest. */
const INTERVAL_MS = 3_000;
/** The first question after a change waits this long: a change seldom comes alone. */
const GATHER_MS = 500;
const RETRY_MS = 30_000;
/** When a server that didn't have the route is asked again: it may have a newer version by then. */
const NOT_THERE_MS = 60 * 60_000;
/** How many of the notices told are remembered: an answer repeats only the last seconds'. */
const REMEMBERED = 200;

/**
 * What happened in a server's chats beside what they ask, which the chat list says (feed.ts): `GET /api/desktop/notices`.
 * The server decides what is worth telling, as it does for the phones: a finished task once nobody has looked at it for
 * half a minute, nothing of a muted chat. It is asked when something in the chats changed, as the change feed says, and
 * when the next notice is due, as its answer says. A server without the route has the app tell only what agents ask.
 */
export class ChatNotices {
  /** The time of the last answer, in the server's words: the next one brings what became due since. */
  private after: string | null = null;
  private told: string[] = [];
  private notBefore = 0;
  private timer: NodeJS.Timeout | null = null;
  private timerAt = 0;
  private askedAt = 0;
  private asking = false;
  private againIn: number | null = null;
  /** Grows with every `stop`: an answer that arrives after it is dropped. */
  private epoch = 0;

  constructor(
    private readonly options: {
      origin: string;
      token(): string | null;
      /** What the person wants to hear of; nothing while they turned all of it off. */
      kinds(): ChatNoticeKind[];
      tell(notice: ChatNotice): void;
    },
  ) {}

  /** Something in the chats changed, or may have. */
  changed(): void {
    this.askIn(GATHER_MS);
  }

  /** Signed out, or the server removed: nothing of it is told any more, nor what happens until it is signed in again. */
  stop(): void {
    this.epoch++;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.againIn = null;
    this.after = null;
    this.told = [];
  }

  private askIn(delayMs: number): void {
    if (Date.now() < this.notBefore) return;
    if (this.asking) {
      this.againIn = Math.min(delayMs, this.againIn ?? delayMs);
      return;
    }
    const at = Math.max(Date.now() + delayMs, this.askedAt + INTERVAL_MS);
    if (this.timer && this.timerAt <= at) return;
    if (this.timer) clearTimeout(this.timer);
    this.timerAt = at;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.ask();
    }, at - Date.now());
  }

  private async ask(): Promise<void> {
    const { origin, tell } = this.options;
    const token = this.options.token();
    const kinds = this.options.kinds();
    if (!token || !kinds.length) {
      // What happens while nothing is to be told isn't told later either.
      this.after = null;
      return;
    }
    const epoch = this.epoch;
    this.asking = true;
    this.askedAt = Date.now();
    let next: number | null = null;
    try {
      const query = new URLSearchParams({ kinds: kinds.join(","), ...(this.after ? { after: this.after } : {}) });
      const result = await requestJson(`${origin}/api/desktop/notices?${query}`, { headers: { authorization: `Bearer ${token}` }, timeoutMs: 20_000 });
      if (this.epoch !== epoch) return;
      const answer = result.body as { at?: unknown; notices?: unknown; nextInMs?: unknown } | null;
      if (result.ok && answer && typeof answer.at === "string" && Array.isArray(answer.notices)) {
        this.after = answer.at;
        for (const notice of answer.notices.filter(isNotice)) {
          if (this.told.includes(notice.id)) continue;
          this.told = [...this.told, notice.id].slice(-REMEMBERED);
          // What the person turned off while the server answered isn't told.
          if (this.options.kinds().includes(notice.kind)) tell(notice);
        }
        if (typeof answer.nextInMs === "number" && answer.nextInMs >= 0) next = Math.min(answer.nextInMs + 100, 60 * 60_000);
      } else if (result.status === 404) {
        this.notBefore = Date.now() + NOT_THERE_MS;
        log.info(`${origin} has no notices of the chats: the app only tells what agents ask there.`);
      } else if (result.status !== 401 && result.status !== 403) next = RETRY_MS;
    } catch (error) {
      if (this.epoch !== epoch) return;
      log.warn(`Can't ask ${origin} what happened in the chats:`, describeError(error));
      next = RETRY_MS;
    } finally {
      this.asking = false;
      const again = this.againIn;
      this.againIn = null;
      const soonest = [next, again].filter((value): value is number => value !== null);
      if (soonest.length) this.askIn(Math.min(...soonest));
    }
  }
}

function isNotice(value: unknown): value is ChatNotice {
  const notice = value as Partial<ChatNotice> | null;
  return (
    !!notice &&
    typeof notice === "object" &&
    KINDS.has(notice.kind) &&
    [notice.id, notice.sessionId, notice.title, notice.body, notice.notificationId ?? ""].every((text) => typeof text === "string")
  );
}
