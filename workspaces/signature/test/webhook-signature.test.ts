import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import type { DeveloperError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  WebhookHeaderAbsentError,
  WebhookSignatureInvalidError,
  webhookSignature,
  WebhookTimestampStaleError,
  type WebhookHeaders,
} from '@leyyo/webhook-signature';

// The example of the Standard Webhooks spec (and of Svix's documentation).
const SECRET = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
const ID = 'msg_p5jXN8AQM9LWM0D4loKWxJek';
const TIMESTAMP_S = 1614265330;
const BODY = '{"test": 2432232314}';
const SIGNATURE = 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=';
const NOW_MS = TIMESTAMP_S * 1000;

const headers: WebhookHeaders = {
  'webhook-id': ID,
  'webhook-timestamp': String(TIMESTAMP_S),
  'webhook-signature': SIGNATURE,
};

function failureOf(work: () => unknown): Error & { params: Record<string, unknown> } {
  return testTool.errorOf(work) as Error & { params: Record<string, unknown> };
}

describe('webhookSignature', () => {
  test('[webhook-t8] verify accepts the example of the spec and gives its id and timestamp', () => {
    const verified = webhookSignature.verify({
      body: BODY,
      headers,
      secrets: [SECRET],
      nowMs: NOW_MS,
    });
    assert.deepEqual(verified, { id: ID, timestampS: TIMESTAMP_S });
  });

  test('[webhook-t9] sign gives the headers of the example of the spec', () => {
    const signed = webhookSignature.sign({
      id: ID,
      timestampS: TIMESTAMP_S,
      body: BODY,
      secrets: [SECRET],
    });
    assert.deepEqual(signed, headers);
  });

  test('[webhook-t10] two secrets give two signatures and either secret verifies the call', () => {
    const next = webhookSignature.createSecret();
    const signed = webhookSignature.sign({
      id: ID,
      timestampS: TIMESTAMP_S,
      body: BODY,
      secrets: [SECRET, next],
    });
    const parts = signed['webhook-signature'].split(' ');
    assert.equal(parts.length, 2);
    assert.equal(parts[0], SIGNATURE);
    for (const secret of [SECRET, next]) {
      const input = { body: BODY, headers: signed, secrets: [secret], nowMs: NOW_MS };
      assert.equal(webhookSignature.verify(input).id, ID);
    }
  });

  test('[webhook-t11] a body of bytes verifies like the same text', () => {
    const body = new TextEncoder().encode(BODY);
    const verified = webhookSignature.verify({ body, headers, secrets: [SECRET], nowMs: NOW_MS });
    assert.equal(verified.id, ID);
  });

  test('[webhook-t12] a changed body, id or timestamp fails with WebhookSignatureInvalidError', () => {
    const cases = [
      { body: '{"test": 2432232315}', headers },
      { body: BODY, headers: { ...headers, 'webhook-id': 'msg_other' } },
      { body: BODY, headers: { ...headers, 'webhook-timestamp': String(TIMESTAMP_S + 1) } },
    ];
    for (const c of cases) {
      const error = failureOf(() =>
        webhookSignature.verify({ ...c, secrets: [SECRET], nowMs: NOW_MS }),
      );
      assert.ok(error instanceof WebhookSignatureInvalidError);
    }
  });

  test('[webhook-t13] another secret fails with WebhookSignatureInvalidError and the message id', () => {
    const error = failureOf(() =>
      webhookSignature.verify({
        body: BODY,
        headers,
        secrets: [webhookSignature.createSecret()],
        nowMs: NOW_MS,
      }),
    );
    assert.ok(error instanceof WebhookSignatureInvalidError);
    assert.equal(error.params['id'], ID);
  });

  test('[webhook-t14] a timestamp past the tolerance, before or after now, is stale', () => {
    for (const nowMs of [NOW_MS + 300_001, NOW_MS - 300_001]) {
      const error = failureOf(() =>
        webhookSignature.verify({ body: BODY, headers, secrets: [SECRET], nowMs }),
      );
      assert.ok(error instanceof WebhookTimestampStaleError);
      assert.equal(error.params['toleranceMs'], 300_000);
    }
    const edge = { body: BODY, headers, secrets: [SECRET], nowMs: NOW_MS + 300_000 };
    assert.equal(webhookSignature.verify(edge).id, ID);
    const wider = { ...edge, nowMs: NOW_MS + 600_000, toleranceMs: 600_000 };
    assert.equal(webhookSignature.verify(wider).id, ID);
  });

  test('[webhook-t15] a timestamp that is no whole number of seconds is stale', () => {
    for (const timestamp of ['1614265330.5', '-1614265330', 'abc', '1e9']) {
      const error = failureOf(() =>
        webhookSignature.verify({
          body: BODY,
          headers: { ...headers, 'webhook-timestamp': timestamp },
          secrets: [SECRET],
          nowMs: NOW_MS,
        }),
      );
      assert.ok(error instanceof WebhookTimestampStaleError, timestamp);
    }
  });

  test('[webhook-t16] a missing or empty header fails with WebhookHeaderAbsentError and its name', () => {
    for (const name of ['webhook-id', 'webhook-timestamp', 'webhook-signature'] as const) {
      for (const value of [undefined, '', '  ']) {
        const error = failureOf(() =>
          webhookSignature.verify({
            body: BODY,
            headers: { ...headers, [name]: value },
            secrets: [SECRET],
            nowMs: NOW_MS,
          }),
        );
        assert.ok(error instanceof WebhookHeaderAbsentError);
        assert.equal(error.params['header'], name);
      }
    }
  });

  test('[webhook-t17] header names in any case and a header given twice are read', () => {
    const verified = webhookSignature.verify({
      body: BODY,
      headers: {
        'Webhook-Id': ID,
        'WEBHOOK-TIMESTAMP': [String(TIMESTAMP_S), '1'],
        'webhook-signature': SIGNATURE,
      },
      secrets: [SECRET],
      nowMs: NOW_MS,
    });
    assert.equal(verified.id, ID);
  });

  test('[webhook-t18] only v1 entries count: v1a and malformed entries are skipped', () => {
    const mixed = `v1a,abc ${SIGNATURE.replace('v1,', 'v2,')} junk ${SIGNATURE}`;
    const input = {
      body: BODY,
      headers: { ...headers, 'webhook-signature': mixed },
      secrets: [SECRET],
      nowMs: NOW_MS,
    };
    assert.equal(webhookSignature.verify(input).id, ID);
    const without = { ...input, headers: { ...headers, 'webhook-signature': 'v1a,abc junk' } };
    assert.ok(
      failureOf(() => webhookSignature.verify(without)) instanceof WebhookSignatureInvalidError,
    );
  });

  test('[webhook-t19] createSecret gives whsec_ and 32 random bytes, a new one each time', () => {
    const a = webhookSignature.createSecret();
    const b = webhookSignature.createSecret();
    assert.match(a, /^whsec_[A-Za-z0-9+/]{43}=$/);
    assert.equal(Buffer.from(a.slice('whsec_'.length), 'base64').length, 32);
    assert.notEqual(a, b);
  });

  test('[webhook-t20] a secret without the whsec_ prefix works the same', () => {
    const bare = SECRET.slice('whsec_'.length);
    const input = { body: BODY, headers, secrets: [bare], nowMs: NOW_MS };
    assert.equal(webhookSignature.verify(input).id, ID);
  });

  test('[webhook-t21] no secret, a secret that is not base64, an empty id or a bad timestamp are developer errors', () => {
    const sign = { id: ID, timestampS: TIMESTAMP_S, body: BODY, secrets: [SECRET] };
    const cases: [() => unknown, string][] = [
      [() => webhookSignature.sign({ ...sign, secrets: [] }), 'leyyo.webhook.no-secret'],
      [
        () => webhookSignature.verify({ body: BODY, headers, secrets: [] }),
        'leyyo.webhook.no-secret',
      ],
      [
        () => webhookSignature.sign({ ...sign, secrets: [SECRET, 'whsec_not base64!'] }),
        'leyyo.webhook.invalid-secret',
      ],
      [() => webhookSignature.sign({ ...sign, id: '' }), 'leyyo.webhook.sign.empty-id'],
      [
        () => webhookSignature.sign({ ...sign, timestampS: 1.5 }),
        'leyyo.webhook.sign.invalid-timestamp',
      ],
    ];
    for (const [work, code] of cases) {
      const error = testTool.errorOf(work) as DeveloperError;
      assert.equal(error.code, code);
    }
    const invalid = testTool.errorOf(() =>
      webhookSignature.sign({ ...sign, secrets: [SECRET, 'whsec_not base64!'] }),
    ) as DeveloperError;
    assert.equal(invalid.params['index'], 1);
    assert.ok(
      !JSON.stringify(invalid.params).includes('not base64'),
      'the secret itself is never in the error',
    );
  });

  test('[webhook-t22] sign without a timestamp uses now', () => {
    const before = Math.floor(Date.now() / 1000);
    const signed = webhookSignature.sign({ id: ID, body: BODY, secrets: [SECRET] });
    const timestampS = Number(signed['webhook-timestamp']);
    assert.ok(timestampS >= before && timestampS <= before + 1);
    assert.equal(
      webhookSignature.verify({ body: BODY, headers: signed, secrets: [SECRET] }).id,
      ID,
    );
  });
});
