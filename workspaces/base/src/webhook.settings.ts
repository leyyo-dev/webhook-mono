import { Field, Settings } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';

/**
 * How webhooks are sent; changeable while the application runs:
 * `{ "leyyo.webhook.WebhookSettings": { "pauseAfter": 5 } }`.
 */
@Settings(FQN)
export class WebhookSettings {
  /**
   * Whether the sender keeps a timer of its own in the process (`true`, the default). `false` on a
   * platform without a long-running process: its scheduled trigger calls `webhooks.tick(...)`.
   */
  @Field('boolean')
  isTimed = true;
  /** The wait between two rounds that found less than a batch, in milliseconds. */
  @Field('leyyo.core.Integer')
  intervalMs = 1000;
  /** The deliveries one round claims, at least 1. */
  @Field('leyyo.core.Integer')
  batchSize = 100;
  /** The deliveries one pod sends at the same time, at least 1. */
  @Field('leyyo.core.Integer')
  concurrency = 10;
  /** The deliveries one pod sends to one endpoint at the same time, at least 1. */
  @Field('leyyo.core.Integer')
  perEndpoint = 4;
  /**
   * How long a claim holds, in milliseconds; longer than `timeoutMs`. A pod that died holds its
   * deliveries until their claims end; then another pod sends them again.
   */
  @Field('leyyo.core.Integer')
  leaseMs = 60_000;
  /** The time limit of one call to a receiver, in milliseconds. */
  @Field('leyyo.core.Integer')
  timeoutMs = 15_000;
  /**
   * The waits after each failed try, in milliseconds: one try more than waits. Svix's schedule by
   * default: 5 s, 5 min, 30 min, 2 h, 5 h, 10 h, 10 h (8 tries over about a day).
   */
  @Field('leyyo.core.Integer[]')
  schedule: number[] = [5_000, 300_000, 1_800_000, 7_200_000, 18_000_000, 36_000_000, 36_000_000];
  /** The spread of a wait, either way, as a part of it (0.1 is ±10 %). */
  @Field('number')
  jitter = 0.1;
  /** Dead deliveries in a row after which an endpoint is paused, at least 1. */
  @Field('leyyo.core.Integer')
  pauseAfter = 3;
  /** How long such a pause lasts, in milliseconds. */
  @Field('leyyo.core.Integer')
  pauseMs = 1_800_000;
  /** How long an endpoint may fail without a success before it is disabled, in milliseconds. */
  @Field('leyyo.core.Integer')
  disableAfterMs = 432_000_000;
  /** How long the attempts of a delivery are kept, in milliseconds. */
  @Field('leyyo.core.Integer')
  attemptTtlMs = 604_800_000;
  /**
   * How long a message and its deliveries are kept once every delivery is done, in milliseconds
   * (30 days); a delivery that still waits is never removed. After it the message can no longer be
   * replayed, and a key it was emitted with sends again.
   */
  @Field('leyyo.core.Integer')
  messageTtlMs = 2_592_000_000;
  /** The largest body of a message, in bytes. */
  @Field('leyyo.core.Integer')
  maxBodyBytes = 262_144;
  /** How long the previous secret still signs after a rotation, in milliseconds. */
  @Field('leyyo.core.Integer')
  rotationMs = 86_400_000;
  /** The `user-agent` of the calls. */
  @Field('string')
  userAgent = 'leyyo-webhook';
  /** Whether an endpoint may use `http`; only for local development. */
  @Field('boolean')
  allowHttp = false;
  /**
   * Host names an endpoint may have although they are not public, compared without case (an
   * internal receiver the application trusts); the calls to them skip the address guard too.
   */
  @Field('string[]')
  allowHosts: string[] = [];
}
