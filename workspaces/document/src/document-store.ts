import { container, DeveloperError, logger, Token } from '@leyyo/core';
import {
  DocumentBase,
  DocumentChangedError,
  DocumentExistsError,
  DocumentMissingError,
  documents,
  type DocumentCollection,
  type DocumentRecord,
  type DocumentValue,
  type DocumentWhere,
} from '@leyyo/document';
import type {
  ClaimDueOptions,
  DeliveryFilter,
  DeliveryUpdate,
  EndpointPatch,
  PageRequest,
  StorePage,
  WebhookAttemptRecord,
  WebhookDeliveryRecord,
  WebhookEndpointRecord,
  WebhookMessageRecord,
  WebhookStore,
} from '@leyyo/webhook';

/** Options of `documentWebhookStore`. */
export interface DocumentWebhookStoreOptions {
  /**
   * The start of the collection names: `{prefix}_endpoints`, `{prefix}_messages`,
   * `{prefix}_deliveries`, `{prefix}_attempts`; `webhook` by default.
   */
  readonly prefix?: string;
  /**
   * Creates the collections and their indexes whenever the store opens. Without it the schema step
   * `webhook` of `@leyyo/core` makes them (`leyyo run core.schema`, or at the start where
   * `schemaSteps.isOnStart` says so).
   */
  readonly shouldCreateCollections?: boolean;
}

/** A document store, given by its name in `documents`, a DI token or the object itself (`prv.6.3`). */
export type DocumentRef = string | Token<DocumentBase> | DocumentBase;

/**
 * A delivery as a document: the record, and `availableAt`, when a pod may claim it: its `nextAt`
 * while it waits, the end of its claim while it is claimed, missing once it succeeded or died. One
 * condition (`availableAt <= now`) and one index find the due deliveries, with no OR.
 */
type StoredDelivery = WebhookDeliveryRecord & { readonly availableAt?: string };

/** A message as a document: the record, and `isWriting` until its deliveries are written. */
type StoredMessage = WebhookMessageRecord & { readonly isWriting?: boolean };

/** A record whose fields the store writes. */
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** What a change of one document does with what it read. */
type Change<R, T> = { readonly write: R; readonly result: T } | { readonly result: T };

/** How often a change that lost a race (a changed CAS) reads the document again. */
const RETRIES = 5;

/** How many reads one claim makes at most to fill its batch. */
const CLAIM_READS = 3;

const log = logger.named('leyyo.webhook.document.DocumentWebhookStore');

/** Whether the value is a document store. */
const isDocumentStore = (value: unknown): value is DocumentBase => value instanceof DocumentBase;

/** A value without `undefined` fields, as a document. */
const documentOf = (value: object): DocumentValue =>
  JSON.parse(JSON.stringify(value)) as DocumentValue;

/** The message without the mark of its write. */
const messageOf = (stored: StoredMessage): WebhookMessageRecord => {
  const copy: Mutable<StoredMessage> = { ...stored };
  delete copy.isWriting;
  return copy;
};

/** The delivery without its claim. */
const unclaimed = (record: WebhookDeliveryRecord): Mutable<WebhookDeliveryRecord> => {
  const copy: Mutable<WebhookDeliveryRecord> = { ...record };
  delete copy.claimedBy;
  delete copy.claimedUntil;
  return copy;
};

/** The four collections of a store. */
interface Collections {
  readonly endpoints: DocumentCollection;
  readonly messages: DocumentCollection;
  readonly deliveries: DocumentCollection;
  readonly attempts: DocumentCollection;
}

/**
 * The store of webhooks on a store of `@leyyo/document` (Couchbase, MongoDB, Cosmos DB, DynamoDB,
 * Firestore): one document per endpoint, message, delivery and attempt. A claim and the write of
 * a try replace the delivery guarded by its CAS, so pods never send the same delivery twice at once.
 */
class DocumentWebhookStore implements WebhookStore {
  private readonly _ref: DocumentRef;
  private readonly _prefix: string;
  private readonly _shouldCreate: boolean;
  private _resolved: Collections | undefined;
  private _open: Collections | undefined;

  constructor(ref: DocumentRef, options: DocumentWebhookStoreOptions) {
    this._ref = ref;
    this._prefix = options.prefix ?? 'webhook';
    this._shouldCreate = options.shouldCreateCollections ?? false;
  }

