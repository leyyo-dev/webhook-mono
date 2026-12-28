import { ErrorDef, UnauthorizedError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * No signature of a received webhook matches its id, timestamp and body under any of the secrets:
 * the body was changed, the secret is another one, or the call is forged. Never act on it.
 * @see https://www.standardwebhooks.com
 */
@ErrorDef(FQN, { message: 'Webhook signature does not match' })
export class WebhookSignatureInvalidError extends UnauthorizedError {}
