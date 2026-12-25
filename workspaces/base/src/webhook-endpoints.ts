import { settings } from '@leyyo/core';
import type { CreatedEndpoint, RotatedSecret } from '@leyyo/webhook-types';
import { endpointSecrets } from './endpoint-secrets.ts';
import { endpointUrlTool } from './endpoint-url.tool.ts';
import { WebhookRecordNotFoundError } from './errors/webhook-record-not-found.error.ts';
import { eventTypeTool } from './event-type.tool.ts';
import type {
  EndpointCondition,
  EndpointPatch,
  WebhookEndpoint,
  WebhookEndpointRecord,
  WebhookStore,
} from './store.ts';
import { webhookIds } from './webhook-ids.ts';
import { webhookStoreHolder } from './webhook-store-holder.ts';
import { WebhookSettings } from './webhook.settings.ts';

/** What `create` takes. */
export interface CreateEndpointInput {
  readonly owner: string;
  readonly url: string;
  /** The event types it gets: a type, `<domain>.*` or `*`. */
  readonly types: readonly string[];
  readonly description?: string;
}

/** What `update` changes; a field left out stays. */
export interface UpdateEndpointInput {
  readonly url?: string;
  readonly types?: readonly string[];
  /** `null` clears it. */
  readonly description?: string | null;
}

/** A list of endpoints, in the shape of every list (`pag`). */
export interface EndpointList {
  readonly items: readonly WebhookEndpoint[];
  readonly pagination: { readonly limit: number; readonly offset: number; readonly total: number };
}

/** The fields of a record that never leave the package. */
const SECRET_FIELDS = new Set(['secret', 'previousSecret', 'previousUntil']);

/** The page of a list without a limit, and its largest. */
const DEFAULT_PAGE = 20;
const MAX_PAGE = 100;

/**
 * The endpoints that owners register. The owner of a call is the service's business: it checks
 * that the caller may act on the endpoint (`endpoint.owner`) before it calls these.
 */
export interface WebhookEndpoints {
  /**
   * Registers an endpoint, `active`, with a new secret shown only here.
   * @throws {WebhookUrlInvalidError} For a URL the rules refuse.
   * @throws {WebhookTypeInvalidError} For a filter that is not valid, or none.
   */
  create(input: CreateEndpointInput): Promise<CreatedEndpoint>;
  /**
   * Changes the URL, the filters or the description.
   * @throws {WebhookRecordNotFoundError} `entity: 'endpoint'`.
   */
  update(id: string, input: UpdateEndpointInput): Promise<WebhookEndpoint>;
  /**
   * Gives the endpoint a new secret, shown only here; the previous one signs too for `rotationMs`
   * of `WebhookSettings`, so the receiver can switch without losing a call.
   */
  rotateSecret(id: string): Promise<RotatedSecret>;
  /** Keeps its deliveries waiting: for `ms`, or until `resume` without it. */
  pause(id: string, options?: { readonly ms?: number }): Promise<WebhookEndpoint>;
  /** Makes it `active` again, its failures forgotten; the deliveries it held are due at once. */
  resume(id: string): Promise<WebhookEndpoint>;
  /** Disables it (`disabledReason: 'owner'`): its waiting deliveries die; `resume` enables it. */
  disable(id: string): Promise<WebhookEndpoint>;
  /** Removes it; its waiting deliveries die. `false` when there was none. */
  remove(id: string): Promise<boolean>;
  /** The endpoint, or `undefined`. */
  find(id: string): Promise<WebhookEndpoint | undefined>;
  /**
   * The endpoints of an owner, the oldest first. `limit` is 1 to 100 (20 by default), `offset` 0
   * or more; a value outside is corrected, never refused (`pag.2.7`).
   */
  list(
    owner: string,
    page?: { readonly limit?: number; readonly offset?: number },
  ): Promise<EndpointList>;
}

class WebhookEndpointsImpl implements WebhookEndpoints {
  async create(input: CreateEndpointInput): Promise<CreatedEndpoint> {
    const url = endpointUrlTool.check(input.url);
    const types = eventTypeTool.checkFilters(input.types);
    const store = await webhookStoreHolder.open();
    const secret = endpointSecrets.create();
    const now = new Date().toISOString();
    const record: WebhookEndpointRecord = {
      id: webhookIds.create('ep'),
      owner: input.owner,
      url,
      types,
      status: 'active',
      failureStreak: 0,
      ...(input.description === undefined ? {} : { description: input.description }),
      secret: secret.stored,
      createdAt: now,
      updatedAt: now,
    };
    await store.addEndpoint(record);
    return { endpoint: this._viewOf(record), secret: secret.plain };
  }