  get name(): string {
    const store = this._resolved?.endpoints.store;
    return `document:${store?.name ?? (typeof this._ref === 'string' ? this._ref : '?')}`;
  }

  /**
   * Resolves the store and, with `shouldCreateCollections`, creates the collections and indexes.
   * @throws {DeveloperError} `leyyo.webhook.document.not-found`, `leyyo.webhook.document.wrong-kind`.
   */
  async open(): Promise<void> {
    const collections = this._connect();
    if (this._shouldCreate) {
      await this.applySchema();
    }
    this._open = collections;
  }

  planSchema(): Promise<readonly string[]> {
    const p = this._prefix;
    return Promise.resolve([
      `collection ${p}_endpoints, index ix_${p}_endpoints_owner (owner, createdAt)`,
      `collection ${p}_messages`,
      `collection ${p}_deliveries, index ix_${p}_deliveries_available (availableAt), ` +
        `index ix_${p}_deliveries_owner (owner, createdAt), ` +
        `index ix_${p}_deliveries_endpoint (endpointId, createdAt), ` +
        `index ix_${p}_deliveries_message (messageId)`,
      `collection ${p}_attempts, index ix_${p}_attempts_delivery (deliveryId), index ix_${p}_attempts_at (at)`,
    ]);
  }

  async applySchema(): Promise<void> {
    const c = this._connect();
    const p = this._prefix;
    for (const collection of [c.endpoints, c.messages, c.deliveries, c.attempts]) {
      await collection.ensureCollection();
    }
    await c.endpoints.ensureIndex({
      name: `ix_${p}_endpoints_owner`,
      fields: ['owner', 'createdAt'],
    });
    await c.deliveries.ensureIndex({
      name: `ix_${p}_deliveries_available`,
      fields: ['availableAt'],
    });
    await c.deliveries.ensureIndex({
      name: `ix_${p}_deliveries_owner`,
      fields: ['owner', 'createdAt'],
    });
    await c.deliveries.ensureIndex({
      name: `ix_${p}_deliveries_endpoint`,
      fields: ['endpointId', 'createdAt'],
    });
    await c.deliveries.ensureIndex({ name: `ix_${p}_deliveries_message`, fields: ['messageId'] });
    await c.attempts.ensureIndex({ name: `ix_${p}_attempts_delivery`, fields: ['deliveryId'] });
    await c.attempts.ensureIndex({ name: `ix_${p}_attempts_at`, fields: ['at'] });
  }

  async addEndpoint(record: WebhookEndpointRecord): Promise<void> {
    await this._ready().endpoints.insert(record.id, documentOf(record));
  }

  async findEndpoint(id: string): Promise<WebhookEndpointRecord | undefined> {
    const found = await this._ready().endpoints.get(id);
    return found === undefined ? undefined : (found.value as unknown as WebhookEndpointRecord);
  }

  updateEndpoint(id: string, patch: EndpointPatch): Promise<WebhookEndpointRecord | undefined> {
    return this._change<WebhookEndpointRecord, WebhookEndpointRecord | undefined>(
      this._ready().endpoints,
      id,
      undefined,
      (found) => {
        const next = new Map<string, unknown>(Object.entries(found));
        for (const [key, value] of Object.entries(patch)) {
          if (value === null) {
            next.delete(key);
          } else if (value !== undefined) {
            next.set(key, value);
          }
        }
        const written = Object.fromEntries(next) as unknown as WebhookEndpointRecord;
        return { write: written, result: written };
      },
    );
  }

  async removeEndpoint(id: string): Promise<boolean> {
    try {
      await this._ready().endpoints.remove(id);
      return true;
    } catch (e) {
      if (e instanceof DocumentMissingError) {
        return false;
      }
      throw e;
    }
  }

  async listEndpoints(owner: string, page: PageRequest): Promise<StorePage<WebhookEndpointRecord>> {
    const endpoints = this._ready().endpoints;
    const where: DocumentWhere[] = [{ path: 'owner', op: 'eq', values: [owner] }];
    const found = await endpoints.find({
      where,
      orderBy: [
        { path: 'createdAt', direction: 'asc' },
        { path: 'id', direction: 'asc' },
      ],
      limit: page.limit,
      offset: page.offset,
      isConsistent: true,
    });
    return {
      items: found.map((i) => i.value as unknown as WebhookEndpointRecord),
      total: await endpoints.count(where, { isConsistent: true }),
    };
  }

