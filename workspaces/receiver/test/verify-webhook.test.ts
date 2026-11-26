import { afterAll, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { createHash, createHmac } from 'node:crypto';
import { BaseError, config, Input, Output, provider, type DeveloperError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { HttpApi, Post, Status } from '@leyyo/common-http';
import { Controller, httpServer } from '@leyyo/server';
import { NodeHttpProvider } from '@leyyo/server-node';
import { webhookSignature } from '@leyyo/webhook-signature';
import { memoryWebhookIdStore, VerifyWebhook, type WebhookIdStore } from '@leyyo/webhook-receiver';

const SECRET = webhookSignature.createSecret();
const GITHUB_SECRET = 'gh-secret';
const QSTASH_KEY = 'sig_7kYjw48mhY7kAjqNGcy6cr29RJ6r';
const QSTASH_URL = 'https://velo.example/hooks/qstash';
const ids: WebhookIdStore = memoryWebhookIdStore();

/** What the handlers saw: the parsed bodies, by route. */
const seen: Record<'standard' | 'github' | 'slow' | 'flaky' | 'qstash', unknown[]> = {
  qstash: [],
  standard: [],
  github: [],
  slow: [],
  flaky: [],
};
/** Lets the slow handler finish. */
let release: (() => void) | undefined;
/** Fails the flaky handler once. */
let shouldFail = true;

@HttpApi('/hooks')
class HooksApi {
  @Post('/standard')
  @VerifyWebhook({ secrets: () => [SECRET], ids })
  @Input('unknown')
  @Output('undefined')
  @Status(204)
  standard(input: unknown): Promise<void> {
    seen.standard.push(input);
    return Promise.resolve();
  }

  @Post('/github')
  @VerifyWebhook({ scheme: 'github', secrets: ['old', GITHUB_SECRET], ids: false })
  @Input('unknown')
  @Output('undefined')
  @Status(204)
  github(input: unknown): Promise<void> {
    seen.github.push(input);
    return Promise.resolve();
  }

  @Post('/qstash')
  @VerifyWebhook({ scheme: 'qstash', secrets: [QSTASH_KEY], url: () => QSTASH_URL, ids: false })
  @Input('unknown')
  @Output('undefined')
  @Status(204)
  qstash(input: unknown): Promise<void> {
    seen.qstash.push(input);
    return Promise.resolve();
  }

  @Post('/slow')
  @VerifyWebhook({ secrets: [SECRET], ids })
  @Input('unknown')
  @Output('undefined')
  @Status(204)
  async slow(input: unknown): Promise<void> {
    seen.slow.push(input);
    await new Promise<void>((resolve) => {
      release = resolve;
    });
  }

  @Post('/flaky')
  @VerifyWebhook({ secrets: [SECRET], ids })
  @Input('unknown')
  @Output('undefined')
  @Status(204)
  flaky(input: unknown): Promise<void> {
    seen.flaky.push(input);
    if (shouldFail) {
      shouldFail = false;
      return Promise.reject(new BaseError('a broken handler'));
    }
    return Promise.resolve();
  }
}

@Controller()
class HooksController extends HooksApi {}

let base = '';

/** Posts a body with headers to a route of `/hooks`. */
const post = (path: string, body: string, headers: Record<string, string>): Promise<Response> =>
  fetch(`${base}/hooks${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
  });

/** The Standard Webhooks headers of a body, signed now. */
const signed = (id: string, body: string): Record<string, string> => ({
  ...webhookSignature.sign({ id, body, secrets: [SECRET] }),
});

/** An `Upstash-Signature` of a body for an address, signed now. */
const qstashSigned = (body: string, sub: string): Record<string, string> => {
  const nowS = Math.floor(Date.now() / 1000);
  const head = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      iss: 'Upstash',
      sub,
      iat: nowS,
      nbf: nowS,
      exp: nowS + 300,
      body: createHash('sha256').update(body).digest('base64url'),
    }),
  ).toString('base64url');
  const signature = createHmac('sha256', QSTASH_KEY)
    .update(`${head}.${payload}`)
    .digest('base64url');
  return { 'Upstash-Signature': `${head}.${payload}.${signature}`, 'Upstash-Message-Id': 'msg_1' };
};

beforeAll(async () => {
  config.load({ sources: [testTool.source({})] });
  const server = NodeHttpProvider.create().http({ port: 0, host: '127.0.0.1' }).attach();
  httpServer.mount({ controllers: [HooksController] });
  const address = await server.listen();
  base = `http://127.0.0.1:${String(address.port)}`;
});

afterAll(async () => {
  await httpServer.close();
  httpServer.$testReset();
  provider.$testClear('http-server');
  config.$testReset();
});

describe('@VerifyWebhook', () => {
  test('[webhook-t120] a signed call reaches the handler with the body as it was sent', async () => {
    const body = '{ "type" : "invoices.paid",\n "data": {"id": 1} }';
    const answer = await post('/standard', body, signed('msg_t120', body));
    assert.equal(answer.status, 204);
    assert.deepEqual(seen.standard.at(-1), { type: 'invoices.paid', data: { id: 1 } });
  });

  test('[webhook-t121] a changed body, a wrong secret, a missing header or a stale timestamp never reach the handler', async () => {
    const before = seen.standard.length;
    const body = '{"a":1}';
    const headers = signed('msg_t121', body);
    const stale: Record<string, string> = {
      ...webhookSignature.sign({
        id: 'msg_t121b',
        body,
        secrets: [SECRET],
        timestampS: Math.floor(Date.now() / 1000) - 3600,
      }),
    };
    const other: Record<string, string> = {
      ...webhookSignature.sign({
        id: 'msg_t121c',
        body,
        secrets: [webhookSignature.createSecret()],
      }),
    };
    const unsigned = Object.fromEntries(
      Object.entries(headers).filter(([k]) => k !== 'webhook-signature'),
    );
    for (const [sent, sentHeaders] of [
      ['{"a":2}', headers],
      [body, other],
      [body, unsigned],
      [body, stale],
    ] as const) {
      const answer = await post('/standard', sent, sentHeaders);
      assert.equal(answer.status, 401, JSON.stringify(sentHeaders));
    }
    assert.equal(seen.standard.length, before);
  });

  test('[webhook-t122] a repeat of a handled message is answered without running the handler again', async () => {
    const body = '{"n":122}';
    const headers = signed('msg_t122', body);
    assert.equal((await post('/standard', body, headers)).status, 204);
    const count = seen.standard.length;
    // A later try of the sender: the same id, a new timestamp and signature.
    const again = await post('/standard', body, signed('msg_t122', body));
    assert.equal(again.status, 204);
    assert.equal(seen.standard.length, count);
  });

  test('[webhook-t123] a repeat while the first try runs answers 409; the handler runs once', async () => {
    const body = '{"n":123}';
    const first = post('/slow', body, signed('msg_t123', body));
    await testTool.until(() => release !== undefined);
    const second = await post('/slow', body, signed('msg_t123', body));
    assert.equal(second.status, 409);
    assert.equal(
      ((await second.json()) as { name?: string }).name,
      'leyyo.webhook.receiver.WebhookInProgressError',
    );
    release?.();
    assert.equal((await first).status, 204);
    assert.equal(seen.slow.length, 1);
  });

  test('[webhook-t124] a failed handler frees the id, so the next try of the sender runs it', async () => {
    const body = '{"n":124}';
    assert.equal((await post('/flaky', body, signed('msg_t124', body))).status, 500);
    assert.equal((await post('/flaky', body, signed('msg_t124', body))).status, 204);
    assert.equal(seen.flaky.length, 2);
  });

  test('[webhook-t125] github: X-Hub-Signature-256 over the raw body with any of the secrets; ids off runs every call', async () => {
    const body = '{"action":"opened"}';
    const signature = `sha256=${createHmac('sha256', GITHUB_SECRET).update(body).digest('hex')}`;
    const headers = { 'X-Hub-Signature-256': signature, 'X-GitHub-Delivery': 'd-125' };
    assert.equal((await post('/github', body, headers)).status, 204);
    assert.equal((await post('/github', body, headers)).status, 204);
    assert.equal(seen.github.length, 2);
    const forged = await post('/github', '{"action":"closed"}', headers);
    assert.equal(forged.status, 401);
    assert.equal(seen.github.length, 2);
  });

  test('[webhook-t126] the memory store: claimed, running, done, and free again after release or its time', async () => {
    const store = memoryWebhookIdStore();
    assert.equal(await store.claim('k', 60_000), 'claimed');
    assert.equal(await store.claim('k', 60_000), 'running');
    await store.release('k');
    assert.equal(await store.claim('k', 60_000), 'claimed');
    await store.complete('k', 60_000);
    assert.equal(await store.claim('k', 60_000), 'done');
    assert.equal(await store.claim('short', 0), 'claimed');
    assert.equal(await store.claim('short', 60_000), 'claimed');
  });

  test('[webhook-t127] options without secrets, or with another scheme, are developer errors', () => {
    const error = testTool.errorOf(() =>
      VerifyWebhook({} as unknown as Parameters<typeof VerifyWebhook>[0]),
    ) as DeveloperError;
    assert.equal(error.code, 'leyyo.webhook.receiver.no-secrets');
    const scheme = testTool.errorOf(() =>
      VerifyWebhook({ scheme: 'paypal' as 'github', secrets: ['s'] }),
    ) as DeveloperError;
    assert.equal(scheme.code, 'leyyo.webhook.receiver.unknown-scheme');
  });
});

describe('qstash on a route', () => {
  test('[webhook-t132] the url option checks the sub claim: a message signed for another address is refused', async () => {
    const body = '{"to":"zosia@mail.example"}';
    const refused = await post('/qstash', body, qstashSigned(body, 'https://velo.example/other'));
    assert.equal(refused.status, 401);
    assert.equal(seen.qstash.length, 0);
    const passed = await post('/qstash', body, qstashSigned(body, QSTASH_URL));
    assert.equal(passed.status, 204);
    assert.equal(seen.qstash.length, 1);
  });
});
