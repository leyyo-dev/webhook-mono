import { DeveloperError, UnauthorizedError, type HandlerContext } from '@leyyo/core';
import { HttpList } from '@leyyo/common-http';
import {
  WebhookRecordNotFoundError,
  webhookEndpoints,
  webhooks,
  type WebhookDeliveryRecord,
} from '@leyyo/webhook';
import type {
  CreatedEndpoint,
  PublicKeys,
  QueuedDeliveries,
  RotatedSecret,
  WebhookAttempt,
  WebhookDelivery,
  WebhookEndpoint,
  WebhookMessage,
} from '@leyyo/webhook-types';
import {
  WebhookDeliveryApi,
  WebhookEndpointApi,
  type CreateEndpointBody,
  type DeliveryPath,
  type EndpointDeliveriesQuery,
  type EndpointListQuery,
  type EndpointPath,
  type MessageDeliveriesQuery,
  type MessagePath,
  type PauseEndpointBody,
  type ReplayBody,
  type UpdateEndpointBody,
} from './api.ts';

/**
 * Who owns what the call acts on: a tenant, an app or a user, found in the call (its claims, its
 * caller). `undefined` answers 401 `UnauthorizedError`.
 */
export type WebhookOwnerOf = (
  ctx: HandlerContext | undefined,
) => string | undefined | Promise<string | undefined>;

/** Options of `WebhookControllers`. */
export interface WebhookControllerOptions {
  /**
   * Required: the owner of the call (`WebhookOwnerOf`), found in its claims or its caller; never
   * taken from the body. `undefined` answers 401.
   */
  readonly ownerOf: (
    ctx: HandlerContext | undefined,
  ) => string | undefined | Promise<string | undefined>;
  /** The event type of the message `send-test` sends; `webhooks.test-sent` by default. */
  readonly testType?: string;
}

/** The page of a list without a limit. */
const DEFAULT_PAGE = 20;

/** The fields of a delivery that only its senders and its store use. */
const INTERNAL_FIELDS: ReadonlySet<string> = new Set(['claimedBy', 'claimedUntil', 'heldUntil']);

/** The records of a call, read only when the owner of the call owns them. */
class OwnedRecords {
  private readonly _ownerOf: WebhookOwnerOf;

  constructor(ownerOf: WebhookOwnerOf) {
    this._ownerOf = ownerOf;
  }

  /**
   * The owner of the call.
   * @throws {UnauthorizedError} When the call has none.
   */
  async owner(ctx: HandlerContext | undefined): Promise<string> {
    const owner = await this._ownerOf(ctx);
    if (owner === undefined || owner === '') {
      throw new UnauthorizedError('The call has no owner of webhooks');
    }
    return owner;
  }

  /** The endpoint, when the owner owns it; else 404. */
  async endpoint(id: string, owner: string): Promise<WebhookEndpoint> {
    const found = await webhookEndpoints.find(id);
    if (found?.owner !== owner) {
      throw new WebhookRecordNotFoundError({ entity: 'endpoint', id });
    }
    return found;
  }

  /** The message, when the owner owns it; else 404. */
  async message(id: string, owner: string): Promise<WebhookMessage> {
    const found = await webhooks.findMessage(id);
    if (found?.owner !== owner) {
      throw new WebhookRecordNotFoundError({ entity: 'message', id });
    }
    return found;
  }

  /** The delivery, when the owner owns it; else 404. */
  async delivery(id: string, owner: string): Promise<WebhookDelivery> {
    const found = await webhooks.findDelivery(id);
    if (found?.owner !== owner) {
      throw new WebhookRecordNotFoundError({ entity: 'delivery', id });
    }
    return this.deliveryView(found);
  }

  /** A delivery without the claim of the pod that sends it and without the mark of a held one. */
  deliveryView(record: WebhookDeliveryRecord): WebhookDelivery {
    return Object.fromEntries(
      Object.entries(record).filter(([key]) => !INTERNAL_FIELDS.has(key)),
    ) as unknown as WebhookDelivery;
  }

