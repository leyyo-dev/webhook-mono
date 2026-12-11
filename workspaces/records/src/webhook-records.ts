import { DeveloperError } from '@leyyo/core';
import { webhooks } from '@leyyo/webhook';
import {
  recordsWebhookStore,
  type RecordsWebhookStore,
  type RecordsWebhookStoreOptions,
} from './records-webhook-store.ts';

/** Where webhooks keep their records on `@leyyo/record`: the record store and the clock refresh. */
export type WebhookRecordsOptions = RecordsWebhookStoreOptions;

/**
 * The setup of the webhook store on the system records of `@leyyo/record`:
 * `WebhookRecords.create().configure({ store: 'main' }).attach()`; then `webhooks.emit(...)` and
 * `webhookEndpoints` keep their records in that record store. Webhooks run on the store `main`.
 */
export class WebhookRecords {
  private _options: WebhookRecordsOptions | undefined;

  private constructor(private readonly _name: string) {}

  /** Starts the setup of the webhook store of a name (`main` by default). */
  static create(name = 'main'): WebhookRecords {
    return new WebhookRecords(name);
  }

  /**
   * Names the record store and the clock refresh.
   * @throws {DeveloperError} `leyyo.webhook.records.configured` when called twice.
   */
  configure(options: WebhookRecordsOptions): this {
    if (this._options !== undefined) {
      throw new DeveloperError(
        'leyyo.webhook.records.configured',
        `The webhook store ${this._name} is configured`,
        { name: this._name, fix: 'Call configure once per setup.' },
      );
    }
    this._options = options;
    return this;
  }

  /**
   * Adds the store to `webhooks` (`webhooks.attach(name, store)`); it opens with the application
   * (`WebhookHost`), and the record store is found then.
   * @throws {DeveloperError} `leyyo.webhook.records.not-configured` without `configure`, and the
   * errors of `webhooks.attach`.
   */
  attach(): RecordsWebhookStore {
    const options = this._options;
    if (options === undefined) {
      throw new DeveloperError(
        'leyyo.webhook.records.not-configured',
        `The webhook store ${this._name} names no record store`,
        {
          name: this._name,
          fix: `WebhookRecords.create('${this._name}').configure({ store: 'main' }).attach()`,
        },
      );
    }
    const store = recordsWebhookStore(options);
    webhooks.attach(this._name, store);
    return store;
  }
}
