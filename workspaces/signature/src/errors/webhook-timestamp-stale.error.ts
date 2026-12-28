import { ErrorDef, UnauthorizedError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * The `webhook-timestamp` of a received webhook is no whole number of seconds, or lies more than
 * `toleranceMs` before or after now: a replay of an old call, or a sender with a wrong clock.
 * @see https://www.standardwebhooks.com
 */
@ErrorDef(FQN, {
  message: 'Webhook timestamp {{timestamp}} is outside the tolerance of {{toleranceMs}} ms',
})
export class WebhookTimestampStaleError extends UnauthorizedError {}
