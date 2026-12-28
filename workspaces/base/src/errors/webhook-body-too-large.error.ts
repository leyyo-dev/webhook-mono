import { ContentTooLargeError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** The body of a message is larger than `maxBodyBytes` of `WebhookSettings`; nothing was kept. */
@ErrorDef(FQN, {
  message: 'Webhook body of {{sizeBytes}} bytes is larger than {{limitBytes}} bytes',
})
export class WebhookBodyTooLargeError extends ContentTooLargeError {}
