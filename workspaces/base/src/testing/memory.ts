import type {
  ClaimDueOptions,
  DeliveryFilter,
  DeliveryUpdate,
  EndpointCondition,
  EndpointPatch,
  PageRequest,
  StorePage,
  WebhookAttemptRecord,
  WebhookDeliveryRecord,
  WebhookEndpointRecord,
  WebhookMessageRecord,
  WebhookStore,
} from '../store.ts';

/** A record whose fields this store writes. */
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/**
 * The store of one process, in memory: every pod keeps its own records and loses them on restart.
 * `webhooks.attachMemory()` runs on it (a developer warning in development and test, a reason
 * elsewhere), and the shared suite tests it.
 */
class MemoryWebhookStore implements WebhookStore {
  readonly name = 'memory';
  private readonly _endpoints = new Map<string, WebhookEndpointRecord>();
  private readonly _messages = new Map<string, WebhookMessageRecord>();
  private readonly _deliveries = new Map<string, WebhookDeliveryRecord>();
  private _attempts: WebhookAttemptRecord[] = [];

  open(): Promise<void> {
    return Promise.resolve();
  }

  addEndpoint(record: WebhookEndpointRecord): Promise<void> {
    this._endpoints.set(record.id, structuredClone(record));
    return Promise.resolve();
  }

  findEndpoint(id: string): Promise<WebhookEndpointRecord | undefined> {
    const found = this._endpoints.get(id);
    return Promise.resolve(found === undefined ? undefined : structuredClone(found));
  }

