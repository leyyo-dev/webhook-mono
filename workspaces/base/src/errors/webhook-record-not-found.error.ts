import { ErrorDef, NotFoundError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * No webhook record of the kind (`entity`: `endpoint`, `message`, `delivery`) has the id: it was
 * removed, or never was.
 */
@ErrorDef(FQN, { message: 'Webhook {{entity}} {{id}} was not found' })
export class WebhookRecordNotFoundError extends NotFoundError {}
