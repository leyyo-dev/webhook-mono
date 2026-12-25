import { afterAll, beforeAll, describe, onTestFinished, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { createHash, createHmac } from 'node:crypto';
import {
  BaseError,
  config,
  Input,
  Output,
  provider,
  registry,
  ServiceUnavailableError,
  type DeveloperError,
  developerWarnings,
} from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { HttpApi, Post, Status } from '@leyyo/common-http';
import { Controller, httpServer } from '@leyyo/server';
import { NodeHttpProvider } from '@leyyo/server-node';
import { webhookSignature } from '@leyyo/webhook-signature';
import {
  memoryWebhookIdStore,
  VerifyWebhook,
  webhookReceivers,
  type WebhookIdStore,
} from '@leyyo/webhook-receiver';

const SECRET = webhookSignature.createSecret();
const GITHUB_SECRET = 'gh-secret';
const QSTASH_KEY = 'sig_7kYjw48mhY7kAjqNGcy6cr29RJ6r';
const QSTASH_URL = 'https://velo.example/hooks/qstash';
const SHOPIFY_SECRET = 'shpss_secret';
const ids: WebhookIdStore = memoryWebhookIdStore();

/** What `complete` of the qstash store was given: the key and how long it is kept. */
const completed: { key: string; keepMs: number }[] = [];
const memory = memoryWebhookIdStore();
/** A memory store that writes down what it completes. */
const qstashIds: WebhookIdStore = {
  name: 'qstash-recording',
  claim: (key, ttlMs) => memory.claim(key, ttlMs),
  complete: (key, keepMs) => {
    completed.push({ key, keepMs });
    return memory.complete(key, keepMs);
  },
  release: (key) => memory.release(key),
};

/** The routes whose handlers count what they saw. */
type Route =
  | 'standard'
  | 'copy'
  | 'github'
  | 'githubOnce'
  | 'shopify'
  | 'slow'
  | 'flaky'
  | 'qstash'
  | 'qstashOnce';

/** What the handlers saw: the parsed bodies, by route. */
const seen: Record<Route, unknown[]> = {
  qstash: [],
  qstashOnce: [],
  standard: [],
  copy: [],
  github: [],
  githubOnce: [],
  shopify: [],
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
  @VerifyWebhook({ secrets: () => [SECRET] })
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

  @Post('/standard-copy')
  @VerifyWebhook({ secrets: [SECRET] })
  @Input('unknown')
  @Output('undefined')
  @Status(204)
  copy(input: unknown): Promise<void> {
    seen.copy.push(input);
    return Promise.resolve();
  }

  @Post('/github-once')
  @VerifyWebhook({ scheme: 'github', secrets: [GITHUB_SECRET] })
  @Input('unknown')
  @Output('undefined')
  @Status(204)
  githubOnce(input: unknown): Promise<void> {
    seen.githubOnce.push(input);
    return Promise.resolve();
  }

  @Post('/shopify')
  @VerifyWebhook({ scheme: 'shopify', secrets: [SHOPIFY_SECRET] })
  @Input('unknown')
  @Output('undefined')
  @Status(204)
  shopify(input: unknown): Promise<void> {
    seen.shopify.push(input);
    return Promise.resolve();
  }

  @Post('/qstash-once')
  @VerifyWebhook({ scheme: 'qstash', secrets: [QSTASH_KEY], url: QSTASH_URL, ids: 'qstash' })
  @Input('unknown')
  @Output('undefined')
  @Status(204)
  qstashOnce(input: unknown): Promise<void> {
    seen.qstashOnce.push(input);
    return Promise.resolve();
  }

  @Post('/slow')
  @VerifyWebhook({ secrets: [SECRET] })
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
  @VerifyWebhook({ secrets: [SECRET] })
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

/** The `n` of a body the handlers saw. */
const nOf = (body: unknown): number => (body as { n?: number }).n ?? -1;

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

/** An `X-Hub-Signature-256` of a body. */
const githubSigned = (body: string, delivery: string): Record<string, string> => ({
  'X-Hub-Signature-256': `sha256=${createHmac('sha256', GITHUB_SECRET).update(body).digest('hex')}`,
  'X-GitHub-Delivery': delivery,
});

/** An `X-Shopify-Hmac-Sha256` of a body. */
const shopifySigned = (body: string, id: string): Record<string, string> => ({
  'X-Shopify-Hmac-Sha256': createHmac('sha256', SHOPIFY_SECRET).update(body).digest('base64'),
  'X-Shopify-Webhook-Id': id,
});

/**
 * An `Upstash-Signature` of a body for an address, signed now, with the claims given over the
 * usual ones, and an `Upstash-Message-Id`.
 */
const qstashSigned = (
  body: string,
  sub: string,
  claims: Record<string, unknown> = {},
  messageId = 'msg_1',
): Record<string, string> => {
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
      ...claims,
    }),
  ).toString('base64url');
  const signature = createHmac('sha256', QSTASH_KEY)
    .update(`${head}.${payload}`)
    .digest('base64url');
  return {
    'Upstash-Signature': `${head}.${payload}.${signature}`,
    'Upstash-Message-Id': messageId,
  };
};

