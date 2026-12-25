import { DeveloperError, logger } from '@leyyo/core';
import { RecordCollection, RecordConflictError, type StoreValue } from '@leyyo/record';
import type { WebhookIdState, WebhookIdStore } from '@leyyo/webhook-receiver';

/** The namespace of the collection: the table is `{prefix}webhook_receiver_ids`. */
export const WEBHOOK_RECEIVER_RECORDS_NAMESPACE = 'webhook';
/** The name of the collection in its namespace. */
export const WEBHOOK_RECEIVER_RECORDS_NAME = 'receiver_ids';

/** A webhook id as the collection keeps it: running or done, and until when. */
export interface WebhookIdRecordBody extends StoreValue {
  /** `running` while a call handles it, `done` once handled. */
  readonly state: 'running' | 'done';
  /** When the id is free again, in milliseconds since the epoch by the store's clock; the TTL. */
  readonly expiresAt: number;
  /** The call that holds a `running` id. */
  readonly token?: string;
}

/** Options of the records store of webhook ids (`WebhookReceiverRecords.configure`). */
export interface RecordsWebhookIdStoreOptions {
  /** The record store the ids live in, by name; `main` when left out. */
  readonly store?: string;
  /**
   * How often the opened store removes the ended ids (`expire`), in milliseconds; 10 minutes by
   * default. An ended id reads as absent at once, so this only frees space.
   */
  readonly expireEveryMs?: number;
  /**
   * How long the offset to the store's clock is used before it is read again, in milliseconds
   * (`clockRefreshMs` of the collection); 10 s by default, `0` reads the store's clock every time.
   */
  readonly clockRefreshMs?: number;
}

/**
 * The durable store of webhook ids on the system records of `@leyyo/record`: the collection
 * `webhook.receiver_ids` (`leyyo_webhook_receiver_ids`) on any record store, shared by every pod.
 */
export interface RecordsWebhookIdStore extends WebhookIdStore {
  /** The record collection, for a schema plan or a look at the records. */
  readonly records: RecordCollection<WebhookIdRecordBody>;
  /**
   * Finds the record store, checks it has a clock and `expire`, makes the table in development and
   * test and checks that it exists (`start()` of the record layer), then removes the ended ids
   * every `expireEveryMs`. `WebhookReceiverHost` calls it in the start; opening twice opens once.
   * @throws {DeveloperError} `leyyo.record.missing-collection`,
   * `leyyo.record.store.not-found`, `leyyo.record.store.no-capability`.
   */
  open(): Promise<void>;
  /** Stops removing the ended ids and waits for a removal that runs. */
  stop(): Promise<void>;
  /** Removes the ended ids now; how many went (`-1` when the store does not say). */
  expire(): Promise<number>;
}

const DEFAULT_EXPIRE_EVERY_MS = 600_000;
const log = logger.named('leyyo.webhook.receiver.records');

/** The store of webhook ids on a record collection. */
class RecordsWebhookIdStoreImpl implements RecordsWebhookIdStore {
  readonly name: string;
  readonly records: RecordCollection<WebhookIdRecordBody>;
  private readonly _expireEveryMs: number;
  private _timer: ReturnType<typeof setInterval> | undefined;
  private _running: Promise<unknown> | undefined;

  constructor(options: RecordsWebhookIdStoreOptions) {
    const store = options.store ?? 'main';
    this._expireEveryMs = options.expireEveryMs ?? DEFAULT_EXPIRE_EVERY_MS;
    if (!Number.isSafeInteger(this._expireEveryMs) || this._expireEveryMs < 1) {
      throw new DeveloperError(
        'leyyo.webhook.receiver.records.invalid-number',
        `expireEveryMs of the records store of webhook ids is a whole number of at least 1: ${String(this._expireEveryMs)}`,
        {
          name: 'expireEveryMs',
          value: this._expireEveryMs,
          hint: 'It is how often the ended ids are removed, in milliseconds.',
          fix: 'Leave it out for 10 minutes, or give e.g. { expireEveryMs: 300_000 }.',
        },
      );
    }
    this.name = `records:${store}`;
    this.records = RecordCollection.define<WebhookIdRecordBody>({
      namespace: WEBHOOK_RECEIVER_RECORDS_NAMESPACE,
      name: WEBHOOK_RECEIVER_RECORDS_NAME,
      store,
      // Other pods must see an id at once, and a rollback of the caller must not forget it.
      shouldJoinTransaction: false,
      ttl: 'expiresAt',
      ...(options.clockRefreshMs === undefined ? {} : { clockRefreshMs: options.clockRefreshMs }),
    });
  }

  async claim(key: string, ttlMs: number, token?: string): Promise<WebhookIdState> {
    const body: WebhookIdRecordBody = {
      state: 'running',
      expiresAt: (await this.records.now()) + ttlMs,
      ...(token === undefined ? {} : { token }),
    };
    // An ended id is removed first, so of two calls at once one inserts; the other reads its state.
    const done = await this.records.insertIfAbsent(key, body);
    return done.isInserted ? 'claimed' : done.record.value.state;
  }

  async complete(key: string, keepMs: number): Promise<void> {
    const expiresAt = (await this.records.now()) + keepMs;
    await this.records.upsert(key, { state: 'done', expiresAt });
  }

  async release(key: string, token?: string): Promise<void> {
    try {
      if (token === undefined) {
        await this.records.remove(key);
        return;
      }
      const held = await this.records.get(key);
      if (held?.value.token === token) {
        await this.records.remove(key, held.revision);
      }
    } catch (e) {
      // Gone already (ended and removed), or another call's by now: nothing of this one to free.
      if (!(e instanceof RecordConflictError)) {
        throw e;
      }
    }
  }

  async open(): Promise<void> {
    await this.records.start();
    if (this._timer !== undefined) {
      return;
    }
    this._timer = setInterval(() => {
      this._expireInLoop();
    }, this._expireEveryMs);
    this._timer.unref();
  }

  async stop(): Promise<void> {
    if (this._timer !== undefined) {
      clearInterval(this._timer);
      this._timer = undefined;
    }
    await this._running;
  }

  expire(): Promise<number> {
    return this.records.expire();
  }

  /** One removal of the loop; one at a time, a failure logged. */
  private _expireInLoop(): void {
    if (this._running !== undefined) {
      return;
    }
    this._running = this.expire()
      .catch((e: unknown) => {
        log.warn('the ended webhook ids could not be removed', e, { store: this.name });
      })
      .finally(() => {
        this._running = undefined;
      });
  }
}

/**
 * A new store of webhook ids on the system records of a record store; `WebhookReceiverRecords`
 * makes it, tests call it directly. Its table is made by the step `records.webhook.{store}` of
 * `leyyo run core.schema` (in development and test by the start).
 * @throws {DeveloperError} `leyyo.webhook.receiver.records.invalid-number` for an
 * `expireEveryMs` below 1.
 */
export function recordsWebhookIdStore(
  options: RecordsWebhookIdStoreOptions = {},
): RecordsWebhookIdStore {
  return new RecordsWebhookIdStoreImpl(options);
}
