import {
  config,
  DeveloperError,
  logger,
  schemaSteps,
  settings,
  testResets,
  type HookTransport,
} from '@leyyo/core';
import { WebhookSchemaConfig } from './config/webhook-schema.config.ts';
import { WebhookBodyTooLargeError } from './errors/webhook-body-too-large.error.ts';
import { WebhookRecordNotFoundError } from './errors/webhook-record-not-found.error.ts';
import { webhookSignature } from '@leyyo/webhook-signature';
import { eventTypeTool } from './event-type.tool.ts';
import type { WebhookHook } from './hook.ts';
import type {
  DeliveryFilter,
  WebhookAttemptRecord,
  WebhookDeliveryRecord,
  WebhookMessageRecord,
  WebhookStore,
} from './store.ts';
import { webhookIds } from './webhook-ids.ts';
import { webhookSender, type SendRound } from './webhook-sender.ts';
import { webhookStoreHolder } from './webhook-store-holder.ts';
import { WebhookSettings } from './webhook.settings.ts';

/** What `emit` takes. */
export interface EmitInput {
  /** Whose endpoints get it. */
  readonly owner: string;
  /** `<domain>.<event-name>`: `invoices.invoice-paid`. */
  readonly type: string;
  /** The data of the event, as JSON; the receiver sees it as it is, so give only what it may see. */
  readonly data: unknown;
  /** Makes the message one of its kind: a second `emit` with the key adds nothing. */
  readonly key?: string;
  /**
   * Only these endpoints of the owner get it, whatever their filters (a test call); every
   * endpoint that takes the type without it. A disabled or unknown one is left out.
   */
  readonly endpointIds?: readonly string[];
}

/** What `emit` did. */
export interface EmittedMessage {
  /** `msg_` and a UUID; the `webhook-id` of its calls. */
  readonly messageId: string;
  /** `kept` when a message with the key was there already: nothing was added. */
  readonly outcome: 'added' | 'kept';
  /** The deliveries it made: one per endpoint of the owner that takes its type. */
  readonly deliveries: number;
}

/** A list of deliveries, in the shape of every list (`pag`). */
export interface DeliveryList {
  readonly items: readonly WebhookDeliveryRecord[];
  readonly pagination: { readonly limit: number; readonly offset: number; readonly total: number };
}

export type { SendRound } from './webhook-sender.ts';

/** The page of a list without a limit, and its largest. */
const DEFAULT_PAGE = 20;
const MAX_PAGE = 100;

const log = logger.named('leyyo.webhook.Webhooks');

/** The messages of the process and their deliveries. */
export interface Webhooks {
  /**
   * The store everything is kept in; the application gives it once, before the start.
   * @throws {DeveloperError} `leyyo.webhook.store-set`.
   */
  use(store: WebhookStore): void;
  /** Attaches a hook (`WebhookHook`); only the application attaches. */
  hook(hook: WebhookHook | HookTransport): void;
  /**
   * Keeps a message and one delivery per endpoint of the owner that takes its type (paused ones
   * too, disabled ones not); the sender calls them. The body is `{ "type", "timestamp", "data" }`.
   * It does not join a transaction of the caller: a message that must leave with a record's change
   * is emitted from the record's event (the outbox of `@leyyo/entity`) with a `key` that names the
   * change: the record's id and revision, or the event id a broker carries.
   * @throws {WebhookTypeInvalidError} For a type that is not valid.
   * @throws {WebhookBodyTooLargeError} For a body over `maxBodyBytes`.
   * @throws {DeveloperError} `leyyo.webhook.invalid-input` (an empty owner or key, data that is no JSON).
   */
  emit(input: EmitInput): Promise<EmittedMessage>;
  /**
   * Sends a message again, with its `webhook-id`: to one endpoint, or to every endpoint of its owner
   * that takes its type and is not disabled. Gives the ids of the new deliveries.
   * @throws {WebhookRecordNotFoundError} `entity: 'message'` or `'endpoint'`.
   */
  replay(messageId: string, options?: { readonly endpointId?: string }): Promise<readonly string[]>;
  /** The message, or `undefined`. */
  findMessage(id: string): Promise<WebhookMessageRecord | undefined>;
  /** The delivery, or `undefined`. */
  findDelivery(id: string): Promise<WebhookDeliveryRecord | undefined>;
  /**
   * The deliveries that match the filter, the latest first. `limit` is 1 to 100 (20 by default),
   * `offset` 0 or more; a value outside is corrected, never refused (`pag.2.7`).
   */
  listDeliveries(
    filter: DeliveryFilter,
    page?: { readonly limit?: number; readonly offset?: number },
  ): Promise<DeliveryList>;
  /** The attempts of a delivery that are still kept, by their number. */
  listAttempts(deliveryId: string): Promise<readonly WebhookAttemptRecord[]>;
  /**
   * One round of the sender at `at`, by default at the store's clock (`WebhookStore.now`, else the
   * process clock): what its timer does; a test calls it too.
   */
  runDue(at?: Date): Promise<SendRound>;
  /**
   * Rounds until one finds less than a batch or the deadline passes: what a platform's scheduled
   * trigger calls where no process keeps a timer (`WebhookSettings.isTimed: false`).
   */
  tick(options?: { readonly at?: Date; readonly deadline?: Date }): Promise<SendRound>;
  /**
   * Makes the schema when `schemaSteps.isOnStart` says so, opens the store, checks the HTTP client
   * provider (it must guard addresses) and starts the sender; done by the lifecycle (`WebhookHost`).
   */
  start(): Promise<void>;
  /** Stops the sender and waits for the round that runs. */
  stop(): Promise<void>;
  /** What the schema step `webhook` would make: the plan of the store, `[]` without a store. */
  planSchema(): Promise<readonly string[]>;
  /** Makes the schema of the store (the step `webhook` of `leyyo run core.schema`). */
  applySchema(): Promise<void>;
  /**
   * The public keys (`whpk_`) of `WEBHOOK_SIGNING_KEYS`, for the receivers that check `v2a`
   * signatures with the id of their endpoint; none without the keys.
   */
  publicKeys(): readonly string[];
  /** Whether a store was given. */
  readonly isConfigured: boolean;
  /** Only for tests: forgets the store and the hooks, and stops the sender. */
  $testReset(): void;
}

