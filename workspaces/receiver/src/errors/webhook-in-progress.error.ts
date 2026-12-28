import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * Another call with the same webhook id is still being handled: the sender tried again before the
 * first try was answered. It answers 409, so the sender tries again later; the handler never runs
 * twice at once for one message.
 */
@ErrorDef(FQN, { message: 'Webhook {{id}} is still being handled' })
export class WebhookInProgressError extends ConflictError {}
