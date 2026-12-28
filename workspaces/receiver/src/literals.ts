import { defineLiteral } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { WebhookIdStateItems } from './webhook-id-state.ts';

// The FQNs of the literal lists: their texts are under them (`assets/i18n`).
defineLiteral(WebhookIdStateItems, FQN.of('WebhookIdState'));
