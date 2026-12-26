import type {
  DeliveryStatus,
  DisableReason,
  EndpointStatus,
  WebhookAttempt,
  WebhookDelivery,
  WebhookEndpoint,
  WebhookMessage,
} from '@leyyo/webhook-types';

export type { WebhookEndpoint } from '@leyyo/webhook-types';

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

/** What must still be so for `updateEndpoint` to write; `null` for a field that is not set. */
export interface EndpointCondition {
  readonly status?: EndpointStatus;
  readonly pausedUntil?: string | null;
  readonly secret?: string;
}

/** A message as a store keeps it: as callers see it. */
export type WebhookMessageRecord = WebhookMessage;

/** A delivery as a store keeps it: what callers see, and the claim of the pod that sends it. */
export interface WebhookDeliveryRecord extends WebhookDelivery {
  /** The pod that sends it now; set with `claimedUntil`. */
  readonly claimedBy?: string;
  /** Until when the claim holds, ISO 8601 in UTC; a claim that passed holds nothing. */
  readonly claimedUntil?: string;
  /** Set while it waits for a paused endpoint, not for its next try; `releaseHeld` ends the wait. */
  readonly heldUntil?: string;
}

/** An attempt as a store keeps it: as callers see it. */
export type WebhookAttemptRecord = WebhookAttempt;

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
 * (`@leyyo/webhook-records`, on any record store); a memory store for tests is in
 * `@leyyo/webhook/testing`. A method that changes a record is atomic for it, also across pods: of
 * two pods that claim a delivery at the same time, one gets it.
 */
export interface WebhookStore {
  /** For logs: `memory`, `sql:main`. */
  readonly name: string;
  /** Resolves what the store is plugged into and checks it; called once, before the first use. */
  open(): Promise<void>;
  /**
   * The store's clock. The sender's rounds take their time from it (the `now` of `claimDue`, the
   * end of a claim, the cutoffs of the prunes), so pods whose clocks differ agree on due times
   * and claims; without it the rounds use the process clock.
   */
  now?(): Promise<Date>;
  /** What the schema step `webhook` would make; a store without a schema leaves it out. */
  planSchema?(): Promise<readonly string[]>;
  /** Makes the tables or collections and their indexes when missing; may run again. */
  applySchema?(): Promise<void>;
  /** Adds an endpoint. */
  addEndpoint(record: WebhookEndpointRecord): Promise<void>;
  /** The endpoint, or `undefined`. */
  findEndpoint(id: string): Promise<WebhookEndpointRecord | undefined>;
  /**
   * Writes the fields of the patch; gives the endpoint as written, `undefined` when it is gone.
   * With `only`, it writes nothing once one of these fields is another, and gives the endpoint as
   * it is; the check and the write are one step.
   */
  updateEndpoint(
    id: string,
    patch: EndpointPatch,
    only?: EndpointCondition,
  ): Promise<WebhookEndpointRecord | undefined>;
  /** Removes the endpoint; `false` when there was none. Its deliveries stay. */
  removeEndpoint(id: string): Promise<boolean>;
  /** The endpoints of an owner, the oldest first (then by id). */
  listEndpoints(owner: string, page: PageRequest): Promise<StorePage<WebhookEndpointRecord>>;
  /** The endpoints of an owner that are not disabled: the ones a new message goes to. */
  endpointsOf(owner: string): Promise<readonly WebhookEndpointRecord[]>;
  /**
   * Adds a message with its deliveries; `kept` when a message has its id (a key used again). A
   * store that writes them in one transaction writes nothing then. One that cannot writes the
   * message first, marked as being written, then the deliveries, then clears the mark; `findMessage`
   * does not see a marked message, and the sender puts the deliveries of a message it cannot find
   * back while they are young (five minutes). A `kept` that finds the mark
   * still set writes the deliveries that are missing (their ids derive from the message and the
   * endpoint, so none is written twice) and clears it: a keyed emit finishes one that stopped
   * halfway.
   */
  addMessage(
    message: WebhookMessageRecord,
    deliveries: readonly WebhookDeliveryRecord[],
  ): Promise<'added' | 'kept'>;
  /** The message, or `undefined`; also `undefined` while it is being written. */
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
  /**
   * Puts a claimed delivery back untried, due at `nextAt`; only while `owner` holds it. With
   * `isHeld` it waits for its paused endpoint (`heldUntil`), without it the mark is cleared.
   */
  postpone(
    id: string,
    owner: string,
    nextAt: Date,
    options?: { readonly isHeld?: boolean },
  ): Promise<void>;
  /**
   * Makes the held deliveries of an endpoint (`heldUntil`) due at `now` and clears the mark; one
   * that waits for its next try keeps its time. A store without it sends the held ones at their
   * own time.
   */
  releaseHeld?(endpointId: string, now: Date): Promise<void>;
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
  /**
   * Removes the deliveries done (`doneAt`) before `before`, then the messages made before it that
   * have no delivery left, at most `limit` messages; gives how many messages. A delivery that
   * waits (`pending`, `failed`) stays, and its message with it.
   */
  pruneMessages(before: Date, limit: number): Promise<number>;
}
