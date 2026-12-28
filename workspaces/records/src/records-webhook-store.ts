import { config, logger } from '@leyyo/core';
import {
  RECORD_MAX_LIMIT,
  RecordCollection,
  RecordConflictError,
  type StoreCondition,
  type StoreOrder,
  type StoreValue,
  type SystemRecord,
} from '@leyyo/record';
import {
  WebhookSchemaConfig,
  type ClaimDueOptions,
  type DeliveryFilter,
  type DeliveryUpdate,
  type EndpointCondition,
  type EndpointPatch,
  type PageRequest,
  type StorePage,
  type WebhookAttemptRecord,
  type WebhookDeliveryRecord,
  type WebhookEndpointRecord,
  type WebhookMessageRecord,
  type WebhookStore,
} from '@leyyo/webhook';
import { FQN } from './leyyo/namespace.ts';

/** The namespace of the collections: the tables are `{prefix}webhook_endpoints` and so on. */
export const WEBHOOK_RECORDS_NAMESPACE = 'webhook';

/** Options of the records webhook store (`WebhookRecords.configure`). */
export interface RecordsWebhookStoreOptions {
  /** The record store the records live in, by name; `main` when left out. */
  readonly store?: string;
  /**
   * How long the offset to the store's clock is used before it is read again, in milliseconds
   * (`clockRefreshMs` of the collections); 10 s by default, `0` reads the store's clock every time.
   */
  readonly clockRefreshMs?: number;
}

/**
 * The store of webhooks on the system records of `@leyyo/record`: the collections
 * `webhook.endpoints`, `webhook.messages`, `webhook.deliveries` and `webhook.attempts`
 * (`leyyo_webhook_*`) on any record store.
 */
export interface RecordsWebhookStore extends WebhookStore {
  /** The collection of the endpoints, one record per endpoint id. */
  readonly endpoints: RecordCollection;
  /** The collection of the messages, one record per message id. */
  readonly messages: RecordCollection;
  /** The collection of the deliveries, one record per delivery id, claimed with a lease. */
  readonly deliveries: RecordCollection;
  /** The collection of the attempts, one record per try. */
  readonly attempts: RecordCollection;
  /** What the schema step `webhook` makes: the four collections and their indexes. */
  planSchema(): Promise<readonly string[]>;
  /**
   * Creates the collections and their indexes unless they exist (`ensure()` of the record layer):
   * the schema step `webhook` (the step `records.webhook.{store}` of the record layer does it too),
   * never on every connect.
   */
  applySchema(): Promise<void>;
  /** The store's clock (`now()` of the record layer). */
  now(): Promise<Date>;
}

/**
 * A delivery as a record: the delivery without `claimedUntil`, with `dueAt`, its `nextAt` in
 * milliseconds while it may be claimed (`pending`, `failed`), missing otherwise, and `claimUntil`,
 * the end of its claim in milliseconds. `claimedBy` is the claim's token. A done one has `doneMs`,
 * its `doneAt` in milliseconds, which `pruneMessages` removes it by.
 */
const CLAIMS = { due: 'dueAt', token: 'claimedBy', until: 'claimUntil' } as const;

/** How often a change that lost a race (a moved revision) reads the record again. */
const TRIES = 5;

/** How many held deliveries are made due, or old messages removed, at a time. */
const RELEASES = 20;

/** How many old messages a prune looks at together. */
const PRUNE_PAGE = 100;

/** A record whose fields the store writes. */
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** What a change of one record does with what it read. */
type Change<T> = { readonly write: StoreValue; readonly result: T } | { readonly result: T };

const log = logger.named(FQN.of('RecordsWebhookStore'));

/** A value without `undefined` fields, as a record body. */
const bodyOf = (value: object): StoreValue => JSON.parse(JSON.stringify(value)) as StoreValue;

/** The message without the mark of its write. */
const messageOf = (value: StoreValue): WebhookMessageRecord => {
  const copy: StoreValue = { ...value };
  delete copy['isWriting'];
  return copy as unknown as WebhookMessageRecord;
};

