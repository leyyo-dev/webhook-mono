import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import type { DeveloperError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  WebhookSignatureInvalidError,
  webhookSignature,
  type WebhookHeaders,
} from '@leyyo/webhook-signature';

// The example of asymmetric signatures in the Standard Webhooks spec (v2a).
const ENDPOINT_ID = 'ep_2fVZdC8Kx9TR4ZoCqHWt3NnLgRb';
const ID = 'msg_2KWPBgLlAfxdpx2AI54pPJ85f4W';
const TIMESTAMP_S = 1674087231;
const BODY =
  '{"type":"contact.created","timestamp":"2022-11-03T20:26:10.344522Z","data":{"id":"1f81eb52-5198-4599-803e-771906343485"}}';
const SECRET_KEY = 'whsk_4uKPjji/dhB8w6GW3YYDnIMYvXcdHrvH6lidTr4Z+EY=';
const PUBLIC_KEY = 'whpk_uWKK13PfwqyOgrqT0OrWKcS2uVD7e89+oUKnkoPjx7w=';
const SIGNATURE =
  'v2a,kG9XaxZjAEpKB8KeQQb5G1Xp73YH5Rf5gxoWe7cg1kYMiyspdtZXe9w+dAwKeOurAwxfqmlOG/QR4m9s37DzAg==';
const NOW_MS = TIMESTAMP_S * 1000;

const headers: WebhookHeaders = {
  'webhook-id': ID,
  'webhook-timestamp': String(TIMESTAMP_S),
  'webhook-signature': SIGNATURE,
};

