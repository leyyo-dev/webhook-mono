import { Injectable, OnDrain, OnVerify } from '@leyyo/core';
import { webhookReceivers } from './webhook-receivers.ts';

/**
 * Puts the stores of webhook ids into the lifecycle: with the checks of the start (`@OnVerify`),
 * before any port is opened, it checks the store names the routes use and opens the stores (a
 * missing table, an unknown name or a memory store that may not run stops the start); at drain it
 * stops their work.
 */
@Injectable()
export class WebhookReceiverHost {
  /** Checks the names the routes use and opens the stores. */
  @OnVerify()
  async open(): Promise<void> {
    await webhookReceivers.open();
  }

  /** Stops the work of the stores. */
  @OnDrain()
  async stop(): Promise<void> {
    await webhookReceivers.stop();
  }
}
