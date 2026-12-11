import type { WebhookIdState } from './webhook-id-state.ts';

/**
 * Where `@VerifyWebhook` keeps the ids of the messages it handles, so a message runs once: a
 * repeat of a handled one is answered without running the handler, one still running answers
 * 409 (`WebhookInProgressError`). It is attached by name (`webhookReceivers.attach`); the memory
 * store (`webhookReceivers.attachMemory()`) serves one pod, several pods share a durable one
 * (`WebhookReceiverRecords` of `@leyyo/webhook-receiver-records`).
 */
export interface WebhookIdStore {
  /** The name of the store, for logs: `memory`, `records:main`. */
  readonly name: string;
  /**
   * Opens the store when the application starts (`WebhookReceiverHost`): finds its backend and
   * checks its tables. A store without it needs nothing.
   */
  open?(): Promise<void>;
  /** Stops the work of the store (a removal of ended ids) when the application drains. */
  stop?(): Promise<void>;
  /**
   * Takes an id for a call, for at most `ttlMs` (then another try may take it, e.g. after the pod
   * died); answers what it found. Atomic: of two calls at once, one gets `claimed`.
   */
  claim(key: string, ttlMs: number): Promise<WebhookIdState>;
  /** Marks a claimed id handled, kept for `keepMs`. */
  complete(key: string, keepMs: number): Promise<void>;
  /** Frees a claimed id after its handler failed, so the next try of the sender runs it. */
  release(key: string): Promise<void>;
}

/** An id of the memory store: running or done, until when. */
interface IdEntry {
  readonly state: 'running' | 'done';
  readonly untilMs: number;
}

/** The most ids a memory store keeps; the oldest go first. */
const MAX_IDS = 100_000;

/** The ids of one pod, in memory, at most `MAX_IDS`. */
class MemoryWebhookIdStoreImpl implements WebhookIdStore {
  readonly name = 'memory';
  private readonly _ids = new Map<string, IdEntry>();

  claim(key: string, ttlMs: number): Promise<WebhookIdState> {
    const now = Date.now();
    const found = this._ids.get(key);
    if (found !== undefined && found.untilMs > now) {
      return Promise.resolve(found.state);
    }
    this._set(key, { state: 'running', untilMs: now + ttlMs });
    return Promise.resolve('claimed');
  }

  complete(key: string, keepMs: number): Promise<void> {
    this._set(key, { state: 'done', untilMs: Date.now() + keepMs });
    return Promise.resolve();
  }

  release(key: string): Promise<void> {
    this._ids.delete(key);
    return Promise.resolve();
  }

  /** Writes an entry as the newest, dropping the oldest over the limit. */
  private _set(key: string, entry: IdEntry): void {
    this._ids.delete(key);
    this._ids.set(key, entry);
    for (const oldest of this._ids.keys()) {
      if (this._ids.size <= MAX_IDS) {
        break;
      }
      this._ids.delete(oldest);
    }
  }
}

/**
 * A new memory store of webhook ids, for one pod: what `webhookReceivers.attachMemory()` attaches,
 * and for tests. It keeps at most 100,000 ids, the oldest dropped first.
 */
export function memoryWebhookIdStore(): WebhookIdStore {
  return new MemoryWebhookIdStoreImpl();
}