describe('asymmetric signatures (v2a)', () => {
  test('[webhook-t99] sign gives the v2a signature of the example of the spec, and verify accepts it', () => {
    const signed = webhookSignature.sign({
      id: ID,
      timestampS: TIMESTAMP_S,
      body: BODY,
      secrets: [SECRET_KEY],
      endpointId: ENDPOINT_ID,
    });
    assert.deepEqual(signed, headers);
    const verified = webhookSignature.verify({
      body: BODY,
      headers,
      secrets: [PUBLIC_KEY],
      endpointId: ENDPOINT_ID,
      nowMs: NOW_MS,
    });
    assert.deepEqual(verified, { id: ID, timestampS: TIMESTAMP_S });
  });

  test('[webhook-t100] another endpoint id, body or key fails with WebhookSignatureInvalidError', () => {
    const other = webhookSignature.createKeyPair();
    for (const input of [
      { endpointId: 'ep_other', body: BODY, secrets: [PUBLIC_KEY] },
      { endpointId: ENDPOINT_ID, body: `${BODY} `, secrets: [PUBLIC_KEY] },
      { endpointId: ENDPOINT_ID, body: BODY, secrets: [other.publicKey] },
    ]) {
      const error = testTool.errorOf(() =>
        webhookSignature.verify({ ...input, headers, nowMs: NOW_MS }),
      );
      assert.ok(error instanceof WebhookSignatureInvalidError, JSON.stringify(input.secrets));
    }
  });

  test('[webhook-t101] a new key pair signs and verifies; publicKeyOf gives its public key', () => {
    const pair = webhookSignature.createKeyPair();
    assert.match(pair.secretKey, /^whsk_[A-Za-z0-9+/]{43}=$/);
    assert.match(pair.publicKey, /^whpk_[A-Za-z0-9+/]{43}=$/);
    assert.equal(webhookSignature.publicKeyOf(pair.secretKey), pair.publicKey);
    assert.equal(webhookSignature.publicKeyOf(SECRET_KEY), PUBLIC_KEY);
    const signed = webhookSignature.sign({
      id: ID,
      timestampS: TIMESTAMP_S,
      body: BODY,
      secrets: [pair.secretKey],
      endpointId: 'ep_1',
    });
    const input = { body: BODY, headers: signed, endpointId: 'ep_1', nowMs: NOW_MS };
    assert.equal(webhookSignature.verify({ ...input, secrets: [pair.publicKey] }).id, ID);
    // A secret key verifies too: its public key is derived.
    assert.equal(webhookSignature.verify({ ...input, secrets: [pair.secretKey] }).id, ID);
  });

  test('[webhook-t102] a header with v1 and v2a passes with either the secret or the public key', () => {
    const secret = webhookSignature.createSecret();
    const signed = webhookSignature.sign({
      id: ID,
      timestampS: TIMESTAMP_S,
      body: BODY,
      secrets: [secret, SECRET_KEY],
      endpointId: ENDPOINT_ID,
    });
    const parts = signed['webhook-signature'].split(' ');
    assert.equal(parts.length, 2);
    assert.ok(parts[0]?.startsWith('v1,'));
    assert.equal(parts[1], SIGNATURE);
    const input = { body: BODY, headers: signed, nowMs: NOW_MS };
    assert.equal(webhookSignature.verify({ ...input, secrets: [secret] }).id, ID);
    assert.equal(
      webhookSignature.verify({ ...input, secrets: [PUBLIC_KEY], endpointId: ENDPOINT_ID }).id,
      ID,
    );
  });

  test('[webhook-t103] v2a needs an endpoint id without a dot, on both sides', () => {
    const sign = { id: ID, timestampS: TIMESTAMP_S, body: BODY, secrets: [SECRET_KEY] };
    for (const endpointId of [undefined, '', 'ep.1']) {
      const error = testTool.errorOf(() =>
        webhookSignature.sign(endpointId === undefined ? sign : { ...sign, endpointId }),
      ) as DeveloperError;
      assert.equal(error.code, 'leyyo.webhook.invalid-endpoint-id', String(endpointId));
    }
    const error = testTool.errorOf(() =>
      webhookSignature.verify({ body: BODY, headers, secrets: [PUBLIC_KEY], nowMs: NOW_MS }),
    ) as DeveloperError;
    assert.equal(error.code, 'leyyo.webhook.invalid-endpoint-id');
  });

  test('[webhook-t104] a public key cannot sign; a key of the wrong length or not base64 cannot be read', () => {
    const sign = { id: ID, timestampS: TIMESTAMP_S, body: BODY, endpointId: ENDPOINT_ID };
    const cases: [readonly string[], string][] = [
      [[PUBLIC_KEY], 'leyyo.webhook.sign.public-key'],
      [['whsk_AAAA'], 'leyyo.webhook.invalid-secret'],
      [['whpk_not base64'], 'leyyo.webhook.invalid-secret'],
    ];
    for (const [secrets, code] of cases) {
      const error = testTool.errorOf(() =>
        webhookSignature.sign({ ...sign, secrets }),
      ) as DeveloperError;
      assert.equal(error.code, code, secrets[0]);
    }
    const lengthError = testTool.errorOf(() =>
      webhookSignature.publicKeyOf(PUBLIC_KEY),
    ) as DeveloperError;
    assert.equal(lengthError.code, 'leyyo.webhook.invalid-secret');
  });

  test('[webhook-t105] a v2a entry that is not base64 or not a signature is skipped', () => {
    const input = {
      body: BODY,
      secrets: [PUBLIC_KEY],
      endpointId: ENDPOINT_ID,
      nowMs: NOW_MS,
    };
    for (const value of ['v2a,not base64!', 'v2a,AAAA', 'v1a,abc']) {
      const error = testTool.errorOf(() =>
        webhookSignature.verify({ ...input, headers: { ...headers, 'webhook-signature': value } }),
      );
      assert.ok(error instanceof WebhookSignatureInvalidError, value);
    }
    const mixed = { ...headers, 'webhook-signature': `v2a,AAAA ${SIGNATURE}` };
    assert.equal(webhookSignature.verify({ ...input, headers: mixed }).id, ID);
  });
});
