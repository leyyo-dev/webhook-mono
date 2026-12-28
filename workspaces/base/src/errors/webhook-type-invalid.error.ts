import { BadRequestError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * An event type, or a filter of an endpoint, is not of the form `<domain>.<event-name>` in
 * kebab-case segments (`invoices.invoice-paid`); a filter may also be `<domain>.*` or `*`.
 */
@ErrorDef(FQN, { message: 'Webhook event type {{type}} is not valid' })
export class WebhookTypeInvalidError extends BadRequestError {}
