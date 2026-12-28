import { Field, Fqn, Input, Output } from '@leyyo/core';
import type { HttpList } from '@leyyo/common-http';
import {
  Body,
  contract,
  Delete,
  Get,
  HttpApi,
  PageQuery,
  Patch,
  Path,
  Post,
  Query,
  Status,
} from '@leyyo/common-http';
import type {
  CreatedEndpoint,
  CreateEndpointRequest,
  DeliveryStatus,
  PauseEndpointRequest,
  PublicKeys,
  QueuedDeliveries,
  ReplayRequest,
  RotatedSecret,
  UpdateEndpointRequest,
  WebhookAttempt,
  WebhookDelivery,
  WebhookEndpoint,
  WebhookMessage,
} from '@leyyo/webhook-types';
import { FQN } from './leyyo/namespace.ts';

/** An endpoint named in the path. */
export class EndpointPath {
  @Path()
  @Field('leyyo.core.PlainText')
  endpointId!: string;
}

/** A message named in the path. */
export class MessagePath {
  @Path()
  @Field('leyyo.core.PlainText')
  messageId!: string;
}

/** A delivery named in the path. */
export class DeliveryPath {
  @Path()
  @Field('leyyo.core.PlainText')
  deliveryId!: string;
}

/** The endpoints of the owner, a page at a time. */
export class EndpointListQuery extends PageQuery {}

/** Registers an endpoint; its owner comes from the call. */
export class CreateEndpointBody implements CreateEndpointRequest {
  @Body()
  @Field('leyyo.core.PlainText')
  url!: string;
  @Body()
  @Field('leyyo.core.PlainText[]')
  types!: string[];
  @Body()
  @Field('leyyo.core.PlainText | undefined')
  description?: string;
}

/** Changes an endpoint: a field left out stays, a `null` description is cleared. */
export class UpdateEndpointBody implements UpdateEndpointRequest {
  @Path()
  @Field('leyyo.core.PlainText')
  endpointId!: string;
  @Body()
  @Field('leyyo.core.PlainText | undefined')
  url?: string;
  @Body()
  @Field('leyyo.core.PlainText[] | undefined')
  types?: string[];
  @Body()
  @Field('leyyo.core.PlainText | null | undefined')
  description?: string | null;
}

/** Pauses an endpoint: for `ms`, or until it is resumed without it. */
export class PauseEndpointBody implements PauseEndpointRequest {
  @Path()
  @Field('leyyo.core.PlainText')
  endpointId!: string;
  @Body()
  @Field('leyyo.core.Integer | undefined')
  ms?: number;
}

/** The deliveries of an endpoint, the latest first, of one status or all. */
export class EndpointDeliveriesQuery extends PageQuery {
  @Path()
  @Field('leyyo.core.PlainText')
  endpointId!: string;
  @Query()
  @Field("'pending' | 'failed' | 'succeeded' | 'dead' | undefined")
  status?: DeliveryStatus;
}

/** The deliveries of a message, the latest first. */
export class MessageDeliveriesQuery extends PageQuery {
  @Path()
  @Field('leyyo.core.PlainText')
  messageId!: string;
}

/** Sends a message again: to one endpoint, or to every endpoint that takes it. */
export class ReplayBody implements ReplayRequest {
  @Path()
  @Field('leyyo.core.PlainText')
  messageId!: string;
  @Body()
  @Field('leyyo.core.PlainText | undefined')
  endpointId?: string;
}

/**
 * The endpoints of the caller: register, read, change, pause, resume, disable and remove them,
 * rotate their secrets and send them a test message. Every route acts for the owner the service
 * finds in the call (`ownerOf` of `WebhookControllers`), never for one named in the body; an
 * endpoint of another owner answers 404, so its existence does not leak. Another service calls it
 * with `@Remote`, extending this contract.
 */
@Fqn(FQN)
@HttpApi('/webhooks')
export class WebhookEndpointApi {
  /** The endpoints of the owner, the oldest first (`limit`, `offset`). */
  @Get('/endpoints')
  @Input(EndpointListQuery)
  endpoints(input: EndpointListQuery): Promise<HttpList<WebhookEndpoint>> {
    return contract(input);
  }

  /** Registers an endpoint; its secret is in this answer only (201). */
  @Post('/endpoints')
  @Input(CreateEndpointBody)
  @Status(201)
  create(input: CreateEndpointBody): Promise<CreatedEndpoint> {
    return contract(input);
  }