beforeAll(async () => {
  config.load({ sources: [testTool.source({})] });
  webhookReceivers.attach('main', ids);
  webhookReceivers.attach('qstash', qstashIds);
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
  webhookReceivers.$testReset();
});

describe('@VerifyWebhook', () => {
  test('[webhook-t180] its definition says the route is secured, by itself and on a route only: the tags a security layer reads to ask for no @Authenticate', () => {
    // `security`: the route counts as secured for the HTTP server. `secures-itself`: no security
    // layer is missing (@leyyo/core) and no user is asked for at start (@leyyo/security).
    const tags = registry.get(VerifyWebhook).tags;
    for (const tag of ['security', 'secures-itself', 'route-only']) {
      assert.ok(tags.includes(tag), tag);
    }
  });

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

  test('[webhook-t187] a store that fails to mark a handled message done does not fail the call: the sender gets its answer and does not send it again', async () => {
    const complete = vi
      .spyOn(ids, 'complete')
      .mockRejectedValueOnce(new ServiceUnavailableError({ store: 'ids' }));
    const body = '{"n":187}';
    const before = seen.standard.length;
    assert.equal((await post('/standard', body, signed('msg_t187', body))).status, 204);
    assert.equal(complete.mock.calls.length, 1);
    assert.equal(seen.standard.length, before + 1);
    // Still held as running: a repeat waits, the handler does not run again.
    assert.equal((await post('/standard', body, signed('msg_t187', body))).status, 409);
    complete.mockRestore();
  });

  test('[webhook-t188] a store that fails to free the id of a failed handler leaves the error of the handler; the id is freed with the token it was claimed with', async () => {
    const claim = vi.spyOn(ids, 'claim');
    const release = vi
      .spyOn(ids, 'release')
      .mockRejectedValueOnce(new ServiceUnavailableError({ store: 'ids' }));
    shouldFail = true;
    const body = '{"n":188}';
    // The handler's own error is a 500, the store's a 503.
    assert.equal((await post('/flaky', body, signed('msg_t188', body))).status, 500);
    const token = claim.mock.calls[0]?.[2];
    assert.equal(typeof token, 'string');
    assert.equal(release.mock.calls[0]?.[1], token);
    claim.mockRestore();
    release.mockRestore();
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

  test('[webhook-t189] the memory store frees an id only for the call that holds it', async () => {
    const store = memoryWebhookIdStore();
    assert.equal(await store.claim('k', 0, 'slow'), 'claimed');
    // The time of the slow call ended: another one holds the id now.
    assert.equal(await store.claim('k', 60_000, 'next'), 'claimed');
    await store.release('k', 'slow');
    assert.equal(await store.claim('k', 60_000, 'third'), 'running');
    // The slow call handled the message after all; the other one failing does not undo it.
    await store.complete('k', 60_000);
    await store.release('k', 'next');
    assert.equal(await store.claim('k', 60_000, 'third'), 'done');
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

describe('the run-once key is signed', () => {
  test('[webhook-t144] github: a replay with another X-GitHub-Delivery runs once', async () => {
    const body = '{"action":"opened","n":144}';
    assert.equal((await post('/github-once', body, githubSigned(body, 'd-144'))).status, 204);
    const replay = await post('/github-once', body, githubSigned(body, 'd-144-forged'));
    assert.equal(replay.status, 204);
    assert.equal(seen.githubOnce.length, 1);
  });

  test('[webhook-t145] shopify: a replay with another X-Shopify-Webhook-Id runs once', async () => {
    const body = '{"order":145}';
    assert.equal((await post('/shopify', body, shopifySigned(body, 'w-145'))).status, 204);
    const replay = await post('/shopify', body, shopifySigned(body, 'w-145-forged'));
    assert.equal(replay.status, 204);
    assert.equal(seen.shopify.length, 1);
  });

  test('[webhook-t146] qstash: a replay with another Upstash-Message-Id runs once', async () => {
    const body = '{"n":146}';
    const headers = qstashSigned(body, QSTASH_URL, { jti: 'jwt_146' }, 'msg_146');
    assert.equal((await post('/qstash-once', body, headers)).status, 204);
    const replay = await post('/qstash-once', body, { ...headers, 'Upstash-Message-Id': 'msg_x' });
    assert.equal(replay.status, 204);
    assert.equal(seen.qstashOnce.filter((b) => nOf(b) === 146).length, 1);
  });

  test('[webhook-t147] two genuine deliveries with different signatures both run', async () => {
    const [first, second] = ['{"n":1471}', '{"n":1472}'];
    assert.equal((await post('/github-once', first, githubSigned(first, 'd-1471'))).status, 204);
    assert.equal((await post('/github-once', second, githubSigned(second, 'd-1472'))).status, 204);
    assert.equal((await post('/shopify', first, shopifySigned(first, 'w-1471'))).status, 204);
    assert.equal((await post('/shopify', second, shopifySigned(second, 'w-1472'))).status, 204);
    const body = '{"n":1473}';
    for (const jti of ['jwt_1473a', 'jwt_1473b']) {
      const answer = await post('/qstash-once', body, qstashSigned(body, QSTASH_URL, { jti }));
      assert.equal(answer.status, 204);
    }
    assert.equal(seen.githubOnce.filter((b) => [1471, 1472].includes(nOf(b))).length, 2);
    assert.equal(seen.shopify.filter((b) => [1471, 1472].includes(nOf(b))).length, 2);
    assert.equal(seen.qstashOnce.filter((b) => nOf(b) === 1473).length, 2);
  });

  test('[webhook-t148] the same delivery on two paths of one store runs once', async () => {
    const body = '{"n":148}';
    const headers = signed('msg_t148', body);
    assert.equal((await post('/standard', body, headers)).status, 204);
    const before = seen.standard.length;
    assert.equal((await post('/standard-copy', body, headers)).status, 204);
    assert.equal(seen.copy.length, 0);
    assert.equal(seen.standard.length, before);
  });

  test('[webhook-t149] qstash: the key is the jti of the signed token, kept until its exp when that is sooner than keepMs', async () => {
    const body = '{"n":149}';
    const exp = Math.floor(Date.now() / 1000) + 60;
    const headers = qstashSigned(body, QSTASH_URL, { jti: 'jwt_149', exp }, 'msg_149');
    assert.equal((await post('/qstash-once', body, headers)).status, 204);
    const entry = completed.find((c) => c.key === 'qstash:jwt_149');
    assert.ok(entry !== undefined, JSON.stringify(completed));
    // exp plus the tolerance (5 minutes) from now: at most 6 minutes, far below 24 hours.
    assert.ok(entry.keepMs > 0 && entry.keepMs <= 360_000, String(entry.keepMs));
  });
});

describe('the stores of webhook ids', () => {
  /** Forgets the stores for a test and puts the ones of the routes back after it. */
  const fresh = (): void => {
    webhookReceivers.$testReset();
    onTestFinished(() => {
      vi.unstubAllEnvs();
      webhookReceivers.$testReset();
      webhookReceivers.attach('main', ids);
      webhookReceivers.attach('qstash', qstashIds);
    });
  };

  test('[webhook-t169] stores are kept by name: a taken, an invalid or an unknown name and an ids option that is no name are developer errors', () => {
    fresh();
    const store = memoryWebhookIdStore();
    assert.equal(webhookReceivers.attach('payments', store), store);
    assert.equal(webhookReceivers.get('payments'), store);
    const codeOf = (run: () => unknown): string | undefined =>
      (testTool.errorOf(run) as DeveloperError | undefined)?.code;
    assert.equal(
      codeOf(() => webhookReceivers.attach('payments', memoryWebhookIdStore())),
      'leyyo.webhook.receiver.name-taken',
    );
    assert.equal(
      codeOf(() => webhookReceivers.attach('Payments', memoryWebhookIdStore())),
      'leyyo.webhook.receiver.invalid-name',
    );
    assert.equal(
      codeOf(() => webhookReceivers.get('billing')),
      'leyyo.webhook.receiver.unknown',
    );
    assert.equal(
      codeOf(() => VerifyWebhook({ secrets: ['s'], ids: store as unknown as string })),
      'leyyo.webhook.receiver.invalid-ids',
    );
    assert.equal(webhookReceivers.find(), undefined);
    assert.equal(
      webhookReceivers.get().name,
      'memory',
      'a memory main is made when none is attached',
    );
  });

  test('[webhook-t177] an empty reason of the option never hides the variable: the memory store of ids runs and is logged once with the reason of the variable', async () => {
    fresh();
    vi.stubEnv('DEPLOY_ENV', 'production');
    config.$testReset();
    config.load({
      sources: [testTool.source({ WEBHOOK_RECEIVER_MEMORY_REASON: 'a preview deploy' })],
    });
    onTestFinished(() => {
      config.$testReset();
      config.load({ sources: [testTool.source({})] });
    });
    const warned = vi.spyOn(developerWarnings, 'warn');
    onTestFinished(() => {
      warned.mockRestore();
    });
    webhookReceivers.attach('qstash', qstashIds);
    webhookReceivers.attachMemory('main', { memory: { reason: ' ' } });
    await webhookReceivers.open();
    await webhookReceivers.stop();
    assert.deepEqual(
      warned.mock.calls
        .filter((c) => c[0] === 'leyyo.webhook.receiver.memory.exception')
        .map((c) => c[2]?.['reason']),
      ['a preview deploy'],
    );
  });

  test('[webhook-t179] in a process that never starts the receiver host the first call that asks for a memory store of ids checks it: refused without a reason, logged once with one', async () => {
    fresh();
    vi.stubEnv('DEPLOY_ENV', 'production');
    const warned = vi.spyOn(developerWarnings, 'warn');
    onTestFinished(() => {
      warned.mockRestore();
      config.$testReset();
      config.load({ sources: [testTool.source({})] });
    });
    const logged = (): (Record<string, unknown> | undefined)[] =>
      warned.mock.calls
        .filter((c) => c[0] === 'leyyo.webhook.receiver.memory.exception')
        .map((c) => c[2]);
    const refusedOf = (name?: string): string | undefined =>
      testTool.codeOf(() => webhookReceivers.get(name));
    config.$testReset();
    const early = webhookReceivers.attachMemory('early');
    // Before the config stage the variable cannot be read: nothing is decided yet.
    assert.equal(webhookReceivers.get('early'), early);
    config.load({ sources: [testTool.source({})] });
    webhookReceivers.attachMemory('bare');
    for (let attempt = 0; attempt < 2; attempt++) {
      // An attached store asked before and after the config stage, and the main a call would make.
      assert.equal(refusedOf('early'), 'leyyo.webhook.receiver.memory-refused');
      assert.equal(refusedOf('bare'), 'leyyo.webhook.receiver.memory-refused');
      assert.equal(refusedOf(), 'leyyo.webhook.receiver.memory-refused');
    }
    assert.equal(webhookReceivers.find(), undefined, 'a refused main is not kept');
    assert.deepEqual(logged(), []);

    const stated = webhookReceivers.attachMemory('stated', { memory: { reason: 'one pod' } });
    assert.equal(webhookReceivers.get('stated'), stated);
    assert.equal(await webhookReceivers.get('stated').claim('m-1', 1_000), 'claimed');
    assert.deepEqual(
      logged().map((i) => [i?.['name'], i?.['reason']]),
      [['stated', 'one pod']],
    );
    assert.match(String(logged()[0]?.['hint']), /taken as given and cannot be checked/);
  });

  test('[webhook-t170] the start checks the names the routes use, and refuses a memory store outside development and test without a reason', async () => {
    fresh();
    // The routes of this file use main and qstash: qstash is unknown now.
    assert.equal(
      await testTool.rejectionCodeOf(webhookReceivers.open()),
      'leyyo.webhook.receiver.unknown',
    );
    webhookReceivers.$testReset();
    webhookReceivers.attach('qstash', qstashIds);
    await webhookReceivers.open();
    assert.equal(webhookReceivers.get().name, 'memory');
    webhookReceivers.$testReset();
    vi.stubEnv('DEPLOY_ENV', 'production');
    webhookReceivers.attach('qstash', qstashIds);
    assert.equal(
      await testTool.rejectionCodeOf(webhookReceivers.open()),
      'leyyo.webhook.receiver.memory-refused',
    );
    assert.equal(webhookReceivers.find(), undefined, 'a refused main is not kept');
    webhookReceivers.$testReset();
    webhookReceivers.attach('qstash', qstashIds);
    webhookReceivers.attachMemory('main', { memory: { reason: 'one pod' } });
    await webhookReceivers.open();
    await webhookReceivers.stop();
  });
});