class WebhooksImpl implements Webhooks {
  get isConfigured(): boolean {
    return webhookStoreHolder.isConfigured;
  }

  use(store: WebhookStore): void {
    webhookStoreHolder.use(store, webhookSender.isStarted);
  }

  hook(hook: WebhookHook | HookTransport): void {
    webhookSender.hooks.add(hook);
  }

  async emit(input: EmitInput): Promise<EmittedMessage> {
    eventTypeTool.check(input.type);
    if (input.owner.trim() === '' || input.key?.trim() === '') {
      throw this._invalid('An owner and a key of a webhook are not empty', {
        owner: input.owner,
        key: input.key,
      });
    }
    const now = new Date();
    const body = this._bodyOf(input, now);
    const limit = settings.get(WebhookSettings).maxBodyBytes;
    const sizeBytes = Buffer.byteLength(body, 'utf8');
    if (sizeBytes > limit) {
      throw new WebhookBodyTooLargeError({ sizeBytes, limitBytes: limit });
    }
    const store = await webhookStoreHolder.open();
    const message: WebhookMessageRecord = {
      id:
        input.key === undefined
          ? webhookIds.create('msg')
          : webhookIds.keyed(input.owner, input.key),
      owner: input.owner,
      type: input.type,
      body,
      ...(input.key === undefined ? {} : { key: input.key }),
      createdAt: now.toISOString(),
    };
    const only = input.endpointIds === undefined ? undefined : new Set(input.endpointIds);
    const endpoints = (await store.endpointsOf(input.owner)).filter((e) =>
      only === undefined ? eventTypeTool.matches(e.types, input.type) : only.has(e.id),
    );
    // The ids derive from the message and the endpoint: a keyed emit that finishes one that stopped
    // halfway writes the same deliveries, never a second one to an endpoint.
    const deliveries = endpoints.map((e) =>
      this._deliveryOf(message, e.id, now, webhookIds.deliveryOf(message.id, e.id)),
    );
    const outcome = await store.addMessage(message, deliveries);
    return {
      messageId: message.id,
      outcome,
      deliveries: outcome === 'added' ? deliveries.length : 0,
    };
  }

  async replay(
    messageId: string,
    options: { readonly endpointId?: string } = {},
  ): Promise<readonly string[]> {
    const store = await webhookStoreHolder.open();
    const message = await store.findMessage(messageId);
    if (message === undefined) {
      throw new WebhookRecordNotFoundError({ entity: 'message', id: messageId });
    }
    let endpointIds: readonly string[];
    if (options.endpointId === undefined) {
      endpointIds = (await store.endpointsOf(message.owner))
        .filter((e) => eventTypeTool.matches(e.types, message.type))
        .map((e) => e.id);
    } else {
      const endpoint = await store.findEndpoint(options.endpointId);
      if (endpoint?.owner !== message.owner) {
        throw new WebhookRecordNotFoundError({ entity: 'endpoint', id: options.endpointId });
      }
      endpointIds = [endpoint.id];
    }
    const now = new Date();
    const ids: string[] = [];
    for (const endpointId of endpointIds) {
      const delivery = this._deliveryOf(message, endpointId, now, webhookIds.create('dlv'));
      await store.addDelivery(delivery);
      ids.push(delivery.id);
    }
    return ids;
  }