  async endpointsOf(owner: string): Promise<readonly WebhookEndpointRecord[]> {
    const found = await this._ready().endpoints.find({
      where: [
        { path: 'owner', op: 'eq', values: [owner] },
        { path: 'status', op: 'not-eq', values: ['disabled'] },
      ],
      isConsistent: true,
    });
    return found.map((i) => i.value as unknown as WebhookEndpointRecord);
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
    const c = this._ready();
    const writing: StoredMessage = { ...message, isWriting: true };
    try {
      await c.messages.insert(message.id, documentOf(writing));
    } catch (e) {
      if (!(e instanceof DocumentExistsError)) {
        throw e;
      }
      const found = await c.messages.get(message.id);
      if ((found?.value as StoredMessage | undefined)?.isWriting === true) {
        await this._finishMessage(message.id, deliveries);
      }
      return 'kept';
    }
    await this._finishMessage(message.id, deliveries);
    return 'added';
  }

  async findMessage(id: string): Promise<WebhookMessageRecord | undefined> {
    const found = await this._ready().messages.get(id);
    const stored = found?.value as StoredMessage | undefined;
    return stored === undefined || stored.isWriting === true ? undefined : messageOf(stored);
  }

  async addDelivery(record: WebhookDeliveryRecord): Promise<void> {
    await this._ready().deliveries.insert(record.id, this._deliveryDocument(record));
  }

  async findDelivery(id: string): Promise<WebhookDeliveryRecord | undefined> {
    const found = await this._ready().deliveries.get(id);
    return found === undefined ? undefined : this._delivery(found);
  }

  /**
   * Reads the due deliveries, the oldest first, and claims each with a write guarded by its CAS; a
   * delivery another pod claimed in between fails its CAS and is left to that pod, and the batch
   * is filled with the next ones (`CLAIM_READS` reads at most).
   */
  async claimDue(options: ClaimDueOptions): Promise<readonly WebhookDeliveryRecord[]> {
    const deliveries = this._ready().deliveries;
    const limit = Math.max(0, options.limit);
    const claimed: WebhookDeliveryRecord[] = [];
    // A delivery another pod took between the read and the claim is skipped, and the batch is
    // filled with the next ones, a few reads at most. Each read starts from the top again and
    // drops what this claim tried already: a lost delivery may leave the query (its `availableAt`
    // moved to the other pod's lease) or stay in it, so an offset would skip due ones.
    const tried = new Set<string>();
    for (let read = 0; read < CLAIM_READS && claimed.length < limit; read++) {
      const asked = limit - claimed.length;
      const due = await deliveries.find({
        where: [{ path: 'availableAt', op: 'lte', values: [options.now.toISOString()] }],
        orderBy: [{ path: 'availableAt', direction: 'asc' }],
        limit: asked + tried.size,
        isConsistent: true,
      });
      const fresh = due.filter((found) => !tried.has(found.key)).slice(0, asked);
      for (const found of fresh) {
        tried.add(found.key);
        const taken = await this._claim(found, options);
        if (taken !== undefined) {
          claimed.push(taken);
        }
      }
      if (fresh.length < asked) {
        break;
      }
    }
    return claimed.sort(
      (a, b) => Date.parse(a.nextAt ?? '') - Date.parse(b.nextAt ?? '') || a.id.localeCompare(b.id),
    );
  }

  /** Claims one due-looking delivery guarded by its CAS; `undefined` when it is not claimable. */
  private async _claim(
    found: DocumentRecord,
    options: ClaimDueOptions,
  ): Promise<WebhookDeliveryRecord | undefined> {
    const now = options.now.getTime();
    const record = this._delivery(found);
    if (
      (record.status !== 'pending' && record.status !== 'failed') ||
      record.nextAt === undefined ||
      Date.parse(record.nextAt) > now ||
      (record.claimedUntil !== undefined && Date.parse(record.claimedUntil) > now)
    ) {
      return undefined;
    }
    const taken: WebhookDeliveryRecord = {
      ...record,
      claimedBy: options.owner,
      claimedUntil: options.until.toISOString(),
    };
    try {
      await this._ready().deliveries.replace(
        found.key,
        this._deliveryDocument(taken),
        this._guard(found),
      );
      return taken;
    } catch (e) {
      if (e instanceof DocumentChangedError || e instanceof DocumentMissingError) {
        return undefined;
      }
      throw e;
    }
  }

