import { describeError, requestJson } from "./http";
import { log } from "./log";

/** What a server says happened in a chat: its agent asks the person something or wrote them, it finished its task, it stopped
 * without being asked to, or the person has something to do in it. */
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
  /** The to-do it tells of, which the chat can show unfolded. */
  todoId?: string | null;
}
export type ChatNoticeKind = "question" | "message" | "finished" | "attention" | "todo";
const KINDS: ReadonlySet<unknown> = new Set<ChatNoticeKind>(["question", "message", "finished", "attention", "todo"]);

// Waiting times are counted by `performance.now()`: the computer's clock may be set meanwhile, and one set back would stretch them.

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
 * What happened in a server's chats: `GET /api/desktop/notices`. The server decides what is worth telling, as it does for the
 * phones: a finished task once nobody has looked at it for half a minute, a new to-do that nobody ticked off by then, nothing
 * of a muted chat. It is asked when something in the chats changed, as the change feed says, and when the next notice is due,
 * as its answer says. Its answer also names the kinds it tells of. An older server leaves out some, and one without the route
 * all: the app then still finds what agents ask, in the chat list (feed.ts).
 */
export class ChatNotices {
  /** The time of the last answer, in the server's words: the next one brings what became due since. */
  private after: string | null = null;
  private askedFor = "";
  private told: string[] = [];
  /** The kinds the server tells of, as its last answer says; none from one that doesn't say, and null before the first. */
  private tellsOf: readonly unknown[] | null = null;
  private notBefore = 0;
  private timer: NodeJS.Timeout | null = null;
  private timerAt = 0;
  private askedAt = -Infinity;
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

  /** Whether the server tells of `kind` itself; null until it answered. */
  tells(kind: ChatNoticeKind): boolean | null {
    return this.tellsOf && this.tellsOf.includes(kind);
  }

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
    this.tellsOf = null;
  }

  private askIn(delayMs: number): void {
    const now = performance.now();
    if (now < this.notBefore) return;
    if (this.asking) {
      this.againIn = Math.min(delayMs, this.againIn ?? delayMs);
      return;
    }
    const at = Math.max(now + delayMs, this.askedAt + INTERVAL_MS);
    if (this.timer && this.timerAt <= at) return;
    if (this.timer) clearTimeout(this.timer);
    this.timerAt = at;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.ask();
    }, at - now);
  }

  private async ask(): Promise<void> {
    const { origin, tell } = this.options;
    const token = this.options.token();
    const kinds = this.options.kinds().join(",");
    // What happens while its kind is turned off isn't told later either.
    if (!token || kinds !== this.askedFor) this.after = null;
    this.askedFor = kinds;
    if (!token || !kinds) return;
    const epoch = this.epoch;
    this.asking = true;
    this.askedAt = performance.now();
    let next: number | null = null;
    try {
      const query = new URLSearchParams({ kinds, ...(this.after ? { after: this.after } : {}) });
      const result = await requestJson(`${origin}/api/desktop/notices?${query}`, { headers: { authorization: `Bearer ${token}` }, timeoutMs: 20_000 });
      if (this.epoch !== epoch) return;
      const answer = result.body as { at?: unknown; notices?: unknown; nextInMs?: unknown; kinds?: unknown } | null;
      if (result.ok && answer && typeof answer.at === "string" && Array.isArray(answer.notices)) {
        this.after = answer.at;
        this.tellsOf = Array.isArray(answer.kinds) ? answer.kinds : [];
        for (const notice of answer.notices.filter(isNotice)) {
          if (this.told.includes(notice.id)) continue;
          this.told = [...this.told, notice.id].slice(-REMEMBERED);
          // What the person turned off while the server answered isn't told.
          if (this.options.kinds().includes(notice.kind)) tell(notice);
        }
        if (typeof answer.nextInMs === "number" && answer.nextInMs >= 0) next = Math.min(answer.nextInMs + 100, 60 * 60_000);
      } else if (result.status === 404) {
        this.notBefore = performance.now() + NOT_THERE_MS;
        this.tellsOf = [];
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
    [notice.id, notice.sessionId, notice.title, notice.body, notice.notificationId ?? "", notice.todoId ?? ""].every((text) => typeof text === "string")
  );
}