  updateEndpoint(
    id: string,
    patch: EndpointPatch,
    only: EndpointCondition = {},
  ): Promise<WebhookEndpointRecord | undefined> {
    const found = this._endpoints.get(id);
    if (found === undefined) {
      return Promise.resolve(undefined);
    }
    const next = new Map<string, unknown>(Object.entries(found));
    if (Object.entries(only).some(([key, value]) => (next.get(key) ?? null) !== value)) {
      return Promise.resolve(structuredClone(found));
    }
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) {
        next.delete(key);
      } else if (value !== undefined) {
        next.set(key, structuredClone(value));
      }
    }
    const updated = Object.fromEntries(next) as unknown as WebhookEndpointRecord;
    this._endpoints.set(id, updated);
    return Promise.resolve(structuredClone(updated));
  }

  removeEndpoint(id: string): Promise<boolean> {
    return Promise.resolve(this._endpoints.delete(id));
  }

  listEndpoints(owner: string, page: PageRequest): Promise<StorePage<WebhookEndpointRecord>> {
    const all = [...this._endpoints.values()]
      .filter((e) => e.owner === owner)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    return Promise.resolve(this._page(all, page));
  }

  endpointsOf(owner: string): Promise<readonly WebhookEndpointRecord[]> {
    return Promise.resolve(
      [...this._endpoints.values()]
        .filter((e) => e.owner === owner && e.status !== 'disabled')
        .map((e) => structuredClone(e)),
    );
  }

  addMessage(
    message: WebhookMessageRecord,
    deliveries: readonly WebhookDeliveryRecord[],
  ): Promise<'added' | 'kept'> {
    if (this._messages.has(message.id)) {
      return Promise.resolve('kept');
    }
    this._messages.set(message.id, structuredClone(message));
    for (const delivery of deliveries) {
      this._deliveries.set(delivery.id, structuredClone(delivery));
    }
    return Promise.resolve('added');
  }

  findMessage(id: string): Promise<WebhookMessageRecord | undefined> {
    const found = this._messages.get(id);
    return Promise.resolve(found === undefined ? undefined : structuredClone(found));
  }

  addDelivery(record: WebhookDeliveryRecord): Promise<void> {
    this._deliveries.set(record.id, structuredClone(record));
    return Promise.resolve();
  }

  findDelivery(id: string): Promise<WebhookDeliveryRecord | undefined> {
    const found = this._deliveries.get(id);
    return Promise.resolve(found === undefined ? undefined : structuredClone(found));
  }

  claimDue(options: ClaimDueOptions): Promise<readonly WebhookDeliveryRecord[]> {
    const now = options.now.getTime();
    const due = [...this._deliveries.values()]
      .filter(
        (d) =>
          (d.status === 'pending' || d.status === 'failed') &&
          d.nextAt !== undefined &&
          Date.parse(d.nextAt) <= now &&
          !this._isClaimed(d, now),
      )
      .sort((a, b) => (a.nextAt ?? '').localeCompare(b.nextAt ?? '') || a.id.localeCompare(b.id))
      .slice(0, Math.max(0, options.limit));
    return Promise.resolve(
      due.map((d) => {
        const claimed: WebhookDeliveryRecord = {
          ...d,
          claimedBy: options.owner,
          claimedUntil: options.until.toISOString(),
        };
        this._deliveries.set(d.id, claimed);
        return structuredClone(claimed);
      }),
    );
  }

  postpone(
    id: string,
    owner: string,
    nextAt: Date,
    options: { readonly isHeld?: boolean } = {},
  ): Promise<void> {
    const found = this._deliveries.get(id);
    if (found?.claimedBy === owner) {
      const due = nextAt.toISOString();
      this._deliveries.set(id, {
        ...this._unclaimed(found),
        nextAt: due,
        ...(options.isHeld === true ? { heldUntil: due } : {}),
      });
    }
    return Promise.resolve();
  }

  releaseHeld(endpointId: string, now: Date): Promise<void> {
    for (const [id, found] of this._deliveries) {
      if (found.endpointId === endpointId && found.heldUntil !== undefined) {
        const next: Record<string, unknown> = { ...found, nextAt: now.toISOString() };
        delete next['heldUntil'];
        this._deliveries.set(id, next as unknown as WebhookDeliveryRecord);
      }
    }
    return Promise.resolve();
  }

  finishTry(
    id: string,
    owner: string,
    update: DeliveryUpdate,
    attempt: WebhookAttemptRecord,
  ): Promise<boolean> {
    const found = this._deliveries.get(id);
    if (found?.claimedBy !== owner) {
      return Promise.resolve(false);
    }
    const next: Mutable<WebhookDeliveryRecord> = {
      ...this._unclaimed(found),
      status: update.status,
      attempt: update.attempt,
    };
    delete next.nextAt;
    delete next.lastStatus;
    delete next.lastError;
    delete next.doneAt;
    Object.assign(next, structuredClone(update));
    this._deliveries.set(id, next);
    this._attempts.push(structuredClone(attempt));
    return Promise.resolve(true);
  }

  listDeliveries(
    filter: DeliveryFilter,
    page: PageRequest,
  ): Promise<StorePage<WebhookDeliveryRecord>> {
    const all = [...this._deliveries.values()]
      .filter(
        (d) =>
          (filter.owner === undefined || d.owner === filter.owner) &&
          (filter.endpointId === undefined || d.endpointId === filter.endpointId) &&
          (filter.messageId === undefined || d.messageId === filter.messageId) &&
          (filter.status === undefined || d.status === filter.status),
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
    return Promise.resolve(this._page(all, page));
  }

  listAttempts(deliveryId: string): Promise<readonly WebhookAttemptRecord[]> {
    return Promise.resolve(
      this._attempts
        .filter((a) => a.deliveryId === deliveryId)
        .sort((a, b) => a.attempt - b.attempt || a.at.localeCompare(b.at))
        .map((a) => structuredClone(a)),
    );
  }

  pruneAttempts(before: Date): Promise<number> {
    const kept = this._attempts.filter((a) => Date.parse(a.at) >= before.getTime());
    const removed = this._attempts.length - kept.length;
    this._attempts = kept;
    return Promise.resolve(removed);
  }

  pruneMessages(before: Date, limit: number): Promise<number> {
    for (const [id, delivery] of this._deliveries) {
      if (delivery.doneAt !== undefined && Date.parse(delivery.doneAt) < before.getTime()) {
        this._deliveries.delete(id);
      }
    }
    const used = new Set([...this._deliveries.values()].map((d) => d.messageId));
    const old = [...this._messages.values()]
      .filter((m) => Date.parse(m.createdAt) < before.getTime() && !used.has(m.id))
      .slice(0, Math.max(0, limit));
    for (const message of old) {
      this._messages.delete(message.id);
    }
    return Promise.resolve(old.length);
  }

  /** Whether a claim of the delivery holds at `now`. */
  private _isClaimed(delivery: WebhookDeliveryRecord, now: number): boolean {
    return delivery.claimedUntil !== undefined && Date.parse(delivery.claimedUntil) > now;
  }

  /** The delivery without its claim. */
  private _unclaimed(delivery: WebhookDeliveryRecord): Mutable<WebhookDeliveryRecord> {
    const rest: Mutable<WebhookDeliveryRecord> = { ...delivery };
    delete rest.heldUntil;
    delete rest.claimedBy;
    delete rest.claimedUntil;
    return rest;
  }

  /** A page of the sorted records, as copies. */
  private _page<T>(all: readonly T[], page: PageRequest): StorePage<T> {
    return {
      items: all.slice(page.offset, page.offset + page.limit).map((i) => structuredClone(i)),
      total: all.length,
    };
  }
}

/** A new, empty memory store, for the shared suite; applications use `webhooks.attachMemory()`. */
export function memoryWebhookStore(): WebhookStore {
  return new MemoryWebhookStore();
}