  async postpone(id: string, owner: string, nextAt: Date): Promise<void> {
    await this._changeDelivery(id, undefined, (found) =>
      found.claimedBy === owner
        ? { write: { ...unclaimed(found), nextAt: nextAt.toISOString() }, result: undefined }
        : { result: undefined },
    );
  }

  async finishTry(
    id: string,
    owner: string,
    update: DeliveryUpdate,
    attempt: WebhookAttemptRecord,
  ): Promise<boolean> {
    const isWritten = await this._changeDelivery(id, false, (found) => {
      if (found.claimedBy !== owner) {
        return { result: false };
      }
      const next: Mutable<WebhookDeliveryRecord> = unclaimed(found);
      delete next.nextAt;
      delete next.lastStatus;
      delete next.lastError;
      delete next.doneAt;
      return { write: { ...next, ...update }, result: true };
    });
    if (isWritten) {
      await this._ready().attempts.insert(
        `${attempt.deliveryId}:${String(attempt.attempt)}:${attempt.at}`,
        documentOf(attempt),
      );
    }
    return isWritten;
  }

  async listDeliveries(
    filter: DeliveryFilter,
    page: PageRequest,
  ): Promise<StorePage<WebhookDeliveryRecord>> {
    const deliveries = this._ready().deliveries;
    const where: DocumentWhere[] = [];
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
    const found = await deliveries.find({
      where,
      orderBy: [
        { path: 'createdAt', direction: 'desc' },
        { path: 'id', direction: 'asc' },
      ],
      limit: page.limit,
      offset: page.offset,
      isConsistent: true,
    });
    return {
      items: found.map((i) => this._delivery(i)),
      total: await deliveries.count(where, { isConsistent: true }),
    };
  }

  async listAttempts(deliveryId: string): Promise<readonly WebhookAttemptRecord[]> {
    const found = await this._ready().attempts.find({
      where: [{ path: 'deliveryId', op: 'eq', values: [deliveryId] }],
      orderBy: [
        { path: 'attempt', direction: 'asc' },
        { path: 'at', direction: 'asc' },
      ],
      isConsistent: true,
    });
    return found.map((i) => i.value as unknown as WebhookAttemptRecord);
  }

  async pruneAttempts(before: Date): Promise<number> {
    const attempts = this._ready().attempts;
    const old = await attempts.find({
      where: [{ path: 'at', op: 'lt', values: [before.toISOString()] }],
      select: ['at'],
      isConsistent: true,
    });
    let removed = 0;
    for (const found of old) {
      try {
        await attempts.remove(found.key);
        removed++;
      } catch (e) {
        if (!(e instanceof DocumentMissingError)) {
          throw e;
        }
      }
    }
    return removed;
  }

  /** Writes the deliveries of a marked message that are missing, then clears its mark. */
  private async _finishMessage(
    id: string,
    deliveries: readonly WebhookDeliveryRecord[],
  ): Promise<void> {
    const c = this._ready();
    for (const delivery of deliveries) {
      try {
        await this.addDelivery(delivery);
      } catch (e) {
        if (!(e instanceof DocumentExistsError)) {
          throw e;
        }
      }
    }
    await this._change<StoredMessage, undefined>(c.messages, id, undefined, (found) =>
      found.isWriting === true
        ? { write: messageOf(found), result: undefined }
        : { result: undefined },
    );
  }

  /** A change of a delivery, read and written guarded by its CAS. */
  private _changeDelivery<T>(
    id: string,
    missing: T,
    decide: (found: WebhookDeliveryRecord) => Change<WebhookDeliveryRecord, T>,
  ): Promise<T> {
    return this._change<WebhookDeliveryRecord, T>(
      this._ready().deliveries,
      id,
      missing,
      decide,
      (record) => this._deliveryDocument(record),
      (found) => this._delivery(found),
    );
  }

