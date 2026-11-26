import { describe, test } from 'vitest';
import { testMatch } from '@leyyo/core/testing';
import { DeliveryStatusItems, DisableReasonItems, EndpointStatusItems } from '@leyyo/webhook-types';
import en from '../src/assets/i18n/en.json' with { type: 'json' };

// Every exported literal value has an en text (the leyyo `txt` rule).
const texts = en as Record<string, Record<string, string> | undefined>;

describe('en texts', () => {
  test('[webhook-t79] every literal value has a text', () => {
    const check = (fqn: string, items: readonly string[]): void => {
      testMatch.same(Object.keys(texts[fqn] ?? {}).sort(), [...items].sort(), fqn);
    };
    check('leyyo.webhook.EndpointStatus', EndpointStatusItems);
    check('leyyo.webhook.DisableReason', DisableReasonItems);
    check('leyyo.webhook.DeliveryStatus', DeliveryStatusItems);
  });
});
