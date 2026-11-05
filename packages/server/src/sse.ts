/**
 * SSE hub (design.md §5.5, architecture.md §4). The ingest worker reports every commit
 * (coalesced, `notify()`); the hub then reads the new change_log entries once — never polling
 * on a timer of its own beyond the heartbeat's catch-up — folds them per session into one small
 * `change` event whose id is the highest change_log seq, and writes it to every client.
 *
 * Reconnects resume from `Last-Event-ID`: the missed entries are replayed the same way, or a
 * `resync` is sent when the log no longer reaches back that far (trimmed, or a different
 * database). Ingest progress is pushed as `progress` events (no id). A comment line every
 * `heartbeatMs` keeps proxies and the browser from timing the stream out; it also catches up
 * on writes that do not notify (a file marked missing, a rebuild).
 */
import type {
  Change,
  ChangeKind,
  SessionId,
  StreamChange,
  StreamResync,
  StreamSessionChange,
} from '@agent-observer/model';
import type { QueryRepository } from '@agent-observer/storage';

export type StreamFrame =
  | { event: 'change'; id: number; data: StreamChange }
  | { event: 'resync'; id: number; data: StreamResync }
  | { event: 'progress'; data: unknown }
  | { event: 'ping' };

export interface EventHubOptions {
  query: Pick<QueryRepository, 'changesSince' | 'lastChangeSeq'>;
  /** Commits arriving within this window share one read and one event. Default 50 ms. */
  coalesceMs?: number;
  /** Heartbeat (and catch-up) interval. Default 15 s. */
  heartbeatMs?: number;
  /** A fold touching more sessions than this is sent as `resync` instead. Default 200. */
  maxSessionsPerEvent?: number;
  /** Concurrent clients; `subscribe` refuses more (the route answers 503). Default 32. */
  maxClients?: number;
  onError?: (message: string) => void;
}

interface Client {
  /** Highest change_log seq this client has been sent. */
  cursor: number;
  send(frame: StreamFrame): void;
}

/** change_log reads are paged by the store; keep reading while pages are full. */
const PAGE = 5000;
/** A reconnect further behind than this gets `resync` instead of paging through the gap. */
const MAX_REPLAY = 20_000;

/** Folds change_log entries into per-session changes (kinds, touched turns). */
export function foldChanges(changes: readonly Change[]): StreamSessionChange[] {
  const by = new Map<string, { revision: number; kinds: Set<ChangeKind>; turns: Set<number> }>();
  for (const c of changes) {
    let e = by.get(c.sessionId);
    if (!e) {
      e = { revision: c.revision, kinds: new Set(), turns: new Set() };
      by.set(c.sessionId, e);
    }
    e.revision = Math.max(e.revision, c.revision);
    e.kinds.add(c.kind);
    const seq = (c.payload as { seq?: unknown } | null)?.seq;
    if (c.kind === 'turn' && typeof seq === 'number') e.turns.add(seq);
  }
  return [...by.entries()].map(([id, e]) => ({
    id: id as SessionId,
    revision: e.revision,
    kinds: [...e.kinds].sort(),
    ...(e.turns.size > 0 ? { turns: [...e.turns].sort((a, b) => a - b) } : {}),
  }));
}

export class EventHub {
  readonly #opts: EventHubOptions;
  readonly #clients = new Set<Client>();
  /** Highest seq read from the log. */
  #head = 0;
  #ready: Promise<void>;
  /** Serialises log reads (flushes and resumes). */
  #lock: Promise<unknown> = Promise.resolve();
  #flushTimer: NodeJS.Timeout | undefined;
  #heartbeat: NodeJS.Timeout | undefined;
  #progressTimer: NodeJS.Timeout | undefined;
  #progress: unknown;
  #closed = false;
  /** Subscriptions in progress (counted against `maxClients`). */
  #pending = 0;
  #closeWaiters: (() => void)[] = [];

