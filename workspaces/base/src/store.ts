import type { DeliveryStatus } from './delivery-status.ts';
import type { DisableReason } from './disable-reason.ts';
import type { EndpointStatus } from './endpoint-status.ts';

/** An endpoint as callers see it: everything but its secrets. */
export interface WebhookEndpoint {
  /** `ep_` and a UUID. */
  readonly id: string;
  /** Whoever owns the endpoint (a tenant, an app, a user); `emit` reaches only its endpoints. */
  readonly owner: string;
  /** Where the deliveries go; it may hold a token of the receiver in its path or query. */
  readonly url: string;
  /** The event types it gets: a type, `<domain>.*` or `*`. */
  readonly types: readonly string[];
  readonly status: EndpointStatus;
  /** Until when a pause lasts, ISO 8601 in UTC; a pause without it lasts until `resume`. */
  readonly pausedUntil?: string;
  /** Why it is disabled; only while `status` is `disabled`. */
  readonly disabledReason?: DisableReason;
  /** Dead deliveries in a row; a success sets it back to 0. */
  readonly failureStreak: number;
  /** Since when it fails without a success, ISO 8601 in UTC. */
  readonly failingSince?: string;
  readonly description?: string;
  /** ISO 8601 in UTC. */
  readonly createdAt: string;
  /** ISO 8601 in UTC. */
  readonly updatedAt: string;
}

/** An endpoint as a store keeps it: with its secrets, protected by `@leyyo/protect`. */
export interface WebhookEndpointRecord extends WebhookEndpoint {
  /** The signing secret, protected; never read back by a caller. */
  readonly secret: string;
  /** The secret before the last rotation, protected; it signs too until `previousUntil`. */
  readonly previousSecret?: string;
  /** ISO 8601 in UTC. */
  readonly previousUntil?: string;
}

/**
 * The fields `updateEndpoint` writes; a field left out stays, `null` clears an optional one.
 */
export interface EndpointPatch {
  readonly url?: string;
  readonly types?: readonly string[];
  readonly status?: EndpointStatus;
  readonly pausedUntil?: string | null;
  readonly disabledReason?: DisableReason | null;
  readonly failureStreak?: number;
  readonly failingSince?: string | null;
  readonly description?: string | null;
  readonly secret?: string;
  readonly previousSecret?: string | null;
  readonly previousUntil?: string | null;
  readonly updatedAt: string;
}

/** A message: one event of an owner, sent to each of its endpoints that take its type. */
export interface WebhookMessageRecord {
  /** `msg_` and a UUID; the `webhook-id` of every call, the same on every try and replay. */
  readonly id: string;
  readonly owner: string;
  readonly type: string;
  /** The body exactly as it is sent: `{ "type", "timestamp", "data" }` as JSON. */
  readonly body: string;
  /** The key it was emitted with; a second `emit` with it adds nothing. */
  readonly key?: string;
  /** ISO 8601 in UTC. */
  readonly createdAt: string;
}

/** A message on its way to one endpoint. */
export interface WebhookDeliveryRecord {
  /** `dlv_` and a UUID. */
  readonly id: string;
  readonly messageId: string;
  readonly endpointId: string;
  readonly owner: string;
  readonly status: DeliveryStatus;
  /** The tries so far; 0 before the first. */
  readonly attempt: number;
  /** When it is due, ISO 8601 in UTC; only while `pending` or `failed`. */
  readonly nextAt?: string;
  /** The pod that sends it now; set with `claimedUntil`. */
  readonly claimedBy?: string;
  /** Until when the claim holds, ISO 8601 in UTC; a claim that passed holds nothing. */
  readonly claimedUntil?: string;
  /** The HTTP status of the last try, when the receiver answered. */
  readonly lastStatus?: number;
  /** What went wrong in the last try, when it failed. */
  readonly lastError?: string;
  /** When it succeeded or died, ISO 8601 in UTC. */
  readonly doneAt?: string;
  /** ISO 8601 in UTC. */
  readonly createdAt: string;
}

/** One try of a delivery, kept for `attemptTtlMs`. */
export interface WebhookAttemptRecord {
  readonly deliveryId: string;
  readonly endpointId: string;
  /** The try, 1 for the first. */
  readonly attempt: number;
  /** When it was sent, ISO 8601 in UTC. */
  readonly at: string;
  readonly durationMs: number;
  /** The HTTP status, when the receiver answered. */
  readonly status?: number;
  /** What went wrong when it did not answer, or the error a status stands for. */
  readonly error?: string;
  /** The first 1 KiB of the answer's body, as text. */
  readonly responseHead?: string;
}