  /**
   * Reads the document, decides with `decide` and writes it guarded by its CAS; a write that lost
   * a race reads again, up to `RETRIES` times. A missing document gives `missing`.
   * @throws {DocumentChangedError} When the document kept changing.
   */
  private async _change<R extends object, T>(
    collection: DocumentCollection,
    id: string,
    missing: T,
    decide: (found: R) => Change<R, T>,
    toDocument: (record: R) => DocumentValue = documentOf,
    fromDocument: (found: DocumentRecord) => R = (found) => found.value as unknown as R,
  ): Promise<T> {
    let conflict: unknown;
    for (let attempt = 0; attempt < RETRIES; attempt++) {
      const found = await collection.get(id);
      if (found === undefined) {
        return missing;
      }
      const change = decide(fromDocument(found));
      try {
        if ('write' in change) {
          await collection.replace(id, toDocument(change.write), this._guard(found));
        }
        return change.result;
      } catch (e) {
        if (!(e instanceof DocumentChangedError || e instanceof DocumentMissingError)) {
          throw e;
        }
        conflict = e;
      }
    }
    log.warn('a webhook record kept meeting other writes and was not changed', conflict, {
      id,
      tries: RETRIES,
    });
    throw conflict;
  }

  private _guard(found: DocumentRecord): { readonly cas?: string } {
    return found.cas === undefined ? {} : { cas: found.cas };
  }

  /** The delivery as a document, with its `availableAt`. */
  private _deliveryDocument(record: WebhookDeliveryRecord): DocumentValue {
    const nextAt =
      record.status === 'pending' || record.status === 'failed' ? record.nextAt : undefined;
    const availableAt =
      nextAt !== undefined && record.claimedUntil !== undefined && record.claimedUntil > nextAt
        ? record.claimedUntil
        : nextAt;
    const stored: StoredDelivery = {
      ...record,
      ...(availableAt === undefined ? {} : { availableAt }),
    };
    return documentOf(stored);
  }

  /** The delivery of a document, without `availableAt`. */
  private _delivery(found: DocumentRecord): WebhookDeliveryRecord {
    const copy: Mutable<StoredDelivery> = { ...(found.value as unknown as StoredDelivery) };
    delete copy.availableAt;
    return copy;
  }

  /** The collections in the store of the reference, resolved once. */
  private _connect(): Collections {
    if (this._resolved === undefined) {
      const store = this._resolve();
      const p = this._prefix;
      this._resolved = {
        endpoints: store.collection(`${p}_endpoints`),
        messages: store.collection(`${p}_messages`),
        deliveries: store.collection(`${p}_deliveries`),
        attempts: store.collection(`${p}_attempts`),
      };
    }
    return this._resolved;
  }

  private _ready(): Collections {
    if (this._open === undefined) {
      throw new DeveloperError(
        'leyyo.webhook.document.not-open',
        'The document store is used before open()',
        {
          store: this.name,
          hint: 'webhooks opens its store before the first use; a store used directly must be opened first.',
          fix: 'await store.open() before using it, or give it to webhooks.use(store).',
        },
      );
    }
    return this._open;
  }

  /** The store of the reference (`prv.6.3`). */
  private _resolve(): DocumentBase {
    const ref = this._ref;
    if (typeof ref === 'string') {
      const found = documents.find(ref);
      if (found === undefined) {
        throw new DeveloperError(
          'leyyo.webhook.document.not-found',
          `No document store is named "${ref}"; attach it before the application starts`,
          {
            name: ref,
            hint: 'A name is looked up in the pool of document stores (documents) when the store opens.',
            fix: `Create the store with the name "${ref}" (e.g. DocumentMongodb.named('${ref}').configure(...)), or pass the store itself.`,
          },
        );
      }
      return found;
    }
    const value: unknown = ref instanceof Token ? container.get(ref) : ref;
    if (!isDocumentStore(value)) {
      throw new DeveloperError(
        'leyyo.webhook.document.wrong-kind',
        'The store takes a document store',
        {
          given: typeof value,
          hint: 'documentWebhookStore takes a store of @leyyo/document: its name in documents, its token or the object.',
          fix: "documentWebhookStore('main'), or the store .attach() returned.",
        },
      );
    }
    return value;
  }
}

/**
 * The store of webhooks on a document store, given by name, token or object (`prv.6.3`):
 * `webhooks.use(documentWebhookStore('main', { shouldCreateCollections: true }))`.
 */
export function documentWebhookStore(
  ref: DocumentRef,
  options: DocumentWebhookStoreOptions = {},
): WebhookStore {
  return new DocumentWebhookStore(ref, options);
}