  /** The page of a query, as the lists of `@leyyo/webhook` take it. */
  pageOf(input: { readonly limit?: number; readonly offset?: number }): {
    limit: number;
    offset: number;
  } {
    return { limit: input.limit ?? DEFAULT_PAGE, offset: input.offset ?? 0 };
  }
}

/**
 * The routes of `WebhookEndpointApi` and `WebhookDeliveryApi` on `@leyyo/webhook`, for the owner
 * `ownerOf` finds in each call. The application declares the two classes, with its own security
 * and FQNs, so the routes are its own:
 *
 * ```ts
 * const hooks = WebhookControllers({
 *   ownerOf: () => asl.find(AUTH_CLAIMS)?.['org'] as string | undefined,
 * });
 *
 * @Controller() @Authenticate() export class HookEndpointsController extends hooks.endpoints {}
 * @Controller() @Authenticate() export class HookDeliveriesController extends hooks.deliveries {}
 * ```
 * @throws {DeveloperError} `leyyo.webhook.http.no-owner-of` without `options.ownerOf`.
 */
export function WebhookControllers(options: WebhookControllerOptions): {
  /** Serves `WebhookEndpointApi`. */
  readonly endpoints: typeof WebhookEndpointApi;
  /** Serves `WebhookDeliveryApi`. */
  readonly deliveries: typeof WebhookDeliveryApi;
} {
  const given = options as Partial<WebhookControllerOptions> | undefined;
  if (typeof given?.ownerOf !== 'function') {
    throw new DeveloperError(
      'leyyo.webhook.http.no-owner-of',
      'WebhookControllers(...) needs options.ownerOf',
      {
        hint: 'Every route acts for the owner of its call; taking the owner from the body would let any caller read and change the endpoints of another.',
        fix: "WebhookControllers({ ownerOf: () => asl.find(AUTH_CLAIMS)?.['org'] as string | undefined })",
      },
    );
  }
  const records = new OwnedRecords(given.ownerOf);
  const testType = given.testType ?? 'webhooks.test-sent';

  class WebhookEndpointControllerBase extends WebhookEndpointApi {
    /**
     *
     */
    override async endpoints(
      input: EndpointListQuery,
      ctx?: HandlerContext,
    ): Promise<HttpList<WebhookEndpoint>> {
      const owner = await records.owner(ctx);
      const { items, pagination } = await webhookEndpoints.list(owner, records.pageOf(input));
      return HttpList.of(items, pagination);
    }

    /**
     *
     */
    override async create(
      input: CreateEndpointBody,
      ctx?: HandlerContext,
    ): Promise<CreatedEndpoint> {
      const owner = await records.owner(ctx);
      return webhookEndpoints.create({
        owner,
        url: input.url,
        types: input.types,
        ...(input.description === undefined ? {} : { description: input.description }),
      });
    }

    /**
     *
     */
    override async endpoint(input: EndpointPath, ctx?: HandlerContext): Promise<WebhookEndpoint> {
      return records.endpoint(input.endpointId, await records.owner(ctx));
    }

    /**
     *
     */
    override async update(
      input: UpdateEndpointBody,
      ctx?: HandlerContext,
    ): Promise<WebhookEndpoint> {
      await records.endpoint(input.endpointId, await records.owner(ctx));
      return webhookEndpoints.update(input.endpointId, {
        ...(input.url === undefined ? {} : { url: input.url }),
        ...(input.types === undefined ? {} : { types: input.types }),
        ...(input.description === undefined ? {} : { description: input.description }),
      });
    }

    /**
     *
     */
    override async remove(input: EndpointPath, ctx?: HandlerContext): Promise<void> {
      await records.endpoint(input.endpointId, await records.owner(ctx));
      await webhookEndpoints.remove(input.endpointId);
    }

    /**
     *
     */
    override async pause(input: PauseEndpointBody, ctx?: HandlerContext): Promise<WebhookEndpoint> {
      await records.endpoint(input.endpointId, await records.owner(ctx));
      return webhookEndpoints.pause(
        input.endpointId,
        input.ms === undefined ? {} : { ms: input.ms },
      );
    }

    /**
     *
     */
    override async resume(input: EndpointPath, ctx?: HandlerContext): Promise<WebhookEndpoint> {
      await records.endpoint(input.endpointId, await records.owner(ctx));
      return webhookEndpoints.resume(input.endpointId);
    }

    /**
     *
     */
    override async disable(input: EndpointPath, ctx?: HandlerContext): Promise<WebhookEndpoint> {
      await records.endpoint(input.endpointId, await records.owner(ctx));
      return webhookEndpoints.disable(input.endpointId);
    }

    /**
     *
     */
    override async rotateSecret(input: EndpointPath, ctx?: HandlerContext): Promise<RotatedSecret> {
      await records.endpoint(input.endpointId, await records.owner(ctx));
      return webhookEndpoints.rotateSecret(input.endpointId);
    }

    /**
     *
     */
    override async sendTest(input: EndpointPath, ctx?: HandlerContext): Promise<QueuedDeliveries> {
      const owner = await records.owner(ctx);
      await records.endpoint(input.endpointId, owner);
      const { messageId } = await webhooks.emit({
        owner,
        type: testType,
        data: { endpointId: input.endpointId, sentAt: new Date().toISOString() },
        endpointIds: [input.endpointId],
      });
      const { items } = await webhooks.listDeliveries({ messageId }, { limit: 100 });
      return { messageId, deliveryIds: items.map((d) => d.id) };
    }
  }

  class WebhookDeliveryControllerBase extends WebhookDeliveryApi {
    /**
     *
     */
    // The keys are the service's, not an owner's; the class's security decides who reads them.
    override publicKeys(): Promise<PublicKeys> {
      return Promise.resolve({ publicKeys: webhooks.publicKeys() });
    }

    /**
     *
     */
    override async endpointDeliveries(
      input: EndpointDeliveriesQuery,
      ctx?: HandlerContext,
    ): Promise<HttpList<WebhookDelivery>> {
      const owner = await records.owner(ctx);
      await records.endpoint(input.endpointId, owner);
      const { items, pagination } = await webhooks.listDeliveries(
        {
          owner,
          endpointId: input.endpointId,
          ...(input.status === undefined ? {} : { status: input.status }),
        },
        records.pageOf(input),
      );
      return HttpList.of(
        items.map((d) => records.deliveryView(d)),
        pagination,
      );
    }

    /**
     *
     */
    override async message(input: MessagePath, ctx?: HandlerContext): Promise<WebhookMessage> {
      return records.message(input.messageId, await records.owner(ctx));
    }

    /**
     *
     */
    override async messageDeliveries(
      input: MessageDeliveriesQuery,
      ctx?: HandlerContext,
    ): Promise<HttpList<WebhookDelivery>> {
      const owner = await records.owner(ctx);
      await records.message(input.messageId, owner);
      const { items, pagination } = await webhooks.listDeliveries(
        { owner, messageId: input.messageId },
        records.pageOf(input),
      );
      return HttpList.of(
        items.map((d) => records.deliveryView(d)),
        pagination,
      );
    }

    /**
     *
     */
    override async replay(input: ReplayBody, ctx?: HandlerContext): Promise<QueuedDeliveries> {
      const owner = await records.owner(ctx);
      await records.message(input.messageId, owner);
      if (input.endpointId !== undefined) {
        await records.endpoint(input.endpointId, owner);
      }
      const deliveryIds = await webhooks.replay(
        input.messageId,
        input.endpointId === undefined ? {} : { endpointId: input.endpointId },
      );
      return { messageId: input.messageId, deliveryIds };
    }

    /**
     *
     */
    override async delivery(input: DeliveryPath, ctx?: HandlerContext): Promise<WebhookDelivery> {
      return records.delivery(input.deliveryId, await records.owner(ctx));
    }

    /**
     *
     */
    override async attempts(
      input: DeliveryPath,
      ctx?: HandlerContext,
    ): Promise<HttpList<WebhookAttempt>> {
      await records.delivery(input.deliveryId, await records.owner(ctx));
      return HttpList.of(await webhooks.listAttempts(input.deliveryId));
    }
  }
  return { endpoints: WebhookEndpointControllerBase, deliveries: WebhookDeliveryControllerBase };
}
