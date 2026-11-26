import type { DeliveryStatus } from './delivery-status.ts';

/** A message: one event of an owner, sent to each of its endpoints that take its type. */
export interface WebhookMessage {
  /** `msg_` and a UUID; the `webhook-id` of every call, the same on every try and replay. */
  readonly id: string;
  readonly owner: string;
  readonly type: string;
  /** The body exactly as it is sent: `{ "type", "timestamp", "data" }` as JSON. */
  readonly body: string;
  /** The key it was emitted with. */
  readonly key?: string;
  /** ISO 8601 in UTC. */
  readonly createdAt: string;
}

/** A message on its way to one endpoint. */
export interface WebhookDelivery {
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
  /** The HTTP status of the last try, when the receiver answered. */
  readonly lastStatus?: number;
  /** What went wrong in the last try, when it failed. */
  readonly lastError?: string;
  /** When it succeeded or died, ISO 8601 in UTC. */
  readonly doneAt?: string;
  /** ISO 8601 in UTC. */
  readonly createdAt: string;
}

/** One try of a delivery, kept for a while (`attemptTtlMs`, 7 days by default). */
export interface WebhookAttempt {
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

/** The body of a replay: to one endpoint, or to every endpoint that takes the message without it. */
export interface ReplayRequest {
  readonly endpointId?: string;
}

/** The deliveries a replay or a test made. */
export interface QueuedDeliveries {
  /** The message the deliveries carry. */
  readonly messageId: string;
  readonly deliveryIds: readonly string[];
}