/** The delivery without its claim and without the mark of a held one. */
const unclaimed = (record: WebhookDeliveryRecord): Mutable<WebhookDeliveryRecord> => {
  const copy: Mutable<WebhookDeliveryRecord> = { ...record };
  delete copy.claimedBy;
  delete copy.claimedUntil;
  delete copy.heldUntil;
  return copy;
};

/** The delivery as a record: with `dueAt` and `claimUntil` in milliseconds, without `claimedUntil`. */
const deliveryBody = (record: WebhookDeliveryRecord): StoreValue => {
  const { claimedUntil, ...rest } = record;
  const isDue = record.status === 'pending' || record.status === 'failed';
  return bodyOf({
    ...rest,
    ...(isDue && record.nextAt !== undefined ? { dueAt: Date.parse(record.nextAt) } : {}),
    ...(record.doneAt === undefined ? {} : { doneMs: Date.parse(record.doneAt) }),
    ...(claimedUntil === undefined ? {} : { claimUntil: Date.parse(claimedUntil) }),
  });
};

/** The delivery of a record: `claimedUntil` back as ISO 8601, without the times in milliseconds. */
const deliveryOf = (value: StoreValue): WebhookDeliveryRecord => {
  const copy: StoreValue = { ...value };
  const until = copy['claimUntil'];
  delete copy['dueAt'];
  delete copy['claimUntil'];
  delete copy['doneMs'];
  if (typeof until === 'number' && typeof copy['claimedBy'] === 'string') {
    copy['claimedUntil'] = new Date(until).toISOString();
  } else {
    delete copy['claimedBy'];
  }
  return copy as unknown as WebhookDeliveryRecord;
};

/**
 * Every change is a write at the revision read, so of many writers one wins; a message is written
 * before its deliveries, hidden while they are written, so no family needs a transaction.
 */
class RecordsWebhookStoreImpl implements RecordsWebhookStore {
  readonly name: string;
  readonly endpoints: RecordCollection;
  readonly messages: RecordCollection;
  readonly deliveries: RecordCollection;
  readonly attempts: RecordCollection;

  constructor(options: RecordsWebhookStoreOptions) {
    const store = options.store ?? 'main';
    this.name = `records:${store}`;
    const base = {
      namespace: WEBHOOK_RECORDS_NAMESPACE,
      store,
      // WEBHOOK_SCHEMA_ON_START, else SCHEMA_ON_START, decides whether the start makes them.
      schemaOnStart: () => config.get(WebhookSchemaConfig).onStart,
      ...(options.clockRefreshMs === undefined ? {} : { clockRefreshMs: options.clockRefreshMs }),
    };
    this.endpoints = RecordCollection.define({
      ...base,
      name: 'endpoints',
      indexes: [{ name: 'owner', fields: ['owner', 'createdAt', 'id'] }],
    });
    this.messages = RecordCollection.define({
      ...base,
      name: 'messages',
      indexes: [{ name: 'created', fields: ['createdAt', 'id'] }],
    });
    this.deliveries = RecordCollection.define({
      ...base,
      name: 'deliveries',
      claims: CLAIMS,
      indexes: [
        { name: 'owner', fields: ['owner', 'createdAt', 'id'] },
        { name: 'endpoint', fields: ['endpointId', 'createdAt', 'id'] },
        { name: 'message', fields: ['messageId'] },
        { name: 'status', fields: ['status', 'createdAt', 'id'] },
        { name: 'done', fields: ['doneMs'] },
      ],
    });
    this.attempts = RecordCollection.define({
      ...base,
      name: 'attempts',
      indexes: [
        { name: 'delivery', fields: ['deliveryId', 'attempt'] },
        { name: 'at', fields: ['atMs'] },
      ],
    });
  }

  /**
   * Finds the record store and checks that it gives the clock, `claimDue` (the deliveries) and
   * `expire` (the attempts and the done deliveries). `start()` of each collection makes it where `WEBHOOK_SCHEMA_ON_START`,
   * else `SCHEMA_ON_START`, says so (development and test) and checks that it and its indexes
   * exist, so in staging and production the start stops until `leyyo run core.schema` made them.
   * @throws {DeveloperError} `leyyo.record.missing-collection`,
   * `leyyo.record.store.not-found`, `leyyo.record.store.no-capability`.
   */
  async open(): Promise<void> {
    for (const records of this._all()) {
      await records.start();
    }
    this.attempts.store.need('expire');
  }

