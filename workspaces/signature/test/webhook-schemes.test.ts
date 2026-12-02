import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { createHash, createHmac } from 'node:crypto';
import type { DeveloperError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  WebhookHeaderAbsentError,
  WebhookSignatureInvalidError,
  WebhookTimestampStaleError,
  webhookSchemes,
  webhookSignature,
} from '@leyyo/webhook-signature';

// The example of the GitHub docs ("Validating webhook deliveries").
const GITHUB_SECRET = "It's a Secret to Everybody";
const GITHUB_BODY = 'Hello, World!';
const GITHUB_SIGNATURE = 'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17';

// The example of the Slack docs ("Verifying requests from Slack").
const SLACK_SECRET = '8f742231b10e8888abcd99yyyzzz85a5';
const SLACK_TIMESTAMP_S = 1531420618;
const SLACK_BODY =
  'token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c';
const SLACK_SIGNATURE = 'v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503';

const NOW_S = 1764150000;
const NOW_MS = NOW_S * 1000;
const BODY = '{"id":"evt_1","type":"invoice.paid"}';

/** The SHA-256 of a text in hex: the key of a scheme keyed by its signature. */
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** An HMAC-SHA256 made apart from the package, to check it against. */
const hmacOf = (key: string, data: string, encoding: 'hex' | 'base64'): string =>
  createHmac('sha256', key).update(data).digest(encoding);

