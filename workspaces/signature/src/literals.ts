import { defineLiteral } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { WebhookSchemeItems } from './webhook-scheme.ts';

// The FQNs of the literal lists: their texts are under them (`assets/i18n`).
defineLiteral(WebhookSchemeItems, FQN.of('WebhookScheme'));
