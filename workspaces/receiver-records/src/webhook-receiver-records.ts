import { DeveloperError } from '@leyyo/core';
import { webhookReceivers } from '@leyyo/webhook-receiver';
import {
  recordsWebhookIdStore,
  type RecordsWebhookIdStore,
  type RecordsWebhookIdStoreOptions,
} from './records-webhook-id-store.ts';

/** Where the receiver keeps its webhook ids on `@leyyo/record`, and how often ended ones go. */
export type WebhookReceiverRecordsOptions = RecordsWebhookIdStoreOptions;

/**
 * The setup of a store of webhook ids on the system records of `@leyyo/record`:
 * `WebhookReceiverRecords.create().configure({ store: 'main' }).attach()`; then
 * `@VerifyWebhook(...)` (its `ids`, `main` by default) runs a message once across every pod.
 */
export class WebhookReceiverRecords {
  private _options: WebhookReceiverRecordsOptions | undefined;

  private constructor(private readonly _name: string) {}

  /** Starts the setup of the store of webhook ids of a name (`main` by default). */
  static create(name = 'main'): WebhookReceiverRecords {
    return new WebhookReceiverRecords(name);
  }

  /**
   * Names the record store and the tuning of the removal of ended ids.
   * @throws {DeveloperError} `leyyo.webhook.receiver.records.configured` when called twice.
   */
  configure(options: WebhookReceiverRecordsOptions): this {
    if (this._options !== undefined) {
      throw new DeveloperError(
        'leyyo.webhook.receiver.records.configured',
        `The store ${this._name} of webhook ids is configured`,
        { name: this._name, fix: 'Call configure once per setup.' },
      );
    }
    this._options = options;
    return this;
  }

  /**
   * Adds the store to `webhookReceivers`; `WebhookReceiverHost` opens it in the start.
   * @throws {DeveloperError} `leyyo.webhook.receiver.records.not-configured` without
   * `configure`, `leyyo.webhook.receiver.records.invalid-number`, and the errors of
   * `webhookReceivers.attach`.
   */
  attach(): RecordsWebhookIdStore {
    const options = this._options;
    if (options === undefined) {
      throw new DeveloperError(
        'leyyo.webhook.receiver.records.not-configured',
        `The store ${this._name} of webhook ids names no record store`,
        {
          name: this._name,
          fix: `WebhookReceiverRecords.create('${this._name}').configure({ store: 'main' }).attach()`,
        },
      );
    }
    const store = recordsWebhookIdStore(options);
    webhookReceivers.attach(this._name, store);
    return store;
  }
}
