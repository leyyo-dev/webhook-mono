import type { DisableReason } from '@leyyo/webhook-types';

/** An endpoint was paused or disabled by the sender, or a delivery died. */
export interface WebhookEndpointEvent {
  readonly endpointId: string;
  readonly owner: string;
  /** Dead deliveries in a row. */
  readonly failureStreak: number;
  /** Until when it is paused, ISO 8601 in UTC (`endpointPaused`). */
  readonly pausedUntil?: string;
  /** Why it is disabled (`endpointDisabled`). */
  readonly reason?: DisableReason;
  /** When it happened, ISO 8601 in UTC. */
  readonly at: string;
}

/** A delivery has no try left. */
export interface WebhookDeliveryEvent {
  readonly deliveryId: string;
  readonly messageId: string;
  readonly endpointId: string;
  readonly owner: string;
  readonly attempt: number;
  readonly lastStatus?: number;
  readonly lastError?: string;
  readonly at: string;
}

/**
 * The hook of webhooks, attached with `webhooks.hook(...)`: told when the sender pauses or
 * disables an endpoint and when a delivery dies, so the service can tell the owner.
 */
export interface WebhookHook {
  endpointPaused?(event: WebhookEndpointEvent): void | Promise<void>;
  endpointDisabled?(event: WebhookEndpointEvent): void | Promise<void>;
  deliveryDead?(event: WebhookDeliveryEvent): void | Promise<void>;
}