  planSchema(): Promise<readonly string[]> {
    const plan = (records: RecordCollection, indexes: readonly string[]): string =>
      [`collection ${records.table}`, ...indexes.map((i) => `index ix_${records.table}_${i}`)].join(
        ', ',
      );
    return Promise.resolve([
      plan(this.endpoints, ['owner (owner, createdAt, id)']),
      plan(this.messages, ['created (createdAt, id)']),
      plan(this.deliveries, [
        'owner (owner, createdAt, id)',
        'endpoint (endpointId, createdAt, id)',
        'message (messageId)',
        'status (status, createdAt, id)',
        'done (doneMs)',
        'due (dueAt)',
      ]),
      plan(this.attempts, ['delivery (deliveryId, attempt)', 'at (atMs)']),
    ]);
  }

  async applySchema(): Promise<void> {
    for (const records of this._all()) {
      await records.ensure();
    }
  }

  async now(): Promise<Date> {
    return new Date(await this.deliveries.now());
  }

  async addEndpoint(record: WebhookEndpointRecord): Promise<void> {
    await this._add(this.endpoints, record.id, bodyOf(record));
  }

  async findEndpoint(id: string): Promise<WebhookEndpointRecord | undefined> {
    const found = await this.endpoints.get(id);
    return found === undefined ? undefined : (found.value as unknown as WebhookEndpointRecord);
  }

  updateEndpoint(
    id: string,
    patch: EndpointPatch,
    only: EndpointCondition = {},
  ): Promise<WebhookEndpointRecord | undefined> {
    return this._change<WebhookEndpointRecord | undefined>(
      this.endpoints,
      id,
      undefined,
      (found) => {
        const next = new Map<string, unknown>(Object.entries(found.value));
        if (Object.entries(only).some(([key, value]) => (next.get(key) ?? null) !== value)) {
          return { result: found.value as unknown as WebhookEndpointRecord };
        }
        for (const [key, value] of Object.entries(patch)) {
          if (value === null) {
            next.delete(key);
          } else if (value !== undefined) {
            next.set(key, value);
          }
        }
        const written = bodyOf(Object.fromEntries(next));
        return { write: written, result: written as unknown as WebhookEndpointRecord };
      },
    );
  }

