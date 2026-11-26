import { describe, expectTypeOf, test } from 'vitest';
import type {
  CreatedEndpoint,
  WebhookAttempt,
  WebhookDelivery,
  WebhookEndpoint,
} from '@leyyo/webhook-types';

describe('shapes', () => {
  test('[webhook-t80] an endpoint carries no secret; only a created endpoint shows one', () => {
    expectTypeOf<WebhookEndpoint>().not.toHaveProperty('secret');
    expectTypeOf<CreatedEndpoint['secret']>().toEqualTypeOf<string>();
    expectTypeOf<WebhookDelivery>().not.toHaveProperty('claimedBy');
    expectTypeOf<WebhookAttempt['status']>().toEqualTypeOf<number | undefined>();
  });
});