/** What a try leaves on its delivery. */
export interface DeliveryUpdate {
  readonly status: DeliveryStatus;
  readonly attempt: number;
  /** The next try, for `failed`. */
  readonly nextAt?: string;
  readonly lastStatus?: number;
  readonly lastError?: string;
  /** For `succeeded` and `dead`. */
  readonly doneAt?: string;
}

/** What `claimDue` claims. */
export interface ClaimDueOptions {
  /** Deliveries due at or before it, by `nextAt`, the oldest first. */
  readonly now: Date;
  readonly limit: number;
  /** The pod that claims them. */
  readonly owner: string;
  /** Until when the claims hold. */
  readonly until: Date;
}

/** A page of a list: how many to skip and how many to give. */
export interface PageRequest {
  readonly limit: number;
  readonly offset: number;
}

/** The items of a page and how many there are in all. */
export interface StorePage<T> {
  readonly items: readonly T[];
  readonly total: number;
}

/** Which deliveries `listDeliveries` gives; every part given must match. */
export interface DeliveryFilter {
  readonly owner?: string;
  readonly endpointId?: string;
  readonly messageId?: string;
  readonly status?: DeliveryStatus;
}

/**
 * Where endpoints, messages, deliveries and attempts are kept. The application attaches one
 * (`@leyyo/webhook-sql`, `@leyyo/webhook-document`); a memory store for tests is in
 * `@leyyo/webhook/testing`. A method that changes a record is atomic for it, also across pods: of
 * two pods that claim a delivery at the same time, one gets it.
 */
export interface WebhookStore {
  /** For logs: `memory`, `sql:main`. */
  readonly name: string;
  /** Resolves what the store is plugged into and checks it; called once, before the first use. */
  open(): Promise<void>;
  /** What the schema step `webhook` would make; a store without a schema leaves it out. */
  planSchema?(): Promise<readonly string[]>;
  /** Makes the tables or collections and their indexes when missing; may run again. */
  applySchema?(): Promise<void>;
  /** Adds an endpoint. */
  addEndpoint(record: WebhookEndpointRecord): Promise<void>;
  /** The endpoint, or `undefined`. */
  findEndpoint(id: string): Promise<WebhookEndpointRecord | undefined>;
  /** Writes the fields of the patch; gives the endpoint as written, `undefined` when it is gone. */
  updateEndpoint(id: string, patch: EndpointPatch): Promise<WebhookEndpointRecord | undefined>;
  /** Removes the endpoint; `false` when there was none. Its deliveries stay. */
  removeEndpoint(id: string): Promise<boolean>;
  /** The endpoints of an owner, the oldest first (then by id). */
  listEndpoints(owner: string, page: PageRequest): Promise<StorePage<WebhookEndpointRecord>>;
  /** The endpoints of an owner that are not disabled: the ones a new message goes to. */
  endpointsOf(owner: string): Promise<readonly WebhookEndpointRecord[]>;
  /**
   * Adds a message with its deliveries, together; `kept` writes nothing when a message has its id
   * (a key used again).
   */
  addMessage(
    message: WebhookMessageRecord,
    deliveries: readonly WebhookDeliveryRecord[],
  ): Promise<'added' | 'kept'>;
  /** The message, or `undefined`. */
  findMessage(id: string): Promise<WebhookMessageRecord | undefined>;
  /** Adds a delivery of a message that is kept already (a replay). */
  addDelivery(record: WebhookDeliveryRecord): Promise<void>;
  /** The delivery, or `undefined`. */
  findDelivery(id: string): Promise<WebhookDeliveryRecord | undefined>;
  /**
   * Claims the due deliveries for `owner`: `pending` or `failed`, `nextAt` at or before `now`, no
   * claim that holds; the oldest `nextAt` first (then by id), at most `limit`. Gives them claimed.
   */
  claimDue(options: ClaimDueOptions): Promise<readonly WebhookDeliveryRecord[]>;
  /** Puts a claimed delivery back untried, due at `nextAt`; only while `owner` holds it. */
  postpone(id: string, owner: string, nextAt: Date): Promise<void>;
  /**
   * Writes a try: the delivery's update and its attempt, and frees the claim; only while `owner`
   * holds it (else nothing is written and `false` is given).
   */
  finishTry(
    id: string,
    owner: string,
    update: DeliveryUpdate,
    attempt: WebhookAttemptRecord,
  ): Promise<boolean>;
  /** The deliveries that match, the latest created first (then by id). */
  listDeliveries(
    filter: DeliveryFilter,
    page: PageRequest,
  ): Promise<StorePage<WebhookDeliveryRecord>>;
  /** The attempts of a delivery that are still kept, by their number. */
  listAttempts(deliveryId: string): Promise<readonly WebhookAttemptRecord[]>;
  /** Removes the attempts made before `before`; gives how many. */
  pruneAttempts(before: Date): Promise<number>;
}