  async removeEndpoint(id: string): Promise<boolean> {
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const found = await this.endpoints.get(id);
      if (found === undefined) {
        return false;
      }
      try {
        await this.endpoints.remove(id, found.revision);
        return true;
      } catch (e) {
        if (!(e instanceof RecordConflictError)) {
          throw e;
        }
      }
    }
    return (await this.endpoints.get(id)) === undefined;
  }

  async listEndpoints(owner: string, page: PageRequest): Promise<StorePage<WebhookEndpointRecord>> {
    const where: StoreCondition[] = [{ path: 'owner', op: 'eq', values: [owner] }];
    const found = await this._page(this.endpoints, where, 'asc', page);
    return { items: found.items as unknown as WebhookEndpointRecord[], total: found.total };
  }

  /** Every endpoint of the owner that is not disabled; the status has no index, so it is read here. */
  async endpointsOf(owner: string): Promise<readonly WebhookEndpointRecord[]> {
    const found = await this._every(
      this.endpoints,
      [{ path: 'owner', op: 'eq', values: [owner] }],
      [
        { path: 'owner', direction: 'asc' },
        { path: 'createdAt', direction: 'asc' },
      ],
    );
    return found
      .map((i) => i as unknown as WebhookEndpointRecord)
      .filter((i) => i.status !== 'disabled');
  }

  /**
   * Writes the message first, marked `isWriting`, then its deliveries, then clears the mark;
   * `findMessage` does not see a marked message, and the sender puts back the deliveries of a
   * message it cannot find while they are young. The message's insert decides between two emits
   * with a key: the one that lost writes nothing, unless the message is still marked; then it
   * writes the deliveries that are missing (their ids derive from the message and the endpoint, an
   * existing one is left) and clears the mark, so a keyed emit finishes one that stopped halfway.
   */
  async addMessage(
    message: WebhookMessageRecord,
    deliveries: readonly WebhookDeliveryRecord[],
  ): Promise<'added' | 'kept'> {
    const done = await this.messages.insertIfAbsent(
      message.id,
      bodyOf({ ...message, isWriting: true }),
    );
    if (!done.isInserted) {
      if (done.record.value['isWriting'] === true) {
        await this._finishMessage(message.id, deliveries);
      }
      return 'kept';
    }
    await this._finishMessage(message.id, deliveries);
    return 'added';
  }

  async findMessage(id: string): Promise<WebhookMessageRecord | undefined> {
    const found = await this.messages.get(id);
    return found === undefined || found.value['isWriting'] === true
      ? undefined
      : messageOf(found.value);
  }

  async addDelivery(record: WebhookDeliveryRecord): Promise<void> {
    await this._add(this.deliveries, record.id, deliveryBody(record));
  }

  async findDelivery(id: string): Promise<WebhookDeliveryRecord | undefined> {
    const found = await this.deliveries.get(id);
    return found === undefined ? undefined : deliveryOf(found.value);
  }

  /**
   * Claims the due deliveries with the claim of the record layer (natively `FOR UPDATE SKIP
   * LOCKED` where the store has it, else a loop by revision): only `pending` and `failed` ones carry
   * a due time, so the claim needs no other condition. It runs at the round's time, which the
   * sender takes from the store's clock (`now()`); the owner is the claim's token.
   */
  async claimDue(options: ClaimDueOptions): Promise<readonly WebhookDeliveryRecord[]> {
    const limit = Math.min(RECORD_MAX_LIMIT, Math.floor(options.limit));
    if (limit < 1) {
      return [];
    }
    const now = options.now.getTime();
    const claimed = await this.deliveries.claimDue({
      limit,
      leaseMs: options.until.getTime() - now,
      token: options.owner,
      now,
    });
    return claimed
      .map((r) => deliveryOf(r.value))
      .sort(
        (a, b) =>
          Date.parse(a.nextAt ?? '') - Date.parse(b.nextAt ?? '') || a.id.localeCompare(b.id),
      );
  }

  async postpone(
    id: string,
    owner: string,
    nextAt: Date,
    options: { readonly isHeld?: boolean } = {},
  ): Promise<void> {
    const due = nextAt.toISOString();
    await this._change<undefined>(this.deliveries, id, undefined, (found) => {
      const record = deliveryOf(found.value);
      return record.claimedBy === owner
        ? {
            write: deliveryBody({
              ...unclaimed(record),
              nextAt: due,
              ...(options.isHeld === true ? { heldUntil: due } : {}),
            }),
            result: undefined,
          }
        : { result: undefined };
    });
  }

  async releaseHeld(endpointId: string, now: Date): Promise<void> {
    const ids: string[] = [];
    for (const status of ['pending', 'failed']) {
      const waiting = await this._every(
        this.deliveries,
        [
          { path: 'endpointId', op: 'eq', values: [endpointId] },
          { path: 'status', op: 'eq', values: [status] },
        ],
        [
          { path: 'createdAt', direction: 'asc' },
          { path: 'id', direction: 'asc' },
        ],
      );
      ids.push(
        ...waiting.map(deliveryOf).flatMap((d) => (d.heldUntil === undefined ? [] : [d.id])),
      );
    }
    for (let index = 0; index < ids.length; index += RELEASES) {
      await Promise.all(ids.slice(index, index + RELEASES).map((id) => this._release(id, now)));
    }
  }

  async finishTry(
    id: string,
    owner: string,
    update: DeliveryUpdate,
    attempt: WebhookAttemptRecord,
  ): Promise<boolean> {
    const isWritten = await this._change<boolean>(this.deliveries, id, false, (found) => {
      const record = deliveryOf(found.value);
      if (record.claimedBy !== owner) {
        return { result: false };
      }
      const next: Mutable<WebhookDeliveryRecord> = unclaimed(record);
      delete next.nextAt;
      delete next.lastStatus;
      delete next.lastError;
      delete next.doneAt;
      return { write: deliveryBody({ ...next, ...update }), result: true };
    });
    if (isWritten) {
      try {
        await this.attempts.insertIfAbsent(
          `${attempt.deliveryId}:${String(attempt.attempt)}:${attempt.at}`,
          bodyOf({ ...attempt, atMs: Date.parse(attempt.at) }),
        );
      } catch (e) {
        // The try is written: an error now would lose the endpoint's health and the dead event.
        log.warn('the attempt of a webhook delivery could not be written', e, {
          deliveryId: attempt.deliveryId,
          attempt: attempt.attempt,
        });
      }
    }
    return isWritten;
  }

  async listDeliveries(
    filter: DeliveryFilter,
    page: PageRequest,
  ): Promise<StorePage<WebhookDeliveryRecord>> {
    const where: StoreCondition[] = [];
    for (const [path, value] of [
      ['owner', filter.owner],
      ['endpointId', filter.endpointId],
      ['messageId', filter.messageId],
      ['status', filter.status],
    ] as const) {
      if (value !== undefined) {
        where.push({ path, op: 'eq', values: [value] });
      }
    }
    const found = await this._page(this.deliveries, where, 'desc', page);
    return { items: found.items.map(deliveryOf), total: found.total };
  }

  async listAttempts(deliveryId: string): Promise<readonly WebhookAttemptRecord[]> {
    const found = await this._every(
      this.attempts,
      [{ path: 'deliveryId', op: 'eq', values: [deliveryId] }],
      [
        { path: 'attempt', direction: 'asc' },
        { path: 'atMs', direction: 'asc' },
      ],
    );
    return found.map((i) => {
      const copy: StoreValue = { ...i };
      delete copy['atMs'];
      return copy as unknown as WebhookAttemptRecord;
    });
  }

  /**
   * Removes the attempts made before `before` with the expiry of the record layer (one `DELETE`
   * where the store has it, else a sweep by revision) on their time in milliseconds. The cutoff is
   * the sender's, from the store's clock (`now()`) less `attemptTtlMs`.
   */
  async pruneAttempts(before: Date): Promise<number> {
    const removed = await this.attempts.expire({ field: 'atMs', now: before.getTime() - 1 });
    return Math.max(0, removed);
  }

  /**
   * Removes the done deliveries with the expiry of the record layer on `doneMs`, then walks the
   * messages made before `before`, the oldest first, and removes those no delivery names. The ones
   * a waiting delivery holds are passed over, so they never stop the walk.
   */
  async pruneMessages(before: Date, limit: number): Promise<number> {
    await this.deliveries.expire({ field: 'doneMs', now: before.getTime() - 1 });
    let removed = 0;
    let passed = 0;
    while (removed < limit) {
      const size = Math.min(PRUNE_PAGE, limit - removed);
      const page = await this.messages.find({
        where: [{ path: 'createdAt', op: 'lt', values: [before.toISOString()] }],
        orderBy: [
          { path: 'createdAt', direction: 'asc' },
          { path: 'id', direction: 'asc' },
        ],
        limit: size,
        offset: passed,
      });
      let gone = 0;
      for (let index = 0; index < page.length; index += RELEASES) {
        const done = await Promise.all(
          page.slice(index, index + RELEASES).map((m) => this._pruneMessage(m)),
        );
        gone += done.filter(Boolean).length;
      }
      removed += gone;
      passed += page.length - gone;
      if (page.length < size) {
        break;
      }
    }
    return removed;
  }

  /** Removes a message unless a delivery names it or another pod removed or changed it. */
  private async _pruneMessage(message: SystemRecord): Promise<boolean> {
    if (
      (await this.deliveries.count([{ path: 'messageId', op: 'eq', values: [message.key] }])) > 0
    ) {
      return false;
    }
    try {
      await this.messages.remove(message.key, message.revision);
      return true;
    } catch (e) {
      if (e instanceof RecordConflictError) {
        return false;
      }
      throw e;
    }
  }

  private _all(): readonly RecordCollection[] {
    return [this.endpoints, this.messages, this.deliveries, this.attempts];
  }

  /**
   * A page of a list, by `createdAt` (then by id), and its total, with the offset and the count of
   * the record layer on the collection's indexes (the records have no TTL, so none is hidden).
   */
  private async _page(
    records: RecordCollection,
    where: readonly StoreCondition[],
    direction: 'asc' | 'desc',
    page: PageRequest,
  ): Promise<StorePage<StoreValue>> {
    const found = await records.find({
      where,
      orderBy: [
        { path: 'createdAt', direction },
        { path: 'id', direction: 'asc' },
      ],
      limit: page.limit,
      offset: page.offset,
    });
    return { items: found.map((i) => i.value), total: await records.count(where) };
  }

  /** Every record that matches, `RECORD_MAX_LIMIT` at a time, in the order given. */
  private async _every(
    records: RecordCollection,
    where: readonly StoreCondition[],
    orderBy: readonly StoreOrder[],
  ): Promise<StoreValue[]> {
    const items: StoreValue[] = [];
    for (let offset = 0; ; offset += RECORD_MAX_LIMIT) {
      const page = await records.find({ where, orderBy, limit: RECORD_MAX_LIMIT, offset });
      items.push(...page.map((i) => i.value));
      if (page.length < RECORD_MAX_LIMIT) {
        return items;
      }
    }
  }

  /**
   * Inserts a record of a new id.
   * @throws {RecordConflictError} When a record of the id is there.
   */
  private async _add(records: RecordCollection, id: string, value: StoreValue): Promise<void> {
    if (!(await records.insertIfAbsent(id, value)).isInserted) {
      throw new RecordConflictError({ key: id, collection: records.table });
    }
  }

  /** Makes a delivery due now unless a sender took it, or its mark, meanwhile. */
  private _release(id: string, now: Date): Promise<undefined> {
    return this._change<undefined>(this.deliveries, id, undefined, (found) => {
      const record: Mutable<WebhookDeliveryRecord> = deliveryOf(found.value);
      if (record.heldUntil === undefined) {
        return { result: undefined };
      }
      delete record.heldUntil;
      return {
        write: deliveryBody({ ...record, nextAt: now.toISOString() }),
        result: undefined,
      };
    });
  }

  /** Writes the deliveries of a marked message that are missing, then clears its mark. */
  private async _finishMessage(
    id: string,
    deliveries: readonly WebhookDeliveryRecord[],
  ): Promise<void> {
    for (const delivery of deliveries) {
      await this.deliveries.insertIfAbsent(delivery.id, deliveryBody(delivery));
    }
    await this._change<undefined>(this.messages, id, undefined, (found) =>
      found.value['isWriting'] === true
        ? { write: bodyOf(messageOf(found.value)), result: undefined }
        : { result: undefined },
    );
  }

  /**
   * Reads the record, decides with `decide` and writes it at the revision read; a write that lost
   * a race reads again, up to `TRIES` times. A missing record gives `missing`.
   * @throws {RecordConflictError} When the record kept changing.
   */
  private async _change<T>(
    records: RecordCollection,
    id: string,
    missing: T,
    decide: (found: SystemRecord) => Change<T>,
  ): Promise<T> {
    let conflict: unknown;
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const found = await records.get(id);
      if (found === undefined) {
        return missing;
      }
      const change = decide(found);
      try {
        if ('write' in change) {
          await records.update(id, change.write, found.revision);
        }
        return change.result;
      } catch (e) {
        if (!(e instanceof RecordConflictError)) {
          throw e;
        }
        conflict = e;
      }
    }
    log.warn('a webhook record kept meeting other writes and was not changed', conflict, {
      id,
      tries: TRIES,
    });
    throw conflict;
  }
}

/**
 * A new store of webhooks on the system records of a record store; `WebhookRecords.attach()`
 * makes it, tests call it directly. The schema steps `webhook` and
 * `records.webhook.{store}` of `@leyyo/core` make its collections (`leyyo run core.schema`); in
 * development and test the start does (`schemaSteps.isOnStart`).
 * @throws {DeveloperError} `leyyo.record.invalid-name` for a configured table prefix that
 * makes a name too long (at the first use).
 */
export function recordsWebhookStore(options: RecordsWebhookStoreOptions = {}): RecordsWebhookStore {
  return new RecordsWebhookStoreImpl(options);
}