describe('provider schemes', () => {
  test('[webhook-t112] github: the example of its docs passes and gives X-GitHub-Delivery as the id', () => {
    const verified = webhookSchemes.verify({
      scheme: 'github',
      body: Buffer.from(GITHUB_BODY, 'utf8'),
      headers: { 'x-hub-signature-256': GITHUB_SIGNATURE, 'x-github-delivery': 'd-1' },
      secrets: ['old', GITHUB_SECRET],
    });
    assert.deepEqual(verified, {
      id: 'd-1',
      key: sha256(GITHUB_SIGNATURE.slice('sha256='.length)),
    });
    const error = testTool.errorOf(() =>
      webhookSchemes.verify({
        scheme: 'github',
        body: `${GITHUB_BODY} `,
        headers: { 'X-Hub-Signature-256': GITHUB_SIGNATURE },
        secrets: [GITHUB_SECRET],
      }),
    );
    assert.ok(error instanceof WebhookSignatureInvalidError);
  });

  test('[webhook-t113] slack: the example of its docs passes within the tolerance, never after it', () => {
    const input = {
      scheme: 'slack' as const,
      body: SLACK_BODY,
      headers: {
        'X-Slack-Signature': SLACK_SIGNATURE,
        'X-Slack-Request-Timestamp': String(SLACK_TIMESTAMP_S),
      },
      secrets: [SLACK_SECRET],
    };
    const verified = webhookSchemes.verify({ ...input, nowMs: SLACK_TIMESTAMP_S * 1000 + 60_000 });
    assert.deepEqual(verified, {
      timestampS: SLACK_TIMESTAMP_S,
      key: sha256(SLACK_SIGNATURE.slice('v0='.length)),
      keyUntilMs: SLACK_TIMESTAMP_S * 1000 + 300_000,
    });
    const stale = testTool.errorOf(() =>
      webhookSchemes.verify({ ...input, nowMs: SLACK_TIMESTAMP_S * 1000 + 301_000 }),
    );
    assert.ok(stale instanceof WebhookTimestampStaleError);
  });

  test('[webhook-t114] stripe: t and any v1 of the header over {t}.{body}; the secret is used as text', () => {
    const secret = 'whsec_test_secret';
    const v1 = hmacOf(secret, `${String(NOW_S)}.${BODY}`, 'hex');
    const headers = { 'stripe-signature': `t=${String(NOW_S)},v1=${'0'.repeat(64)},v1=${v1},v0=x` };
    const verified = webhookSchemes.verify({
      scheme: 'stripe',
      body: BODY,
      headers,
      secrets: [secret],
      nowMs: NOW_MS,
    });
    assert.deepEqual(verified, {
      timestampS: NOW_S,
      key: sha256(v1),
      keyUntilMs: NOW_MS + 300_000,
    });
    for (const header of [
      `t=${String(NOW_S)},v0=${v1}`,
      `v1=${v1}`,
      `t=${String(NOW_S + 1)},v1=${v1}`,
    ]) {
      const error = testTool.errorOf(() =>
        webhookSchemes.verify({
          scheme: 'stripe',
          body: BODY,
          headers: { 'Stripe-Signature': header },
          secrets: [secret],
          nowMs: NOW_MS,
        }),
      );
      assert.ok(
        error instanceof WebhookSignatureInvalidError ||
          error instanceof WebhookTimestampStaleError,
        header,
      );
    }
  });

  test('[webhook-t115] shopify: the base64 HMAC of the body; X-Shopify-Webhook-Id is the id', () => {
    const secret = 'shpss_secret';
    const verified = webhookSchemes.verify({
      scheme: 'shopify',
      body: BODY,
      headers: {
        'X-Shopify-Hmac-Sha256': hmacOf(secret, BODY, 'base64'),
        'X-Shopify-Webhook-Id': 'w-7',
      },
      secrets: [secret],
    });
    assert.deepEqual(verified, { id: 'w-7', key: sha256(hmacOf(secret, BODY, 'base64')) });
    const error = testTool.errorOf(() =>
      webhookSchemes.verify({
        scheme: 'shopify',
        body: BODY,
        headers: { 'X-Shopify-Hmac-Sha256': hmacOf('other', BODY, 'base64') },
        secrets: [secret],
      }),
    );
    assert.ok(error instanceof WebhookSignatureInvalidError);
  });

  test('[webhook-t116] standard goes through webhookSignature.verify, with its id and timestamp', () => {
    const secret = webhookSignature.createSecret();
    const headers = webhookSignature.sign({
      id: 'msg_1',
      timestampS: NOW_S,
      body: BODY,
      secrets: [secret],
    });
    const verified = webhookSchemes.verify({
      scheme: 'standard',
      body: BODY,
      headers,
      secrets: [secret],
      nowMs: NOW_MS,
    });
    assert.deepEqual(verified, { id: 'msg_1', timestampS: NOW_S, key: 'msg_1' });
  });

  test('[webhook-t150] the key is what the signature fixes: an unsigned id header never changes it', () => {
    const secret = 'shpss_secret';
    const signature = hmacOf(secret, BODY, 'base64');
    const keys = ['w-1', 'w-2', undefined].map(
      (id) =>
        webhookSchemes.verify({
          scheme: 'shopify',
          body: BODY,
          headers: {
            'X-Shopify-Hmac-Sha256': signature,
            ...(id === undefined ? {} : { 'X-Shopify-Webhook-Id': id }),
          },
          secrets: [secret],
        }).key,
    );
    assert.deepEqual(keys, [sha256(signature), sha256(signature), sha256(signature)]);
    // Hex is compared as computed: the same signature in capitals is refused, never a new key.
    const upper = testTool.errorOf(() =>
      webhookSchemes.verify({
        scheme: 'github',
        body: GITHUB_BODY,
        headers: { 'X-Hub-Signature-256': `sha256=${GITHUB_SIGNATURE.slice(7).toUpperCase()}` },
        secrets: [GITHUB_SECRET],
      }),
    );
    assert.ok(upper instanceof WebhookSignatureInvalidError);
    const other = webhookSchemes.verify({
      scheme: 'shopify',
      body: `${BODY} `,
      headers: { 'X-Shopify-Hmac-Sha256': hmacOf(secret, `${BODY} `, 'base64') },
      secrets: [secret],
    });
    assert.notEqual(other.key, keys[0]);
  });

  test('[webhook-t117] a missing header, no secret and an unknown scheme fail before any signature', () => {
    const absent = testTool.errorOf(() =>
      webhookSchemes.verify({ scheme: 'github', body: BODY, headers: {}, secrets: ['s'] }),
    );
    assert.ok(absent instanceof WebhookHeaderAbsentError);
    const none = testTool.errorOf(() =>
      webhookSchemes.verify({
        scheme: 'shopify',
        body: BODY,
        headers: { 'X-Shopify-Hmac-Sha256': 'x' },
        secrets: [''],
      }),
    ) as DeveloperError;
    assert.equal(none.code, 'leyyo.webhook.no-secret');
    const unknown = testTool.errorOf(() =>
      webhookSchemes.verify({
        scheme: 'paypal' as 'github',
        body: BODY,
        headers: {},
        secrets: ['s'],
      }),
    ) as DeveloperError;
    assert.equal(unknown.code, 'leyyo.webhook.unknown-scheme');
  });
});

