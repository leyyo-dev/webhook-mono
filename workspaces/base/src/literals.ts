import { defineLiteral } from '@leyyo/core';
import { DeliveryOutcomeItems } from './delivery-outcome.ts';
import { DeliveryStatusItems } from './delivery-status.ts';
import { DisableReasonItems } from './disable-reason.ts';
import { EndpointStatusItems } from './endpoint-status.ts';
import { FQN } from './namespace.ts';

// The FQNs of the literal lists: their texts are under them (`assets/i18n`).
defineLiteral(EndpointStatusItems, FQN.of('EndpointStatus'));
defineLiteral(DisableReasonItems, FQN.of('DisableReason'));
defineLiteral(DeliveryStatusItems, FQN.of('DeliveryStatus'));
defineLiteral(DeliveryOutcomeItems, FQN.of('DeliveryOutcome'));
