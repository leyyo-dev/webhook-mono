import { drainNeeds, Injectable, OnDrain, OnReady } from '@leyyo/core';
import { webhooks } from './webhooks.ts';

/** How long the drain waits for the round that runs: within the default force exit (10 s). */
const DRAIN_MS = 5_000;

/**
 * Puts webhooks into the lifecycle: the sender starts when the application gets ready and stops
 * when it drains. Without a store it starts nothing.
 */
@Injectable()
export class WebhookHost {
  /** Opens the store, checks the HTTP client and starts the sender. */
  @OnReady()
  async start(): Promise<void> {
    if (webhooks.isConfigured) {
      drainNeeds.need('webhook', DRAIN_MS);
    }
    await webhooks.start();
  }

  /** Stops the sender and waits for the round that runs. */
  @OnDrain({ timeoutMs: DRAIN_MS })
  async stop(): Promise<void> {
    await webhooks.stop();
  }
}