  /** One endpoint. */
  @Get('/endpoints/:endpointId')
  @Input(EndpointPath)
  endpoint(input: EndpointPath): Promise<WebhookEndpoint> {
    return contract(input);
  }

  /** Changes the URL, the event types or the description of an endpoint. */
  @Patch('/endpoints/:endpointId')
  @Input(UpdateEndpointBody)
  update(input: UpdateEndpointBody): Promise<WebhookEndpoint> {
    return contract(input);
  }

  /** Removes an endpoint; its waiting deliveries die (204). */
  @Delete('/endpoints/:endpointId')
  @Input(EndpointPath)
  @Output('undefined')
  remove(input: EndpointPath): Promise<void> {
    return contract(input);
  }

  /** Keeps the deliveries of an endpoint waiting. */
  @Post('/endpoints/:endpointId/pause')
  @Input(PauseEndpointBody)
  @Status(200)
  pause(input: PauseEndpointBody): Promise<WebhookEndpoint> {
    return contract(input);
  }

  /** Makes an endpoint active again, its failures forgotten. */
  @Post('/endpoints/:endpointId/resume')
  @Input(EndpointPath)
  @Status(200)
  resume(input: EndpointPath): Promise<WebhookEndpoint> {
    return contract(input);
  }

  /** Disables an endpoint: its waiting deliveries die; `resume` enables it. */
  @Post('/endpoints/:endpointId/disable')
  @Input(EndpointPath)
  @Status(200)
  disable(input: EndpointPath): Promise<WebhookEndpoint> {
    return contract(input);
  }

  /** Gives an endpoint a new secret, in this answer only; the old one signs for a while. */
  @Post('/endpoints/:endpointId/rotate-secret')
  @Input(EndpointPath)
  @Status(200)
  rotateSecret(input: EndpointPath): Promise<RotatedSecret> {
    return contract(input);
  }

  /** Sends a test message to an endpoint, whatever its event types (202). */
  @Post('/endpoints/:endpointId/send-test')
  @Input(EndpointPath)
  @Status(202)
  sendTest(input: EndpointPath): Promise<QueuedDeliveries> {
    return contract(input);
  }
}

/**
 * The messages of the caller, their deliveries and attempts, replays, and the public keys of the
 * service's `v2a` signatures. Every route but `public-keys` acts for the owner of the call, like
 * `WebhookEndpointApi`; a record of another owner answers 404. Another service calls it with
 * `@Remote`, extending this contract.
 */
@Fqn(FQN)
@HttpApi('/webhooks')
export class WebhookDeliveryApi {
  /**
   * The public keys the service signs with (`v2a`, with the endpoint's id); empty when it signs
   * only with the secrets of the endpoints (`v1`).
   */
  @Get('/public-keys')
  publicKeys(): Promise<PublicKeys> {
    return contract(undefined);
  }

  /** The deliveries of an endpoint, the latest first (`status`, `limit`, `offset`). */
  @Get('/endpoints/:endpointId/deliveries')
  @Input(EndpointDeliveriesQuery)
  endpointDeliveries(input: EndpointDeliveriesQuery): Promise<HttpList<WebhookDelivery>> {
    return contract(input);
  }

  /** One message, with its body as it was sent. */
  @Get('/messages/:messageId')
  @Input(MessagePath)
  message(input: MessagePath): Promise<WebhookMessage> {
    return contract(input);
  }

  /** The deliveries of a message, the latest first. */
  @Get('/messages/:messageId/deliveries')
  @Input(MessageDeliveriesQuery)
  messageDeliveries(input: MessageDeliveriesQuery): Promise<HttpList<WebhookDelivery>> {
    return contract(input);
  }

  /** Sends a message again with its `webhook-id` (202). */
  @Post('/messages/:messageId/replay')
  @Input(ReplayBody)
  @Status(202)
  replay(input: ReplayBody): Promise<QueuedDeliveries> {
    return contract(input);
  }

  /** One delivery. */
  @Get('/deliveries/:deliveryId')
  @Input(DeliveryPath)
  delivery(input: DeliveryPath): Promise<WebhookDelivery> {
    return contract(input);
  }

  /** The attempts of a delivery that are still kept, by their number. */
  @Get('/deliveries/:deliveryId/attempts')
  @Input(DeliveryPath)
  attempts(input: DeliveryPath): Promise<HttpList<WebhookAttempt>> {
    return contract(input);
  }
}