  async findMessage(id: string): Promise<WebhookMessageRecord | undefined> {
    return (await webhookStoreHolder.open()).findMessage(id);
  }

  async findDelivery(id: string): Promise<WebhookDeliveryRecord | undefined> {
    return (await webhookStoreHolder.open()).findDelivery(id);
  }

  async listDeliveries(
    filter: DeliveryFilter,
    page: { readonly limit?: number; readonly offset?: number } = {},
  ): Promise<DeliveryList> {
    const store = await webhookStoreHolder.open();
    const limit = Math.min(MAX_PAGE, Math.max(1, Math.trunc(page.limit ?? DEFAULT_PAGE)));
    const offset = Math.max(0, Math.trunc(page.offset ?? 0));
    const found = await store.listDeliveries(filter, { limit, offset });
    return { items: found.items, pagination: { limit, offset, total: found.total } };
  }

  async listAttempts(deliveryId: string): Promise<readonly WebhookAttemptRecord[]> {
    return (await webhookStoreHolder.open()).listAttempts(deliveryId);
  }

  publicKeys(): readonly string[] {
    return webhookSender.signingKeys().map((k) => webhookSignature.publicKeyOf(k));
  }

  runDue(at?: Date): Promise<SendRound> {
    return webhookSender.runDue(at);
  }

  tick(options: { readonly at?: Date; readonly deadline?: Date } = {}): Promise<SendRound> {
    return webhookSender.tick(options);
  }

  async start(): Promise<void> {
    const store = webhookStoreHolder.current;
    if (store === undefined || webhookSender.isStarted) {
      return;
    }
    // Only a store with a schema of its own asks the config, so a store of a test needs none.
    if (
      store.applySchema !== undefined &&
      schemaSteps.isOnStart(config.get(WebhookSchemaConfig).onStart)
    ) {
      await store.applySchema();
    }
    await webhookStoreHolder.open();
    webhookSender.start();
    log.info('started', {
      store: store.name,
      isTimed: settings.get(WebhookSettings).isTimed,
    });
  }

  stop(): Promise<void> {
    return webhookSender.stop();
  }

  async planSchema(): Promise<readonly string[]> {
    return (await webhookStoreHolder.current?.planSchema?.()) ?? [];
  }

  async applySchema(): Promise<void> {
    await webhookStoreHolder.current?.applySchema?.();
  }

  $testReset(): void {
    webhookSender.$testReset();
    webhookStoreHolder.$testReset();
  }

  /** The body of a message: the envelope of the spec as JSON. */
  private _bodyOf(input: EmitInput, now: Date): string {
    let body: string;
    try {
      body = JSON.stringify({ type: input.type, timestamp: now.toISOString(), data: input.data });
    } catch (e) {
      throw this._invalid('The data of a webhook is JSON', { type: input.type, cause: e });
    }
    if (input.data === undefined) {
      throw this._invalid('The data of a webhook is JSON', { type: input.type });
    }
    return body;
  }

  /** A new delivery of a message, due now. */
  private _deliveryOf(
    message: WebhookMessageRecord,
    endpointId: string,
    now: Date,
    id: string,
  ): WebhookDeliveryRecord {
    return {
      id,
      messageId: message.id,
      endpointId,
      owner: message.owner,
      status: 'pending',
      attempt: 0,
      nextAt: now.toISOString(),
      createdAt: now.toISOString(),
    };
  }

  private _invalid(message: string, params: Record<string, unknown>): DeveloperError {
    return new DeveloperError('leyyo.webhook.invalid-input', message, {
      ...params,
      hint: 'A message belongs to an owner, has a type and JSON data, and a key, when given, names what it is about.',
      fix: "webhooks.emit({ owner: orgId, type: 'invoices.invoice-paid', data: { invoiceId }, key: `invoice-paid:${invoiceId}` })",
    });
  }
}

/** The webhooks of the process: `webhooks.emit({ owner, type, data })`. */
export const webhooks: Webhooks = new WebhooksImpl();

// The step `webhook` of `leyyo run core.schema`, the one deploy step of every package's schema.
schemaSteps.add({
  name: 'webhook',
  plan: () => webhooks.planSchema(),
  apply: () => webhooks.applySchema(),
});

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.webhook.webhooks', () => {
  webhooks.$testReset();
});
