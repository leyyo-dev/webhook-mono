import { ErrorDef, UnauthorizedError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * A received webhook lacks one of the headers of the Standard Webhooks spec (`webhook-id`,
 * `webhook-timestamp`, `webhook-signature`), or holds it empty. Never act on it.
 * @see https://www.standardwebhooks.com
 */
@ErrorDef(FQN, { message: 'Webhook header {{header}} is absent' })
export class WebhookHeaderAbsentError extends UnauthorizedError {}
