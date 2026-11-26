import type { DisableReason } from './disable-reason.ts';
import type { EndpointStatus } from './endpoint-status.ts';

/** An endpoint as callers see it: everything but its secrets. */
export interface WebhookEndpoint {
  /** `ep_` and a UUID. */
  readonly id: string;
  /** Whoever owns the endpoint (a tenant, an app, a user); a message reaches only its endpoints. */
  readonly owner: string;
  /** Where the deliveries go; it may hold a token of the receiver in its path or query. */
  readonly url: string;
  /** The event types it gets: a type, `<domain>.*` or `*`. */
  readonly types: readonly string[];
  readonly status: EndpointStatus;
  /** Until when a pause lasts, ISO 8601 in UTC; a pause without it lasts until it is resumed. */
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

/** A new endpoint and its signing secret, shown this once. */
export interface CreatedEndpoint {
  readonly endpoint: WebhookEndpoint;
  /** `whsec_` and 32 random bytes in base64; never read back. */
  readonly secret: string;
}

/** A new secret of an endpoint, shown this once; the previous one still signs for a while. */
export interface RotatedSecret {
  readonly secret: string;
}

/** The body of creating an endpoint; its owner comes from the call, never from the body. */
export interface CreateEndpointRequest {
  readonly url: string;
  readonly types: readonly string[];
  readonly description?: string;
}

/** The body of changing an endpoint; a field left out stays, a `null` description is cleared. */
export interface UpdateEndpointRequest {
  readonly url?: string;
  readonly types?: readonly string[];
  readonly description?: string | null;
}

/** The body of pausing an endpoint: for `ms` milliseconds, or until it is resumed without it. */
export interface PauseEndpointRequest {
  readonly ms?: number;
}

/**
 * The public keys (`whpk_`) the service signs with (`v2a`), for a receiver that checks them with
 * the id of its endpoint; empty when the service signs only with the secrets (`v1`).
 */
export interface PublicKeys {
  readonly publicKeys: readonly string[];
}
