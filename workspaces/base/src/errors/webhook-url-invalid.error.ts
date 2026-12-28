import { BadRequestError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * The URL of an endpoint is refused (`reason`): not a URL, not `https`, with a user or a password,
 * on a port that is not allowed, or at a host that is not public. Only its origin is in the params;
 * the path and the query may hold a token of the receiver.
 */
@ErrorDef(FQN, { message: 'Webhook URL at {{origin}} is refused: {{reason}}' })
export class WebhookUrlInvalidError extends BadRequestError {}
