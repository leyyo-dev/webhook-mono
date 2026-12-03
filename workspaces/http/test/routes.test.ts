import { afterAll, beforeAll, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { config, provider, settings, type DeveloperError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { MemoryHttpClientProvider } from '@leyyo/http/testing';
import { dataProtection, keyRing } from '@leyyo/protect';
import { MemoryKeyStore } from '@leyyo/protect/testing';
import { Controller, HTTP_REQUEST, httpServer } from '@leyyo/server';
import { NodeHttpProvider } from '@leyyo/server-node';
import { webhooks, WebhookSettings } from '@leyyo/webhook';
import { memoryWebhookReceiver, memoryWebhookStore } from '@leyyo/webhook/testing';
import { WebhookControllers } from '@leyyo/webhook-http';
import type {
  CreatedEndpoint,
  QueuedDeliveries,
  WebhookAttempt,
  WebhookDelivery,
  WebhookEndpoint,
  WebhookMessage,
} from '@leyyo/webhook-types';

/** The owner of a call: the `owner-id` header, standing in for the claims of a real service. */
const hooks = WebhookControllers({
  ownerOf: (ctx) => ctx?.find(HTTP_REQUEST)?.headers['owner-id'],
});

@Controller()
class HookEndpointsController extends hooks.endpoints {}

@Controller()
class HookDeliveriesController extends hooks.deliveries {}

/** The status and the parsed body of an answer. */
interface Answer<T> {
  readonly status: number;
  readonly body: T;
}

interface List<T> {
  readonly items: T[];
  readonly pagination: { limit?: number; offset?: number; total?: number };
}

let base = '';
const receiver = memoryWebhookReceiver();

/** A call of `owner` (`null`: no owner) to a route below `/billing/webhooks`. */
async function call(
  method: string,
  path: string,
  owner: string | null = 'org-1',
  body?: unknown,
): Promise<Answer<unknown>> {
  const response = await fetch(`${base}/billing/webhooks${path}`, {
    method,
    headers: {
      ...(owner === null ? {} : { 'owner-id': owner }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text === '' ? undefined : (JSON.parse(text) as unknown) };
}

/** A new endpoint of `owner`. */
async function created(owner = 'org-1', types = ['invoices.*']): Promise<CreatedEndpoint> {
  const answer = (await call('POST', '/endpoints', owner, {
    url: 'https://hooks.example.com/in',
    types,
  })) as Answer<CreatedEndpoint>;
  assert.equal(answer.status, 201);
  return answer.body;
}

beforeAll(async () => {
  config.$testReset();
  config.load({
    sources: [testTool.source({ PROTECT_MASTER_KEYS: randomBytes(32).toString('base64') })],
  });
  dataProtection.configure({ store: new MemoryKeyStore() });
  await keyRing.refresh();
  webhooks.use(memoryWebhookStore());
  MemoryHttpClientProvider.create().client({ timeoutMs: 1000 }).handle(receiver.handle).attach();
  const server = NodeHttpProvider.create()
    .http({ port: 0, host: '127.0.0.1', contextPath: 'billing' })
    .attach();
  httpServer.mount({ controllers: [HookEndpointsController, HookDeliveriesController] });
  const address = await server.listen();
  base = `http://127.0.0.1:${String(address.port)}`;
});

beforeEach(() => {
  settings.get(WebhookSettings);
  settings.$testSet(WebhookSettings, { jitter: 0 });
});

afterAll(async () => {
  await httpServer.close();
  httpServer.$testReset();
  webhooks.$testReset();
  settings.$testReset();
  provider.$testClear('http-server');
  provider.$testClear('http-client');
  config.$testReset();
});

describe('endpoints', () => {
  test('[webhook-t82] create answers 201 with the secret once; reads and lists of the owner show no secret', async () => {
    const { endpoint, secret } = await created();
    assert.match(secret, /^whsec_/);
    assert.equal(endpoint.owner, 'org-1');
    const one = (await call('GET', `/endpoints/${endpoint.id}`)) as Answer<WebhookEndpoint>;
    assert.equal(one.status, 200);
    assert.equal(one.body.id, endpoint.id);
    assert.ok(!JSON.stringify(one.body).includes('secret'));
    await created('org-1', ['*']);
    const list = (await call('GET', '/endpoints?limit=1&offset=0')) as Answer<
      List<WebhookEndpoint>
    >;
    assert.equal(list.status, 200);
    assert.equal(list.body.items.length, 1);
    assert.ok((list.body.pagination.total ?? 0) >= 2);
    assert.ok(!JSON.stringify(list.body).includes('secret'));
  });

  test('[webhook-t83] a call without an owner is 401; the records of another owner are 404', async () => {
    const { endpoint } = await created();
    assert.equal((await call('GET', '/endpoints', null)).status, 401);
    for (const [method, path] of [
      ['GET', `/endpoints/${endpoint.id}`],
      ['PATCH', `/endpoints/${endpoint.id}`],
      ['DELETE', `/endpoints/${endpoint.id}`],
      ['POST', `/endpoints/${endpoint.id}/pause`],
      ['POST', `/endpoints/${endpoint.id}/rotate-secret`],
      ['POST', `/endpoints/${endpoint.id}/send-test`],
      ['GET', `/endpoints/${endpoint.id}/deliveries`],
    ] as const) {
      const answer = await call(method, path, 'org-2', method === 'GET' ? undefined : {});
      assert.equal(answer.status, 404, `${method} ${path}`);
    }
    const foreign = (await call('GET', '/endpoints', 'org-2')) as Answer<List<WebhookEndpoint>>;
    assert.ok(foreign.body.items.every((e) => e.owner === 'org-2'));
  });

  test('[webhook-t160] a route acts for the owner of the call, never for an owner named in the body', async () => {
    const answer = (await call('POST', '/endpoints', 'org-1', {
      owner: 'org-2',
      url: 'https://hooks.example.com/in',
      types: ['invoices.*'],
    })) as Answer<CreatedEndpoint>;
    // The body's owner is not part of the input; the owner is the one ownerOf gives.
    assert.equal(answer.status, 201);
    assert.equal(answer.body.endpoint.owner, 'org-1');
    const id = answer.body.endpoint.id;
    assert.equal((await call('GET', `/endpoints/${id}`, 'org-2')).status, 404);
    const listed = (await call('GET', '/endpoints', 'org-2')) as Answer<List<WebhookEndpoint>>;
    assert.ok(listed.body.items.every((e) => e.owner === 'org-2'));
  });

  test('[webhook-t84] update changes the URL, the types and clears the description; wrong values are 400', async () => {
    const { endpoint } = await created();
    const updated = (await call('PATCH', `/endpoints/${endpoint.id}`, 'org-1', {
      url: 'https://other.example.com/hook',
      types: ['orders.*'],
      description: null,
    })) as Answer<WebhookEndpoint>;
    assert.equal(updated.status, 200);
    assert.equal(updated.body.url, 'https://other.example.com/hook');
    assert.deepEqual(updated.body.types, ['orders.*']);
    for (const body of [{ url: 'http://localhost/a' }, { types: [] }, { types: ['Bad'] }]) {
      const answer = await call('PATCH', `/endpoints/${endpoint.id}`, 'org-1', body);
      assert.equal(answer.status, 400, JSON.stringify(body));
    }
    const refused = await call('POST', '/endpoints', 'org-1', {
      url: 'https://10.0.0.1/a',
      types: ['*'],
    });
    assert.equal(refused.status, 400);
  });

  test('[webhook-t85] pause, resume and disable change the status; rotate-secret gives a new secret', async () => {
    const { endpoint, secret } = await created();
    const paused = (await call('POST', `/endpoints/${endpoint.id}/pause`, 'org-1', {
      ms: 60_000,
    })) as Answer<WebhookEndpoint>;
    assert.equal(paused.status, 200);
    assert.equal(paused.body.status, 'paused');
    assert.ok(paused.body.pausedUntil !== undefined);
    const disabled = (await call(
      'POST',
      `/endpoints/${endpoint.id}/disable`,
      'org-1',
      {},
    )) as Answer<WebhookEndpoint>;
    assert.equal(disabled.body.status, 'disabled');
    assert.equal(disabled.body.disabledReason, 'owner');
    const resumed = (await call(
      'POST',
      `/endpoints/${endpoint.id}/resume`,
      'org-1',
      {},
    )) as Answer<WebhookEndpoint>;
    assert.equal(resumed.body.status, 'active');
    const rotated = (await call(
      'POST',
      `/endpoints/${endpoint.id}/rotate-secret`,
      'org-1',
      {},
    )) as Answer<{ secret: string }>;
    assert.equal(rotated.status, 200);
    assert.match(rotated.body.secret, /^whsec_/);
    assert.notEqual(rotated.body.secret, secret);
  });

  test('[webhook-t86] remove answers 204; the endpoint is gone', async () => {
    const { endpoint } = await created();
    assert.equal((await call('DELETE', `/endpoints/${endpoint.id}`)).status, 204);
    assert.equal((await call('GET', `/endpoints/${endpoint.id}`)).status, 404);
  });
});

describe('messages and deliveries', () => {
  test('[webhook-t87] send-test queues one delivery to the endpoint, whatever its types, and it is sent', async () => {
    const { endpoint, secret } = await created('org-1', ['orders.*']);
    const queued = (await call(
      'POST',
      `/endpoints/${endpoint.id}/send-test`,
      'org-1',
      {},
    )) as Answer<QueuedDeliveries>;
    assert.equal(queued.status, 202);
    assert.equal(queued.body.deliveryIds.length, 1);
    const pending = (await call(
      'GET',
      `/endpoints/${endpoint.id}/deliveries?status=pending`,
    )) as Answer<List<WebhookDelivery>>;
    assert.deepEqual(
      pending.body.items.map((d) => d.id),
      queued.body.deliveryIds,
    );
    receiver.reset();
    await webhooks.runDue(new Date());
    const [sent] = receiver.calls;
    assert.ok(sent !== undefined);
    assert.equal(receiver.verify(sent, [secret]).id, queued.body.messageId);
    assert.equal((JSON.parse(sent.body) as { type: string }).type, 'webhooks.test-sent');
  });

  test('[webhook-t88] a message, its deliveries and its replay; the delivery shows no claim, its attempts are listed', async () => {
    const { endpoint } = await created('org-1', ['invoices.*']);
    const { messageId } = await webhooks.emit({
      owner: 'org-1',
      type: 'invoices.invoice-paid',
      data: { invoiceId: 'inv-9' },
      endpointIds: [endpoint.id],
    });
    await webhooks.runDue(new Date());
    const message = (await call('GET', `/messages/${messageId}`)) as Answer<WebhookMessage>;
    assert.equal(message.status, 200);
    const sentBody = JSON.parse(message.body.body) as { data: { invoiceId: string } };
    assert.equal(sentBody.data.invoiceId, 'inv-9');
    const deliveries = (await call('GET', `/messages/${messageId}/deliveries`)) as Answer<
      List<WebhookDelivery>
    >;
    const [delivery] = deliveries.body.items;
    assert.equal(delivery?.status, 'succeeded');
    const one = (await call('GET', `/deliveries/${delivery.id}`)) as Answer<WebhookDelivery>;
    assert.equal(one.status, 200);
    assert.ok(!('claimedBy' in one.body) && !('claimedUntil' in one.body));
    const attempts = (await call('GET', `/deliveries/${delivery.id}/attempts`)) as Answer<
      List<WebhookAttempt>
    >;
    assert.equal(attempts.body.items.length, 1);
    assert.equal(attempts.body.items[0]?.status, 200);
    const replayed = (await call('POST', `/messages/${messageId}/replay`, 'org-1', {
      endpointId: endpoint.id,
    })) as Answer<QueuedDeliveries>;
    assert.equal(replayed.status, 202);
    assert.equal(replayed.body.deliveryIds.length, 1);
    const foreign = await created('org-2');
    const refused = await call('POST', `/messages/${messageId}/replay`, 'org-1', {
      endpointId: foreign.endpoint.id,
    });
    assert.equal(refused.status, 404);
    for (const path of [
      `/messages/${messageId}`,
      `/messages/${messageId}/deliveries`,
      `/deliveries/${delivery.id}`,
      `/deliveries/${delivery.id}/attempts`,
    ]) {
      assert.equal((await call('GET', path, 'org-2')).status, 404, path);
    }
  });
});

describe('keys', () => {
  test('[webhook-t107] public-keys gives the public keys of WEBHOOK_SIGNING_KEYS, none without them', async () => {
    const none = (await call('GET', '/public-keys')) as Answer<{ publicKeys: string[] }>;
    assert.equal(none.status, 200);
    assert.deepEqual(none.body.publicKeys, []);
  });
});

describe('setup', () => {
  test('[webhook-t89] WebhookControllers without ownerOf is a developer error', () => {
    const error = testTool.errorOf(() => WebhookControllers({} as never)) as DeveloperError;
    assert.equal(error.code, 'leyyo.webhook.http.no-owner-of');
  });
});