  async update(id: string, input: UpdateEndpointInput): Promise<WebhookEndpoint> {
    const patch: EndpointPatch = {
      ...(input.url === undefined ? {} : { url: endpointUrlTool.check(input.url) }),
      ...(input.types === undefined ? {} : { types: eventTypeTool.checkFilters(input.types) }),
      ...(input.description === undefined ? {} : { description: input.description }),
      updatedAt: new Date().toISOString(),
    };
    return this._viewOf(await this._update(await webhookStoreHolder.open(), id, patch));
  }

  async rotateSecret(id: string): Promise<RotatedSecret> {
    const store = await webhookStoreHolder.open();
    const secret = endpointSecrets.create();
    let current = await this._get(store, id);
    // Another rotation in between was given out too: the secret it wrote becomes the previous one.
    while (current.secret !== secret.stored) {
      const now = Date.now();
      const patch: EndpointPatch = {
        secret: secret.stored,
        previousSecret: current.secret,
        previousUntil: new Date(now + settings.get(WebhookSettings).rotationMs).toISOString(),
        updatedAt: new Date(now).toISOString(),
      };
      current = await this._update(store, id, patch, { secret: current.secret });
    }
    return { secret: secret.plain };
  }

  async pause(id: string, options: { readonly ms?: number } = {}): Promise<WebhookEndpoint> {
    const now = Date.now();
    const patch: EndpointPatch = {
      status: 'paused',
      pausedUntil:
        options.ms === undefined ? null : new Date(now + Math.max(0, options.ms)).toISOString(),
      disabledReason: null,
      updatedAt: new Date(now).toISOString(),
    };
    return this._viewOf(await this._update(await webhookStoreHolder.open(), id, patch));
  }

  async resume(id: string): Promise<WebhookEndpoint> {
    const patch: EndpointPatch = {
      status: 'active',
      pausedUntil: null,
      disabledReason: null,
      failureStreak: 0,
      failingSince: null,
      updatedAt: new Date().toISOString(),
    };
    const store = await webhookStoreHolder.open();
    const resumed = await this._update(store, id, patch);
    // After the endpoint: a round that runs meanwhile sees it active.
    await store.releaseHeld?.(id, store.now === undefined ? new Date() : await store.now());
    return this._viewOf(resumed);
  }

  async disable(id: string): Promise<WebhookEndpoint> {
    const patch: EndpointPatch = {
      status: 'disabled',
      pausedUntil: null,
      disabledReason: 'owner',
      updatedAt: new Date().toISOString(),
    };
    return this._viewOf(await this._update(await webhookStoreHolder.open(), id, patch));
  }

  async remove(id: string): Promise<boolean> {
    const store = await webhookStoreHolder.open();
    return store.removeEndpoint(id);
  }

  async find(id: string): Promise<WebhookEndpoint | undefined> {
    const store = await webhookStoreHolder.open();
    const found = await store.findEndpoint(id);
    return found === undefined ? undefined : this._viewOf(found);
  }

  async list(
    owner: string,
    page: { readonly limit?: number; readonly offset?: number } = {},
  ): Promise<EndpointList> {
    const store = await webhookStoreHolder.open();
    const limit = Math.min(MAX_PAGE, Math.max(1, Math.trunc(page.limit ?? DEFAULT_PAGE)));
    const offset = Math.max(0, Math.trunc(page.offset ?? 0));
    const found = await store.listEndpoints(owner, { limit, offset });
    return {
      items: found.items.map((r) => this._viewOf(r)),
      pagination: { limit, offset, total: found.total },
    };
  }

  /** The endpoint, or `WebhookRecordNotFoundError`. */
  private async _get(store: WebhookStore, id: string): Promise<WebhookEndpointRecord> {
    const found = await store.findEndpoint(id);
    if (found === undefined) {
      throw new WebhookRecordNotFoundError({ entity: 'endpoint', id });
    }
    return found;
  }

  /** Writes the patch, or `WebhookRecordNotFoundError`. */
  private async _update(
    store: WebhookStore,
    id: string,
    patch: EndpointPatch,
    only?: EndpointCondition,
  ): Promise<WebhookEndpointRecord> {
    const updated = await store.updateEndpoint(id, patch, only);
    if (updated === undefined) {
      throw new WebhookRecordNotFoundError({ entity: 'endpoint', id });
    }
    return updated;
  }

  /** The endpoint without its secrets. */
  private _viewOf(record: WebhookEndpointRecord): WebhookEndpoint {
    return Object.fromEntries(
      Object.entries(record).filter(([key]) => !SECRET_FIELDS.has(key)),
    ) as unknown as WebhookEndpoint;
  }
}

/** The endpoints of webhooks: `webhookEndpoints.create({ owner, url, types })`. */
export const webhookEndpoints: WebhookEndpoints = new WebhookEndpointsImpl();
