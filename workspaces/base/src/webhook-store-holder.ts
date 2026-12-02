import { DeveloperError } from '@leyyo/core';
import type { WebhookStore } from './store.ts';

/** The store of the process, shared by the endpoints and the messages; not exported. */
export interface WebhookStoreHolder {
  /** Whether a store was given. */
  readonly isConfigured: boolean;
  /** The store, before it is opened; `undefined` without one. */
  readonly current: WebhookStore | undefined;
  /**
   * Takes the store once.
   * @throws {DeveloperError} `leyyo.webhook.store-set`.
   */
  use(store: WebhookStore, isStarted: boolean): void;
  /**
   * The store, opened once.
   * @throws {DeveloperError} `leyyo.webhook.no-store`.
   */
  open(): Promise<WebhookStore>;
  /** Only for tests: forgets the store. */
  $testReset(): void;
}

class WebhookStoreHolderImpl implements WebhookStoreHolder {
  private _store: WebhookStore | undefined;
  private _opened: Promise<void> | undefined;

  get isConfigured(): boolean {
    return this._store !== undefined;
  }

  get current(): WebhookStore | undefined {
    return this._store;
  }

  use(store: WebhookStore, isStarted: boolean): void {
    if (this._store !== undefined || isStarted) {
      throw new DeveloperError('leyyo.webhook.store-set', 'The store of webhooks is set already', {
        store: store.name,
        current: this._store?.name,
        hint: 'Webhooks are kept in one store per process, given once before the application starts.',
        fix: 'Call webhooks.use(store) once, in the setup of the application.',
      });
    }
    this._store = store;
  }

  async open(): Promise<WebhookStore> {
    const store = this._store;
    if (store === undefined) {
      throw new DeveloperError('leyyo.webhook.no-store', 'Webhooks have no store', {
        hint: 'Endpoints, messages and deliveries are kept in a store the application attaches, so they survive restarts and are sent once across pods.',
        fix: "import { recordsWebhookStore } from '@leyyo/webhook-records';\nwebhooks.use(recordsWebhookStore({ store: 'main' }));\nIn a test: webhooks.use(memoryWebhookStore()) of @leyyo/webhook/testing.",
      });
    }
    this._opened ??= store.open().catch((e: unknown) => {
      this._opened = undefined;
      throw e;
    });
    await this._opened;
    return store;
  }

  $testReset(): void {
    this._store = undefined;
    this._opened = undefined;
  }
}

/** The store of webhooks. */
export const webhookStoreHolder: WebhookStoreHolder = new WebhookStoreHolderImpl();