  /** Resolves when the hub closes (streams end then). */
  whenClosed(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    return new Promise((resolve) => this.#closeWaiters.push(resolve));
  }

  constructor(opts: EventHubOptions) {
    this.#opts = opts;
    this.#ready = opts.query.lastChangeSeq().then(
      (s) => {
        this.#head = s;
      },
      (e: unknown) => this.#opts.onError?.(`sse: ${String(e)}`),
    );
    this.#heartbeat = setInterval(() => {
      for (const c of this.#clients) c.send({ event: 'ping' });
      this.notify();
    }, opts.heartbeatMs ?? 15_000);
    this.#heartbeat.unref();
  }

  get clients(): number {
    return this.#clients.size;
  }

  /** Highest change_log seq read (the id a `resync` carries). */
  get head(): number {
    return this.#head;
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.#lock.then(fn, fn);
    this.#lock = p.catch(() => undefined);
    return p;
  }

  /** A commit happened (or might have): read and broadcast the new entries shortly. */
  notify(): void {
    if (this.#closed || this.#flushTimer) return;
    this.#flushTimer = setTimeout(() => {
      this.#flushTimer = undefined;
      this.#serial(() => this.#flush()).catch((e: unknown) =>
        this.#opts.onError?.(`sse: ${String(e)}`),
      );
    }, this.#opts.coalesceMs ?? 50);
    this.#flushTimer.unref();
  }

  /** Ingest progress; at most four events a second. */
  progress(p: unknown): void {
    this.#progress = p;
    if (this.#progressTimer || this.#closed) return;
    this.#progressTimer = setTimeout(() => {
      this.#progressTimer = undefined;
      for (const c of this.#clients) c.send({ event: 'progress', data: this.#progress });
    }, 250);
    this.#progressTimer.unref();
  }

  /** Entries after `from`, all pages; `'resync'` when the log no longer reaches back. */
  async #read(from: number): Promise<Change[] | 'resync'> {
    const out: Change[] = [];
    let at = from;
    for (;;) {
      const page = await this.#opts.query.changesSince(at);
      if (page === 'resync') return 'resync';
      out.push(...page);
      const last = page.at(-1);
      if (page.length < PAGE || !last) return out;
      at = last.seq;
    }
  }

  /** Sends `changes` after the client's cursor as one event (or a resync when too many). */
  #deliver(c: Client, changes: readonly Change[], head: number): void {
    const mine = changes.filter((x) => x.seq > c.cursor);
    const last = mine.at(-1);
    if (!last) return;
    const sessions = foldChanges(mine);
    if (sessions.length > (this.#opts.maxSessionsPerEvent ?? 200)) {
      c.send({ event: 'resync', id: head, data: { seq: head } });
    } else {
      c.send({ event: 'change', id: last.seq, data: { seq: last.seq, sessions } });
    }
    c.cursor = Math.max(c.cursor, last.seq);
  }

  async #flush(): Promise<void> {
    await this.#ready;
    if (this.#closed) return;
    const got = await this.#read(this.#head);
    if (got === 'resync') {
      // Fell behind the trimmed log (or the database changed): everyone reloads.
      const head = await this.#opts.query.lastChangeSeq();
      this.#head = head;
      for (const c of this.#clients) {
        c.send({ event: 'resync', id: head, data: { seq: head } });
        c.cursor = head;
      }
      return;
    }
    const last = got.at(-1);
    if (!last) return;
    this.#head = last.seq;
    for (const c of this.#clients) this.#deliver(c, got, last.seq);
  }

  /**
   * Registers a client. With `lastEventId` (a reconnect) the entries it missed are sent first,
   * or a `resync`; without, it starts at the current end of the log. Returns the unsubscribe.
   */
  async subscribe(
    lastEventId: number | null,
    send: (frame: StreamFrame) => void,
  ): Promise<(() => void) | null> {
    await this.#ready;
    const client: Client = { cursor: 0, send };
    const max = this.#opts.maxClients ?? 32;
    // Reserved before the first await of the serial block, so concurrent subscribers count.
    if (this.#closed || this.#clients.size + this.#pending >= max) return null;
    this.#pending++;
    try {
      await this.#serial(async () => {
        const head = this.#head;
        // Set here, after any flush queued before us: nothing between is missed.
        client.cursor = head;
        if (lastEventId === null || lastEventId === head) {
          this.#clients.add(client);
          return;
        }
        const got =
          lastEventId > head || head - lastEventId > MAX_REPLAY
            ? 'resync'
            : await this.#read(lastEventId);
        if (got === 'resync') {
          send({ event: 'resync', id: head, data: { seq: head } });
          client.cursor = head;
        } else {
          client.cursor = lastEventId;
          // Only up to what the hub has read: later entries come with the next flush.
          this.#deliver(
            client,
            got.filter((x) => x.seq <= head),
            head,
          );
          client.cursor = head;
        }
        this.#clients.add(client);
      });
    } finally {
      this.#pending--;
    }
    if (this.#progress !== undefined) send({ event: 'progress', data: this.#progress });
    return () => {
      this.#clients.delete(client);
    };
  }

  close(): void {
    this.#closed = true;
    if (this.#heartbeat) clearInterval(this.#heartbeat);
    if (this.#flushTimer) clearTimeout(this.#flushTimer);
    if (this.#progressTimer) clearTimeout(this.#progressTimer);
    this.#clients.clear();
    for (const w of this.#closeWaiters.splice(0)) w();
  }
}
