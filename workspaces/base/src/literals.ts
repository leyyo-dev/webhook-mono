import { defineLiteral } from '@leyyo/core';
import { DeliveryOutcomeItems } from './delivery-outcome.ts';
import { DeliveryStatusItems } from '@leyyo/webhook-types';
import { DisableReasonItems } from '@leyyo/webhook-types';
import { EndpointStatusItems } from '@leyyo/webhook-types';
import { FQN } from './leyyo/namespace.ts';

// The FQNs of the literal lists: their texts are under them (`assets/i18n`).
defineLiteral(EndpointStatusItems, FQN.of('EndpointStatus'));
defineLiteral(DisableReasonItems, FQN.of('DisableReason'));
defineLiteral(DeliveryStatusItems, FQN.of('DeliveryStatus'));
defineLiteral(DeliveryOutcomeItems, FQN.of('DeliveryOutcome'));