describe('qstash', () => {
  const CURRENT = 'sig_7kYjw48mhY7kAjqNGcy6cr29RJ6r';
  const NEXT = 'sig_5ZB6DVzB1wjE8S6rZ7eenA8Pdnhs';
  const URL = 'https://velo.example/leyyo/queue/qstash/emails.send-welcome';

  /** A JWT as QStash signs it, with the key and the claims given. */
  const tokenOf = (key: string, claims: Record<string, unknown>): string => {
    const head = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const signature = createHmac('sha256', key).update(`${head}.${payload}`).digest('base64url');
    return `${head}.${payload}.${signature}`;
  };
  const claimsOf = (
    body: string,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    iss: 'Upstash',
    sub: URL,
    iat: NOW_S,
    nbf: NOW_S,
    exp: NOW_S + 300,
    jti: 'jwt_1',
    body: `${createHash('sha256').update(body).digest('base64url')}=`,
    ...extra,
  });

  test('[webhook-t130] a JWT under the current or the next key passes; its key is the signed jti, its id Upstash-Message-Id', () => {
    for (const key of [CURRENT, NEXT]) {
      const verified = webhookSchemes.verify({
        scheme: 'qstash',
        body: BODY,
        headers: {
          'Upstash-Signature': tokenOf(key, claimsOf(BODY)),
          'Upstash-Message-Id': 'msg_1',
        },
        secrets: [CURRENT, NEXT],
        url: URL,
        nowMs: NOW_MS,
      });
      assert.deepEqual(verified, {
        id: 'msg_1',
        timestampS: NOW_S,
        key: 'jwt_1',
        keyUntilMs: (NOW_S + 300) * 1000 + 300_000,
      });
    }
  });

  test('[webhook-t151] the key comes from the signed claims: another Upstash-Message-Id keeps it, a token without jti is keyed by its signature, exp bounds it', () => {
    const input = {
      scheme: 'qstash' as const,
      body: BODY,
      secrets: [CURRENT],
      url: URL,
      nowMs: NOW_MS,
      toleranceMs: 0,
    };
    const token = tokenOf(CURRENT, claimsOf(BODY, { jti: 'jwt_151', exp: NOW_S + 60 }));
    const keys = ['msg_a', 'msg_b'].map(
      (id) =>
        webhookSchemes.verify({
          ...input,
          headers: { 'Upstash-Signature': token, 'Upstash-Message-Id': id },
        }).key,
    );
    assert.deepEqual(keys, ['jwt_151', 'jwt_151']);
    const bounded = webhookSchemes.verify({ ...input, headers: { 'Upstash-Signature': token } });
    assert.equal(bounded.keyUntilMs, (NOW_S + 60) * 1000);
    const bare = tokenOf(CURRENT, claimsOf(BODY, { jti: undefined }));
    const unnamed = webhookSchemes.verify({ ...input, headers: { 'Upstash-Signature': bare } });
    assert.equal(unnamed.key, sha256(bare.split('.')[2] ?? ''));
  });

  test('[webhook-t131] another body, address, issuer, key or an expired token is refused', () => {
    const input = {
      scheme: 'qstash' as const,
      body: BODY,
      secrets: [CURRENT, NEXT],
      url: URL,
      nowMs: NOW_MS,
    };
    const cases: [string, Record<string, unknown>][] = [
      [CURRENT, claimsOf('{"other":1}')],
      [CURRENT, claimsOf(BODY, { sub: 'https://velo.example/other' })],
      [CURRENT, claimsOf(BODY, { iss: 'Someone' })],
      ['sig_other', claimsOf(BODY)],
      [CURRENT, claimsOf(BODY, { exp: NOW_S - 600 })],
    ];
    for (const [key, claims] of cases) {
      const error = testTool.errorOf(() =>
        webhookSchemes.verify({ ...input, headers: { 'Upstash-Signature': tokenOf(key, claims) } }),
      );
      assert.ok(
        error instanceof WebhookSignatureInvalidError ||
          error instanceof WebhookTimestampStaleError,
        JSON.stringify(claims),
      );
    }
  });
});
