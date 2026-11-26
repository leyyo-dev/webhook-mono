import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { webhookHmac } from '@leyyo/webhook-signature';

describe('webhookHmac', () => {
  test('[webhook-t23] hmac gives hex and base64 of RFC 4231 test case 2, isEqual and isFresh judge as documented', () => {
    const hex = webhookHmac.hmac('sha256', 'Jefe', 'what do ya want for nothing?', 'hex');
    assert.equal(hex, '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843');
    const base64 = webhookHmac.hmac('sha256', 'Jefe', 'what do ya want for nothing?', 'base64');
    assert.equal(Buffer.from(base64, 'base64').toString('hex'), hex);

    assert.equal(webhookHmac.isEqual('abc', 'abc'), true);
    assert.equal(webhookHmac.isEqual('abc', 'abd'), false);
    assert.equal(webhookHmac.isEqual('abc', 'abcd'), false);
    assert.equal(webhookHmac.isEqual('abc', undefined), false);

    const now = 1_000_000_000_000;
    assert.equal(webhookHmac.isFresh(1_000_000_000, 0, now), true);
    assert.equal(webhookHmac.isFresh('1000000300', 300_000, now), true);
    assert.equal(webhookHmac.isFresh(1_000_000_301, 300_000, now), false);
    for (const bad of [undefined, -1, 1.5, Number.NaN, '1.5', '', ' 1', '0x10']) {
      assert.equal(webhookHmac.isFresh(bad, 300_000, now), false, String(bad));
    }
  });
});
