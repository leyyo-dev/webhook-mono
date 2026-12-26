import { afterEach, beforeEach, describe, onTestFinished, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import {
  backgroundWork,
  config,
  type DeveloperError,
  Injectable,
  metricFactory,
  type MetricBackend,
  type MetricLabels,
  type MetricSpec,
  OnVerify,
  provider,
  scheduledRounds,
  settings,
  testResets,
  developerWarnings,
} from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { HttpClientAddressRefusedError, HttpClientNetworkError } from '@leyyo/http';
import { MemoryHttpClientProvider, type MemoryHttpClientReply } from '@leyyo/http/testing';
import { dataProtection, keyRing } from '@leyyo/protect';
import { WebhookSignatureInvalidError, webhookSignature } from '@leyyo/webhook-signature';
import {
  WebhookBodyTooLargeError,
  WebhookHost,
  WebhookRecordNotFoundError,
  WebhookSettings,
  WebhookTypeInvalidError,
  WebhookUrlInvalidError,
  webhookEndpoints,
  webhookMetrics,
  webhooks,
  type WebhookDeliveryEvent,
  type WebhookEndpointEvent,
  type WebhookStore,
} from '@leyyo/webhook';
import {
  memoryWebhookReceiver,
  memoryWebhookStore,
  type MemoryWebhookReceiver,
} from '@leyyo/webhook/testing';

const T0 = new Date('2026-11-26T09:00:00.000Z');
const at = (ms: number): Date => new Date(T0.getTime() + ms);
const iso = (ms: number): string => at(ms).toISOString();
const reply = (
  status: number,
  headers: Record<string, string> = {},
  body = '',
): MemoryHttpClientReply => ({
  status,
  headers,
  body: new TextEncoder().encode(body),
});

let receiver: MemoryWebhookReceiver;
let masterKey = '';
let store: WebhookStore;

const setSettings = (values: Partial<WebhookSettings>): void => {
  settings.get(WebhookSettings);
  settings.$testSet(WebhookSettings, { jitter: 0, ...values });
};

/** An endpoint of org-1 for `types`, with its secret. */
async function endpointFor(
  types: readonly string[] = ['invoices.*'],
  owner = 'org-1',
): Promise<{ id: string; secret: string }> {
  const created = await webhookEndpoints.create({
    owner,
    url: `https://hooks.example.com/${owner}?token=abc`,
    types,
  });
  return { id: created.endpoint.id, secret: created.secret };
}

const paid = (n = 1, owner = 'org-1'): Parameters<typeof webhooks.emit>[0] => ({
  owner,
  type: 'invoices.invoice-paid',
  data: { invoiceId: `inv-${String(n)}` },
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  config.$testReset();
  masterKey = randomBytes(32).toString('base64');
  config.load({ sources: [testTool.source({ PROTECT_MASTER_KEYS: masterKey })] });
  dataProtection.attachMemory();
  await keyRing.refresh();
  setSettings({});
  store = memoryWebhookStore();
  webhooks.attach('main', store);
  receiver = memoryWebhookReceiver();
  MemoryHttpClientProvider.create().client({ timeoutMs: 1000 }).handle(receiver.handle).attach();
});

afterEach(async () => {
  vi.useRealTimers();
  await webhooks.stop();
  scheduledRounds.$testReset();
  backgroundWork.$testReset();
  await testResets.$testRun();
  settings.$testReset();
  provider.$testClear('http-client');
  config.$testReset();
});

describe('emit', () => {
  test('[webhook-t34] keeps a message and one delivery per endpoint of the owner that takes its type', async () => {
    await endpointFor(['invoices.invoice-paid']);
    await endpointFor(['invoices.*']);
    await endpointFor(['*']);
    await endpointFor(['orders.*']);
    const paused = await endpointFor(['*']);
    await webhookEndpoints.pause(paused.id);
    const disabled = await endpointFor(['*']);
    await webhookEndpoints.disable(disabled.id);
    await endpointFor(['*'], 'org-2');
    const emitted = await webhooks.emit(paid());
    assert.equal(emitted.outcome, 'added');
    assert.equal(emitted.deliveries, 4);
    assert.match(emitted.messageId, /^msg_[0-9a-f-]{36}$/);
    const message = await webhooks.findMessage(emitted.messageId);
    assert.deepEqual(JSON.parse(message?.body ?? ''), {
      type: 'invoices.invoice-paid',
      timestamp: T0.toISOString(),
      data: { invoiceId: 'inv-1' },
    });
    const list = await webhooks.listDeliveries({ messageId: emitted.messageId });
    assert.equal(list.pagination.total, 4);
    assert.ok(list.items.every((d) => d.status === 'pending' && d.nextAt === T0.toISOString()));
  });

  test('[webhook-t81] endpointIds sends only to those endpoints of the owner, whatever their filters', async () => {
    const orders = await endpointFor(['orders.*']);
    await endpointFor(['invoices.*']);
    const disabled = await endpointFor(['*']);
    await webhookEndpoints.disable(disabled.id);
    const foreign = await endpointFor(['*'], 'org-2');
    const emitted = await webhooks.emit({
      ...paid(),
      endpointIds: [orders.id, disabled.id, foreign.id, 'ep_missing'],
    });
    assert.equal(emitted.deliveries, 1);
    const [delivery] = (await webhooks.listDeliveries({ messageId: emitted.messageId })).items;
    assert.equal(delivery?.endpointId, orders.id);
  });

  test('[webhook-t35] a key makes the message one of its kind for its owner', async () => {
    await endpointFor();
    const first = await webhooks.emit({ ...paid(), key: 'invoice-paid:1' });
    const again = await webhooks.emit({ ...paid(2), key: 'invoice-paid:1' });
    assert.equal(again.messageId, first.messageId);
    assert.equal(again.outcome, 'kept');
    assert.equal(again.deliveries, 0);
    const other = await webhooks.emit({ ...paid(1, 'org-2'), key: 'invoice-paid:1' });
    assert.notEqual(other.messageId, first.messageId);
    assert.equal((await webhooks.listDeliveries({ owner: 'org-1' })).pagination.total, 1);
  });

  test('[webhook-t36] a wrong type, owner, key or data, or a body over the limit, is refused', async () => {
    for (const type of ['Invoices.Paid', 'invoices', 'invoices.*', '*', 'a..b', '']) {
      const error = await testTool.rejectionOf(webhooks.emit({ ...paid(), type }));
      assert.ok(error instanceof WebhookTypeInvalidError, type);
    }
    for (const input of [
      { ...paid(), owner: ' ' },
      { ...paid(), key: '' },
      { ...paid(), data: undefined },
      { ...paid(), data: { n: 1n } },
    ]) {
      assert.equal(
        await testTool.rejectionCodeOf(webhooks.emit(input)),
        'leyyo.webhook.invalid-input',
      );
    }
    setSettings({ maxBodyBytes: 50 });
    const error = await testTool.rejectionOf(webhooks.emit(paid()));
    assert.ok(error instanceof WebhookBodyTooLargeError);
    assert.equal(error.params['limitBytes'], 50);
  });
});

describe('sending', () => {
  test('[webhook-t37] sends a signed POST the receiver verifies, and marks the delivery succeeded', async () => {
    const endpoint = await endpointFor();
    receiver.answer = () => reply(204, {}, 'thanks');
    const { messageId } = await webhooks.emit(paid());
    const round = await webhooks.runDue(at(0));
    assert.deepEqual(round, { succeeded: 1, failed: 0, dead: 0, postponed: 0 });
    const [call] = receiver.calls;
    assert.ok(call !== undefined);
    assert.equal(call.url, 'https://hooks.example.com/org-1?token=abc');
    assert.equal(call.headers['content-type'], 'application/json');
    assert.equal(call.headers['user-agent'], 'leyyo-webhook');
    assert.equal(call.body, (await webhooks.findMessage(messageId))?.body);
    assert.deepEqual(receiver.verify(call, [endpoint.secret]), {
      id: messageId,
      timestampS: Math.floor(T0.getTime() / 1000),
    });
    const [delivery] = (await webhooks.listDeliveries({ messageId })).items;
    assert.equal(delivery?.status, 'succeeded');
    assert.equal(delivery.attempt, 1);
    assert.equal(delivery.lastStatus, 204);
    assert.equal(delivery.doneAt, T0.toISOString());
    const attempts = await webhooks.listAttempts(delivery.id);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0]?.status, 204);
    assert.equal(attempts[0].responseHead, 'thanks');
    assert.equal((await webhooks.runDue(at(1000))).succeeded, 0);
  });

  test('[webhook-t38] a failure waits by the schedule, keeps the webhook-id, and dies after the last try', async () => {
    await endpointFor();
    setSettings({ schedule: [1000, 5000], pauseAfter: 10 });
    const dead: WebhookDeliveryEvent[] = [];
    webhooks.hook({ deliveryDead: (e) => void dead.push(e) });
    receiver.answer = () => reply(500);
    const { messageId } = await webhooks.emit(paid());
    assert.equal((await webhooks.runDue(at(0))).failed, 1);
    let [delivery] = (await webhooks.listDeliveries({ messageId })).items;
    assert.equal(delivery?.status, 'failed');
    assert.equal(delivery.nextAt, iso(1000));
    assert.equal(delivery.lastStatus, 500);
    assert.equal((await webhooks.runDue(at(999))).failed, 0);
    assert.equal((await webhooks.runDue(at(1000))).failed, 1);
    [delivery] = (await webhooks.listDeliveries({ messageId })).items;
    assert.equal(delivery?.nextAt, iso(6000));
    assert.equal((await webhooks.runDue(at(6000))).dead, 1);
    [delivery] = (await webhooks.listDeliveries({ messageId })).items;
    assert.equal(delivery?.status, 'dead');
    assert.equal(delivery.attempt, 3);
    assert.equal(delivery.nextAt, undefined);
    assert.equal(receiver.calls.length, 3);
    assert.ok(receiver.calls.every((c) => c.headers['webhook-id'] === messageId));
    await testTool.settle();
    assert.equal(dead.length, 1);
    assert.equal(dead[0]?.lastStatus, 500);
    assert.equal(dead[0].attempt, 3);
  });

  test('[webhook-t39] Retry-After of a 429 or 503 sets the wait, at most twice the schedule', async () => {
    await endpointFor();
    setSettings({ schedule: [10_000, 10_000] });
    receiver.answer = () => reply(429, { 'retry-after': '5' });
    const { messageId } = await webhooks.emit(paid());
    await webhooks.runDue(at(0));
    assert.equal((await webhooks.listDeliveries({ messageId })).items[0]?.nextAt, iso(5000));
    receiver.answer = () =>
      reply(503, { 'retry-after': new Date(T0.getTime() + 600_000).toUTCString() });
    await webhooks.runDue(at(5000));
    assert.equal((await webhooks.listDeliveries({ messageId })).items[0]?.nextAt, iso(25_000));
  });

  test('[webhook-t109] a Retry-After date is a time of its own, never before the round', async () => {
    await endpointFor();
    setSettings({ schedule: [60_000, 60_000] });
    const { messageId } = await webhooks.emit(paid());
    receiver.answer = () => reply(503, { 'retry-after': at(110_000).toUTCString() });
    await webhooks.runDue(at(100_000));
    assert.equal((await webhooks.listDeliveries({ messageId })).items[0]?.nextAt, iso(110_000));
    receiver.answer = () => reply(503, { 'retry-after': at(0).toUTCString() });
    await webhooks.runDue(at(110_000));
    assert.equal((await webhooks.listDeliveries({ messageId })).items[0]?.nextAt, iso(110_000));
  });

  test('[webhook-t110] after a try of a round disables an endpoint, its next deliveries of the round die untried', async () => {
    const endpoint = await endpointFor();
    setSettings({ concurrency: 1 });
    receiver.answer = () => reply(410);
    await webhooks.emit(paid(1));
    await webhooks.emit(paid(2));
    assert.deepEqual(await webhooks.runDue(at(0)), {
      succeeded: 0,
      failed: 0,
      dead: 2,
      postponed: 0,
    });
    assert.equal(receiver.calls.length, 1);
    assert.equal((await webhookEndpoints.find(endpoint.id))?.disabledReason, 'gone');
  });

  test('[webhook-t40] a receiver that cannot be reached is a failed try with the error', async () => {
    await endpointFor();
    receiver.answer = () => {
      throw new HttpClientNetworkError({ method: 'POST', url: 'https://hooks.example.com' });
    };
    const { messageId } = await webhooks.emit(paid());
    assert.equal((await webhooks.runDue(at(0))).failed, 1);
    const [delivery] = (await webhooks.listDeliveries({ messageId })).items;
    assert.equal(delivery?.lastError, 'HttpClientNetworkError');
    assert.equal(delivery.lastStatus, undefined);
    const [attempt] = await webhooks.listAttempts(delivery.id);
    assert.equal(attempt?.error, 'HttpClientNetworkError');
    assert.equal(attempt.responseHead, undefined);
  });

  test('[webhook-t41] 410 Gone kills the delivery and disables the endpoint at once', async () => {
    const endpoint = await endpointFor();
    const disabled: WebhookEndpointEvent[] = [];
    webhooks.hook({ endpointDisabled: (e) => void disabled.push(e) });
    receiver.answer = () => reply(410);
    await webhooks.emit(paid());
    assert.equal((await webhooks.runDue(at(0))).dead, 1);
    const found = await webhookEndpoints.find(endpoint.id);
    assert.equal(found?.status, 'disabled');
    assert.equal(found.disabledReason, 'gone');
    await testTool.settle();
    assert.equal(disabled[0]?.reason, 'gone');
    assert.equal((await webhooks.emit(paid(2))).deliveries, 0);
  });

  test('[webhook-t42] an endpoint is paused after dead deliveries in a row, keeps its deliveries waiting, and resumes on its own', async () => {
    const endpoint = await endpointFor();
    setSettings({ schedule: [], pauseAfter: 2, pauseMs: 60_000 });
    const paused: WebhookEndpointEvent[] = [];
    webhooks.hook({ endpointPaused: (e) => void paused.push(e) });
    receiver.answer = () => reply(500);
    await webhooks.emit(paid(1));
    await webhooks.emit(paid(2));
    assert.equal((await webhooks.runDue(at(0))).dead, 2);
    let found = await webhookEndpoints.find(endpoint.id);
    assert.equal(found?.status, 'paused');
    assert.equal(found.pausedUntil, iso(60_000));
    assert.equal(found.failureStreak, 2);
    await testTool.settle();
    assert.equal(paused.length, 1);
    assert.equal(paused[0]?.pausedUntil, iso(60_000));
    receiver.answer = () => reply(200);
    const { messageId } = await webhooks.emit(paid(3));
    assert.equal((await webhooks.runDue(at(1000))).postponed, 1);
    assert.equal((await webhooks.listDeliveries({ messageId })).items[0]?.nextAt, iso(60_000));
    assert.equal((await webhooks.runDue(at(60_000))).succeeded, 1);
    found = await webhookEndpoints.find(endpoint.id);
    assert.equal(found?.status, 'active');
    assert.equal(found.pausedUntil, undefined);
    assert.equal(found.failureStreak, 0);
    assert.equal(found.failingSince, undefined);
  });

  /** Runs `between` just before the sender writes the first patch with `status`. */
  function beforeWriteOf(status: string, between: () => Promise<unknown>): void {
    const update = store.updateEndpoint.bind(store);
    let isDone = false;
    vi.spyOn(store, 'updateEndpoint').mockImplementation(async (id, patch, only) => {
      if (patch.status === status && !isDone) {
        isDone = true;
        await between();
      }
      return update(id, patch, only);
    });
  }

  test("[webhook-t192] a pause or its end written by the sender never overwrites the owner's disable in between", async () => {
    setSettings({ schedule: [], pauseAfter: 1, pauseMs: 60_000 });
    const events: string[] = [];
    webhooks.hook({ endpointPaused: () => void events.push('paused') });
    const failing = await endpointFor();
    receiver.answer = () => reply(500);
    await webhooks.emit(paid(1));
    beforeWriteOf('paused', () => webhookEndpoints.disable(failing.id));
    assert.equal((await webhooks.runDue(at(0))).dead, 1);
    const found = await webhookEndpoints.find(failing.id);
    assert.equal(found?.status, 'disabled');
    assert.equal(found.disabledReason, 'owner');
    await testTool.settle();
    assert.deepEqual(events, []);

    vi.restoreAllMocks();
    receiver.reset();
    const resting = await endpointFor(['*'], 'org-2');
    await webhookEndpoints.pause(resting.id, { ms: 1000 });
    await webhooks.emit(paid(2, 'org-2'));
    beforeWriteOf('active', () => webhookEndpoints.disable(resting.id));
    const round = await webhooks.runDue(at(2000));
    assert.equal(round.dead, 1);
    assert.equal((await webhookEndpoints.find(resting.id))?.status, 'disabled');
    assert.equal(receiver.calls.length, 0);
  });

  test("[webhook-t193] the end of a pause never overwrites the owner's longer pause in between: the delivery is held", async () => {
    const endpoint = await endpointFor();
    await webhookEndpoints.pause(endpoint.id, { ms: 1000 });
    await webhooks.emit(paid());
    beforeWriteOf('active', () => webhookEndpoints.pause(endpoint.id));
    assert.equal((await webhooks.runDue(at(2000))).postponed, 1);
    assert.equal((await webhookEndpoints.find(endpoint.id))?.status, 'paused');
    assert.equal(receiver.calls.length, 0);
  });

  test('[webhook-t194] a round that meets a store error ends only after its calls, and gives back what it did not start', async () => {
    const endpoint = await endpointFor();
    setSettings({ concurrency: 2, perEndpoint: 4 });
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    receiver.answer = async () => {
      await (receiver.calls.length === 1 ? undefined : gate);
      return reply(200);
    };
    for (const n of [1, 2, 3, 4]) {
      await webhooks.emit(paid(n));
    }
    const broken = new HttpClientNetworkError({ store: 'down' });
    const finish = vi.spyOn(store, 'finishTry').mockRejectedValueOnce(broken);
    let isOver = false;
    const round = testTool.rejectionOf(webhooks.runDue(at(0))).finally(() => {
      isOver = true;
    });
    await testTool.settle(10);
    assert.equal(finish.mock.calls.length, 1);
    assert.equal(isOver, false);
    release();
    assert.equal(await round, broken);
    assert.equal(finish.mock.calls.length, 2);
    assert.equal(receiver.calls.length, 2);
    // Only the one whose write failed waits for the end of its claim.
    assert.equal((await webhooks.runDue(at(0))).succeeded, 2);
    const { items } = await webhooks.listDeliveries({ endpointId: endpoint.id, status: 'pending' });
    assert.equal(items.length, 1);
  });

  test('[webhook-t43] an endpoint failing for disableAfterMs without a success is disabled; its waiting deliveries die', async () => {
    const endpoint = await endpointFor();
    setSettings({ schedule: [10_000, 10_000, 10_000], disableAfterMs: 15_000 });
    receiver.answer = () => reply(500);
    const first = await webhooks.emit(paid(1));
    await webhooks.runDue(at(0));
    assert.equal((await webhookEndpoints.find(endpoint.id))?.failingSince, T0.toISOString());
    await webhooks.emit(paid(2));
    vi.setSystemTime(at(20_000));
    await webhooks.runDue(at(20_000));
    const found = await webhookEndpoints.find(endpoint.id);
    assert.equal(found?.status, 'disabled');
    assert.equal(found.disabledReason, 'failing');
    assert.equal((await webhooks.runDue(at(40_000))).dead, 2);
    const [delivery] = (await webhooks.listDeliveries({ messageId: first.messageId })).items;
    assert.equal(delivery?.status, 'dead');
    assert.equal(delivery.lastError, 'endpoint-disabled');
  });

  test('[webhook-t44] a delivery of a removed endpoint or message, or of a refused address, dies at once', async () => {
    const removed = await endpointFor();
    await webhooks.emit(paid(1));
    assert.equal(await webhookEndpoints.remove(removed.id), true);
    assert.equal(await webhookEndpoints.remove(removed.id), false);
    assert.equal((await webhooks.runDue(at(0))).dead, 1);
    const kept = await endpointFor();
    // Its message is gone for longer than an emit may take to write it.
    await store.addDelivery({
      id: 'dlv_orphan',
      messageId: 'msg_gone',
      endpointId: kept.id,
      owner: 'org-1',
      status: 'pending',
      attempt: 0,
      nextAt: T0.toISOString(),
      createdAt: iso(-300_000),
    });
    receiver.answer = () => {
      throw new HttpClientAddressRefusedError({ host: 'hooks.example.com', address: '10.0.0.1' });
    };
    const { messageId } = await webhooks.emit(paid(2));
    assert.equal((await webhooks.runDue(at(0))).dead, 2);
    assert.equal((await webhooks.findDelivery('dlv_orphan'))?.lastError, 'message-removed');
    const [refused] = (await webhooks.listDeliveries({ messageId })).items;
    assert.equal(refused?.lastError, 'HttpClientAddressRefusedError');
    assert.equal(refused.attempt, 1);
    const errors = (await webhooks.listDeliveries({ status: 'dead' })).items.map(
      (d) => d.lastError,
    );
    assert.ok(errors.includes('endpoint-removed'));
  });

  test('[webhook-t141] a delivery whose message is not written yet is put back while it is young and sent once the message is there', async () => {
    const endpoint = await endpointFor();
    // What a sender sees while a store without transactions is still writing an emit.
    await store.addDelivery({
      id: 'dlv_early',
      messageId: 'msg_early',
      endpointId: endpoint.id,
      owner: 'org-1',
      status: 'pending',
      attempt: 0,
      nextAt: T0.toISOString(),
      createdAt: T0.toISOString(),
    });
    assert.equal((await webhooks.runDue(at(0))).postponed, 1);
    const waiting = await webhooks.findDelivery('dlv_early');
    assert.equal(waiting?.status, 'pending');
    assert.equal(waiting.attempt, 0);
    assert.equal(waiting.nextAt, iso(5_000));
    assert.equal(receiver.calls.length, 0);
    await store.addMessage(
      {
        id: 'msg_early',
        owner: 'org-1',
        type: 'invoices.invoice-paid',
        body: '{"type":"invoices.invoice-paid","timestamp":"2026-11-26T09:00:00.000Z","data":{}}',
        createdAt: T0.toISOString(),
      },
      [],
    );
    vi.setSystemTime(at(5_000));
    assert.equal((await webhooks.runDue(at(5_000))).succeeded, 1);
    assert.equal(receiver.calls.length, 1);
    assert.equal((await webhooks.findDelivery('dlv_early'))?.status, 'succeeded');
  });

  test('[webhook-t142] a keyed emit run twice at the same time delivers once to each endpoint', async () => {
    await endpointFor();
    await endpointFor(['*']);
    const [first, second] = await Promise.all([
      webhooks.emit({ ...paid(), key: 'invoice-paid:1' }),
      webhooks.emit({ ...paid(), key: 'invoice-paid:1' }),
    ]);
    assert.equal(first.messageId, second.messageId);
    assert.deepEqual([first.outcome, second.outcome].sort(), ['added', 'kept']);
    assert.equal((await webhooks.runDue(at(0))).succeeded, 2);
    assert.equal(receiver.calls.length, 2);
    assert.equal((await webhooks.runDue(at(60_000))).succeeded, 0);
  });

  test('[webhook-t45] a success sets the failures of an endpoint back', async () => {
    const endpoint = await endpointFor();
    setSettings({ schedule: [], pauseAfter: 5 });
    receiver.answer = () => reply(500);
    await webhooks.emit(paid(1));
    await webhooks.runDue(at(0));
    assert.equal((await webhookEndpoints.find(endpoint.id))?.failureStreak, 1);
    receiver.answer = () => reply(200);
    await webhooks.emit(paid(2));
    await webhooks.runDue(at(1000));
    const found = await webhookEndpoints.find(endpoint.id);
    assert.equal(found?.failureStreak, 0);
    assert.equal(found.failingSince, undefined);
  });

  test('[webhook-t46] one endpoint gets at most perEndpoint calls at a time; the rest are put back', async () => {
    await endpointFor();
    setSettings({ perEndpoint: 1, concurrency: 4 });
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    receiver.answer = async () => {
      await gate;
      return reply(200);
    };
    await webhooks.emit(paid(1));
    await webhooks.emit(paid(2));
    const running = webhooks.runDue(at(0));
    await testTool.settle(5);
    release();
    assert.deepEqual(await running, { succeeded: 1, failed: 0, dead: 0, postponed: 1 });
    assert.equal((await webhooks.runDue(at(0))).succeeded, 1);
  });

  test('[webhook-t47] replay sends a message again with its webhook-id, to all endpoints or one', async () => {
    const a = await endpointFor();
    const b = await endpointFor(['*']);
    const { messageId } = await webhooks.emit(paid());
    await webhooks.runDue(at(0));
    receiver.reset();
    const all = await webhooks.replay(messageId);
    assert.equal(all.length, 2);
    const one = await webhooks.replay(messageId, { endpointId: b.id });
    assert.equal(one.length, 1);
    assert.equal((await webhooks.runDue(at(0))).succeeded, 3);
    assert.ok(receiver.calls.every((c) => c.headers['webhook-id'] === messageId));
    assert.equal((await webhooks.listDeliveries({ endpointId: a.id })).pagination.total, 2);
    const missing = await testTool.rejectionOf(webhooks.replay('msg_missing'));
    assert.ok(missing instanceof WebhookRecordNotFoundError);
    assert.equal(missing.params['entity'], 'message');
    const foreign = await endpointFor(['*'], 'org-2');
    const error = await testTool.rejectionOf(
      webhooks.replay(messageId, { endpointId: foreign.id }),
    );
    assert.ok(error instanceof WebhookRecordNotFoundError);
    assert.equal(error.params['entity'], 'endpoint');
  });

  test('[webhook-t48] after a rotation both secrets sign until rotationMs, then only the new one', async () => {
    const endpoint = await endpointFor();
    setSettings({ rotationMs: 60_000 });
    const { secret } = await webhookEndpoints.rotateSecret(endpoint.id);
    assert.notEqual(secret, endpoint.secret);
    await webhooks.emit(paid(1));
    await webhooks.runDue(at(0));
    const [first] = receiver.calls;
    assert.ok(first !== undefined);
    assert.equal(first.headers['webhook-signature']?.split(' ').length, 2);
    receiver.verify(first, [endpoint.secret]);
    receiver.verify(first, [secret]);
    vi.setSystemTime(at(60_001));
    await webhooks.emit(paid(2));
    await webhooks.runDue(at(60_001));
    const second = receiver.calls[1];
    assert.ok(second !== undefined);
    assert.equal(second.headers['webhook-signature']?.split(' ').length, 1);
    receiver.verify(second, [secret]);
    assert.notEqual(
      testTool.errorOf(() => receiver.verify(second, [endpoint.secret])),
      undefined,
    );
  });

  test('[webhook-t195] of two rotations at once each secret that was given out signs', async () => {
    const endpoint = await endpointFor();
    const [a, b] = await Promise.all([
      webhookEndpoints.rotateSecret(endpoint.id),
      webhookEndpoints.rotateSecret(endpoint.id),
    ]);
    await webhooks.emit(paid());
    await webhooks.runDue(at(0));
    const [call] = receiver.calls;
    assert.ok(call !== undefined);
    receiver.verify(call, [a.secret]);
    receiver.verify(call, [b.secret]);
  });

  test('[webhook-t106] with WEBHOOK_SIGNING_KEYS every call carries a v2a signature too, checked with the endpoint id', async () => {
    const pair = webhookSignature.createKeyPair();
    config.$testReset();
    config.load({
      sources: [
        testTool.source({ PROTECT_MASTER_KEYS: masterKey, WEBHOOK_SIGNING_KEYS: pair.secretKey }),
      ],
    });
    assert.deepEqual(webhooks.publicKeys(), [pair.publicKey]);
    const endpoint = await endpointFor();
    await webhooks.emit(paid());
    await webhooks.runDue(at(0));
    const [call] = receiver.calls;
    assert.ok(call !== undefined);
    const parts = call.headers['webhook-signature']?.split(' ') ?? [];
    assert.deepEqual(
      parts.map((p) => p.slice(0, p.indexOf(','))),
      ['v1', 'v2a'],
    );
    assert.equal(
      receiver.verify(call, [pair.publicKey], endpoint.id).id,
      call.headers['webhook-id'],
    );
    assert.ok(
      testTool.errorOf(() => receiver.verify(call, [pair.publicKey], 'ep_other')) instanceof
        WebhookSignatureInvalidError,
    );
    config.$testReset();
    config.load({
      sources: [
        testTool.source({ PROTECT_MASTER_KEYS: masterKey, WEBHOOK_SIGNING_KEYS: 'whsk_AAAA' }),
      ],
    });
    setSettings({ isTimed: false });
    assert.equal(await testTool.rejectionCodeOf(webhooks.start()), 'leyyo.webhook.invalid-secret');
  });

  test('[webhook-t49] a secret that cannot be read (its key revoked) kills the delivery with the error', async () => {
    await endpointFor();
    await keyRing.revoke(keyRing.defaultKey?.id ?? 1, 'leaked in a log');
    const { messageId } = await webhooks.emit(paid());
    assert.equal((await webhooks.runDue(at(0))).dead, 1);
    const [delivery] = (await webhooks.listDeliveries({ messageId })).items;
    assert.equal(delivery?.lastError, 'ProtectionKeyRevokedError');
    assert.equal(receiver.calls.length, 0);
  });

  test('[webhook-t50] tick runs rounds until one finds less than a batch; old attempts are pruned', async () => {
    await endpointFor();
    setSettings({ batchSize: 2, attemptTtlMs: 1000 });
    for (let n = 0; n < 5; n++) {
      await webhooks.emit(paid(n));
    }
    assert.deepEqual(await webhooks.tick({ at: at(0) }), {
      succeeded: 5,
      failed: 0,
      dead: 0,
      postponed: 0,
    });
    const [delivery] = (await webhooks.listDeliveries({ status: 'succeeded' })).items;
    assert.equal((await webhooks.listAttempts(delivery?.id ?? '')).length, 1);
    await webhooks.runDue(at(700_000));
    assert.equal((await webhooks.listAttempts(delivery?.id ?? '')).length, 0);
  });

  test('[webhook-t198] a message goes with its deliveries `messageTtlMs` after they are done; a key it had sends again', async () => {
    await endpointFor();
    assert.equal(new WebhookSettings().messageTtlMs, 30 * 86_400_000);
    setSettings({ messageTtlMs: 1000 });
    const { messageId } = await webhooks.emit({ ...paid(), key: 'invoice-1' });
    assert.equal((await webhooks.runDue(at(0))).succeeded, 1);
    await webhooks.runDue(at(700_000));
    assert.equal(await webhooks.findMessage(messageId), undefined);
    assert.equal((await webhooks.listDeliveries({ messageId })).items.length, 0);
    await webhooks.emit({ ...paid(), key: 'invoice-1' });
    assert.equal((await webhooks.runDue(at(700_001))).succeeded, 1);
  });
});

describe('endpoints', () => {
  test('[webhook-t51] create shows the secret once; reads and lists never show a secret', async () => {
    const created = await webhookEndpoints.create({
      owner: 'org-1',
      url: 'https://hooks.example.com/a',
      types: ['invoices.*', 'invoices.*', 'orders.order-created'],
      description: 'billing',
    });
    assert.match(created.secret, /^whsec_/);
    assert.match(created.endpoint.id, /^ep_/);
    assert.deepEqual(created.endpoint.types, ['invoices.*', 'orders.order-created']);
    const found = await webhookEndpoints.find(created.endpoint.id);
    assert.deepEqual(found, created.endpoint);
    assert.ok(!JSON.stringify(found).includes('secret'));
    const stored = await store.findEndpoint(created.endpoint.id);
    assert.ok(stored !== undefined && !stored.secret.includes(created.secret.slice(6)));
    for (let n = 0; n < 3; n++) {
      await endpointFor();
    }
    const list = await webhookEndpoints.list('org-1', { limit: 500, offset: -3 });
    assert.deepEqual(list.pagination, { limit: 100, offset: 0, total: 4 });
    assert.ok(!JSON.stringify(list).includes('secret'));
    assert.equal((await webhookEndpoints.list('org-1', { limit: 1, offset: 1 })).items.length, 1);
    assert.equal(await webhookEndpoints.find('ep_missing'), undefined);
  });

  test('[webhook-t52] update, pause, resume and disable change an endpoint; a missing one is not found', async () => {
    const { id } = await endpointFor();
    const updated = await webhookEndpoints.update(id, {
      url: 'https://other.example.com/hook',
      types: ['*'],
      description: 'all',
    });
    assert.equal(updated.url, 'https://other.example.com/hook');
    assert.deepEqual(updated.types, ['*']);
    assert.equal((await webhookEndpoints.update(id, { description: null })).description, undefined);
    const paused = await webhookEndpoints.pause(id, { ms: 5000 });
    assert.equal(paused.status, 'paused');
    assert.equal(paused.pausedUntil, iso(5000));
    assert.equal((await webhookEndpoints.pause(id)).pausedUntil, undefined);
    const disabled = await webhookEndpoints.disable(id);
    assert.equal(disabled.status, 'disabled');
    assert.equal(disabled.disabledReason, 'owner');
    const resumed = await webhookEndpoints.resume(id);
    assert.equal(resumed.status, 'active');
    assert.equal(resumed.disabledReason, undefined);
    for (const work of [
      () => webhookEndpoints.update('ep_missing', { types: ['*'] }),
      () => webhookEndpoints.pause('ep_missing'),
      () => webhookEndpoints.rotateSecret('ep_missing'),
    ]) {
      const error = await testTool.rejectionOf(work);
      assert.ok(error instanceof WebhookRecordNotFoundError);
      assert.equal(error.params['entity'], 'endpoint');
    }
  });

  test('[webhook-t53] a manual pause without an end keeps the deliveries waiting until resume', async () => {
    const { id } = await endpointFor();
    setSettings({ pauseMs: 30_000 });
    await webhookEndpoints.pause(id);
    const { messageId } = await webhooks.emit(paid());
    assert.equal((await webhooks.runDue(at(0))).postponed, 1);
    assert.equal((await webhooks.listDeliveries({ messageId })).items[0]?.nextAt, iso(30_000));
    await webhookEndpoints.resume(id);
    assert.equal((await webhooks.runDue(at(1))).succeeded, 1);
  });

  test('[webhook-t184] resume sends what a long pause held before what is emitted after it', async () => {
    const { id } = await endpointFor();
    await webhookEndpoints.pause(id, { ms: 86_400_000 });
    const first = await webhooks.emit(paid(1));
    await webhooks.runDue(at(0));
    // Looked at again after `pauseMs`, not only at the end of the pause.
    assert.equal(
      (await webhooks.listDeliveries({ messageId: first.messageId })).items[0]?.nextAt,
      iso(1_800_000),
    );
    vi.setSystemTime(at(600_000));
    await webhookEndpoints.resume(id);
    vi.setSystemTime(at(601_000));
    const second = await webhooks.emit(paid(2));
    assert.equal((await webhooks.runDue(at(601_000))).succeeded, 2);
    assert.deepEqual(
      receiver.calls.map((c) => c.headers['webhook-id']),
      [first.messageId, second.messageId],
    );
  });

  test('[webhook-t186] an endpoint of a store without releaseHeld resumes too', async () => {
    const { id } = await endpointFor();
    await webhookEndpoints.pause(id);
    Object.defineProperty(store, 'releaseHeld', { value: undefined });
    assert.equal((await webhookEndpoints.resume(id)).status, 'active');
  });

  test('[webhook-t185] a round whose claims run out gives the rest back instead of sending it twice', async () => {
    setSettings({ leaseMs: 300, timeoutMs: 200, concurrency: 1, perEndpoint: 10 });
    await endpointFor();
    for (const n of [1, 2, 3, 4]) {
      await webhooks.emit(paid(n));
    }
    receiver.answer = async () => {
      await new Promise((resolve) => setTimeout(resolve, 70));
      return reply(200);
    };
    const round = await webhooks.runDue(at(1000));
    assert.ok(round.succeeded >= 1 && round.succeeded < 4, String(round.succeeded));
    assert.equal(round.succeeded + round.postponed, 4);
    assert.equal(receiver.calls.length, round.succeeded);
    // The claims are free again: the next round needs no lease to run out.
    const next = await webhooks.runDue(at(1001));
    assert.equal(next.succeeded + next.postponed, 4 - round.succeeded);
    assert.ok(next.succeeded >= 1);
  });

  test('[webhook-t54] the URL rules refuse what is not a public https URL, with only the origin in the error', async () => {
    const cases: [string, string][] = [
      ['not a url', 'not-a-url'],
      ['http://hooks.example.com/a', 'not-https'],
      ['ftp://hooks.example.com/a', 'not-https'],
      ['https://user:pass@hooks.example.com/a', 'credentials'],
      ['https://hooks.example.com:22/a', 'port'],
      ['https://localhost/a', 'host'],
      ['https://api.localhost/a', 'host'],
      ['https://printer.local/a', 'host'],
      ['https://metadata.google.internal/a', 'host'],
      ['https://intranet/a', 'host'],
      ['https://10.0.0.1/a', 'host'],
      ['https://169.254.169.254/latest', 'host'],
      ['https://[::1]/a', 'host'],
      [`https://hooks.example.com/${'a'.repeat(2100)}`, 'too-long'],
    ];
    for (const [url, reason] of cases) {
      const error = await testTool.rejectionOf(
        webhookEndpoints.create({ owner: 'org-1', url: `${url}?token=secret`, types: ['*'] }),
      );
      assert.ok(error instanceof WebhookUrlInvalidError, url);
      assert.equal(error.params['reason'], reason, url);
      assert.ok(!String(error.params['origin']).includes('token'), url);
    }
    for (const url of ['https://93.184.215.14/a', 'https://hooks.example.com:8443/a']) {
      await webhookEndpoints.create({ owner: 'org-1', url, types: ['*'] });
    }
    setSettings({ allowHttp: true, allowHosts: ['Hooks.Internal'] });
    await webhookEndpoints.create({ owner: 'org-1', url: 'http://hooks.internal/a', types: ['*'] });
  });

  test('[webhook-t108] allowHosts names an IPv6 literal with or without its brackets', async () => {
    for (const allowHosts of [['::1'], ['[::1]']]) {
      setSettings({ allowHosts });
      const { endpoint } = await webhookEndpoints.create({
        owner: 'org-1',
        url: 'https://[::1]/a',
        types: ['*'],
      });
      assert.equal(endpoint.url, 'https://[::1]/a');
    }
  });

  test('[webhook-t55] the filters of an endpoint are types, <domain>.* or *, at least one', async () => {
    for (const types of [[], ['Invoices.*'], ['invoices'], ['invoices.**'], ['*.paid']]) {
      const error = await testTool.rejectionOf(
        webhookEndpoints.create({ owner: 'org-1', url: 'https://hooks.example.com', types }),
      );
      assert.ok(error instanceof WebhookTypeInvalidError, JSON.stringify(types));
    }
  });
});

describe('lifecycle', () => {
  test('[webhook-t175] a start that fails its checks never starts the sender: it starts in @OnServe', async () => {
    const start = vi.spyOn(webhooks, 'start');
    onTestFinished(() => {
      start.mockRestore();
    });

    @Injectable()
    class Refused {
      @OnVerify()
      check(): void {
        throw new Error('injected verify failure');
      }
    }

    await assert.rejects(testTool.lifecycle([WebhookHost, Refused]).start());
    assert.equal(start.mock.calls.length, 0);
  });

  test('[webhook-t56] the host starts the timer of the sender and stops it', async () => {
    vi.useRealTimers();
    await endpointFor();
    setSettings({ intervalMs: 5 });
    await webhooks.emit(paid());
    const host = new WebhookHost();
    await host.start();
    await host.start();
    for (let wait = 0; wait < 100 && receiver.calls.length === 0; wait++) {
      await testTool.settle(5);
    }
    await host.stop();
    assert.equal(receiver.calls.length, 1);
  });

  test('[webhook-t133] the round leyyo.webhook of scheduledRounds sends for the untimed sender from the start until the drain', async () => {
    await endpointFor();
    setSettings({ isTimed: false });
    await webhooks.emit(paid(1));
    const host = new WebhookHost();
    host.schedule();
    assert.ok(scheduledRounds.names.includes('leyyo.webhook'));
    await scheduledRounds.run();
    assert.equal(receiver.calls.length, 0);
    await host.start();
    assert.equal((await scheduledRounds.run()).isOk, true);
    assert.equal(receiver.calls.length, 1);
    await webhooks.emit(paid(2));
    await host.stop();
    await scheduledRounds.run();
    assert.equal(receiver.calls.length, 1);
    host.unschedule();
    assert.ok(!scheduledRounds.names.includes('leyyo.webhook'));
  });

  test('[webhook-t134] a round of the timer is pending work of backgroundWork until it ends', async () => {
    vi.useRealTimers();
    await endpointFor();
    setSettings({ intervalMs: 60_000 });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    provider.$testClear('http-client');
    MemoryHttpClientProvider.create()
      .client({ timeoutMs: 1000 })
      .handle(async (call) => {
        await gate;
        return receiver.handle(call);
      })
      .attach();
    await webhooks.emit(paid());
    await webhooks.start();
    await testTool.until(() => backgroundWork.pending === 1);
    release();
    await backgroundWork.settle();
    assert.equal(receiver.calls.length, 1);
    assert.equal(backgroundWork.pending, 0);
  });

  test('[webhook-t57] start refuses no HTTP client, one that cannot guard addresses, and a lease not above the timeout', async () => {
    provider.$testClear('http-client');
    assert.equal(await testTool.rejectionCodeOf(webhooks.start()), 'leyyo.webhook.no-http-client');
    const unguarded = MemoryHttpClientProvider.create()
      .client({ timeoutMs: 1000 })
      .handle(receiver.handle)
      .attach();
    Object.defineProperty(unguarded, 'supportsAddressGuard', { value: false });
    assert.equal(
      await testTool.rejectionCodeOf(webhooks.start()),
      'leyyo.webhook.unguarded-http-client',
    );
    provider.$testClear('http-client');
    MemoryHttpClientProvider.create().client({ timeoutMs: 1000 }).handle(receiver.handle).attach();
    setSettings({ leaseMs: 15_000, timeoutMs: 15_000 });
    assert.equal(
      await testTool.rejectionCodeOf(webhooks.start()),
      'leyyo.webhook.invalid-settings',
    );
    setSettings({ isTimed: false });
    await webhooks.start();
    assert.deepEqual(await webhooks.planSchema(), []);
    await webhooks.applySchema();
  });

  test('[webhook-t58] a taken, an invalid or an unknown store name is a developer error', () => {
    const taken = testTool.errorOf(() => {
      webhooks.attach('main', memoryWebhookStore());
    }) as DeveloperError;
    assert.equal(taken.code, 'leyyo.webhook.name-taken');
    const invalid = testTool.errorOf(() => {
      webhooks.attach('Main', memoryWebhookStore());
    }) as DeveloperError;
    assert.equal(invalid.code, 'leyyo.webhook.invalid-name');
    const unknown = testTool.errorOf(() => webhooks.get('billing')) as DeveloperError;
    assert.equal(unknown.code, 'leyyo.webhook.unknown');
    assert.equal(webhooks.get(), store);
    assert.deepEqual(webhooks.names, ['main']);
  });

  test('[webhook-t166] without an attached store the first call makes a memory main in test, and the started host sends from it', async () => {
    vi.useRealTimers();
    webhooks.$testReset();
    setSettings({ intervalMs: 5 });
    const host = new WebhookHost();
    await host.start();
    assert.equal(webhooks.isConfigured, false);
    await endpointFor();
    assert.equal(webhooks.isConfigured, true);
    assert.equal(webhooks.get().name, 'memory');
    await webhooks.emit(paid());
    for (let wait = 0; wait < 100 && receiver.calls.length === 0; wait++) {
      await testTool.settle(5);
    }
    await host.stop();
    assert.equal(receiver.calls.length, 1);
  });

  test('[webhook-t167] a memory store outside development and test needs a reason: refused at the start, and a memory main made by a call after the start fails that call', async () => {
    vi.stubEnv('DEPLOY_ENV', 'production');
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    webhooks.$testReset();
    webhooks.attachMemory();
    assert.equal(await testTool.rejectionCodeOf(webhooks.start()), 'leyyo.webhook.memory-refused');
    await webhooks.stop();
    webhooks.$testReset();
    webhooks.attachMemory('main', { memory: { reason: 'a demo deploy' } });
    await webhooks.start();
    await webhooks.stop();
    webhooks.$testReset();
    await webhooks.start();
    assert.equal(
      await testTool.rejectionCodeOf(webhooks.emit(paid())),
      'leyyo.webhook.memory-refused',
    );
    assert.equal(webhooks.find(), undefined, 'a refused main is not kept');
  });

  test('[webhook-t178] in a process that never starts its webhooks the first call checks the memory main: refused without a reason and nothing kept, logged once with one', async () => {
    vi.stubEnv('DEPLOY_ENV', 'production');
    const warned = vi.spyOn(developerWarnings, 'warn');
    onTestFinished(() => {
      warned.mockRestore();
      vi.unstubAllEnvs();
    });
    const logged = (): (Record<string, unknown> | undefined)[] =>
      warned.mock.calls.filter((c) => c[0] === 'leyyo.webhook.memory.exception').map((c) => c[2]);
    // An attached memory main, with the config loaded and no reason.
    webhooks.$testReset();
    const bare = webhooks.attachMemory();
    for (const use of [() => endpointFor(), () => webhooks.emit(paid())]) {
      assert.equal(await testTool.rejectionCodeOf(use()), 'leyyo.webhook.memory-refused');
    }
    assert.deepEqual(await bare.endpointsOf('org-1'), [], 'nothing is kept');
    // The main a call would make.
    webhooks.$testReset();
    assert.equal(await testTool.rejectionCodeOf(endpointFor()), 'leyyo.webhook.memory-refused');
    assert.equal(webhooks.find(), undefined, 'a refused main is not kept');
    // Before the config stage the variable cannot be read: nothing is decided yet.
    config.$testReset();
    webhooks.attachMemory();
    assert.equal(await webhooks.findMessage('none'), undefined);
    assert.deepEqual(logged(), []);

    config.load({ sources: [testTool.source({ PROTECT_MASTER_KEYS: masterKey })] });
    webhooks.$testReset();
    const stated = webhooks.attachMemory('main', { memory: { reason: 'one pod' } });
    await endpointFor();
    await webhooks.emit(paid());
    await webhooks.emit(paid(2));
    assert.equal((await stated.endpointsOf('org-1')).length, 1);
    assert.deepEqual(
      logged().map((i) => i?.['reason']),
      ['one pod'],
    );
    assert.match(String(logged()[0]?.['hint']), /taken as given and cannot be checked/);
  });

  test('[webhook-t176] an empty reason of the option never hides the variable: the memory store runs and is logged once with the reason of the variable', async () => {
    vi.stubEnv('DEPLOY_ENV', 'production');
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    config.$testReset();
    config.load({
      sources: [
        testTool.source({
          PROTECT_MASTER_KEYS: masterKey,
          WEBHOOK_MEMORY_REASON: 'a preview deploy',
        }),
      ],
    });
    const warned = vi.spyOn(developerWarnings, 'warn');
    onTestFinished(() => {
      warned.mockRestore();
    });
    webhooks.$testReset();
    webhooks.attachMemory('main', { memory: { reason: ' ' } });
    await webhooks.start();
    await webhooks.stop();
    assert.deepEqual(
      warned.mock.calls
        .filter((c) => c[0] === 'leyyo.webhook.memory.exception')
        .map((c) => c[2]?.['reason']),
      ['a preview deploy'],
    );
  });

  test('[webhook-t59] a store that fails to open is opened again by the next call', async () => {
    webhooks.$testReset();
    let fails = 1;
    const flaky = memoryWebhookStore();
    const open = flaky.open.bind(flaky);
    Object.assign(flaky, {
      open: () => (fails-- > 0 ? Promise.reject(new Error('down')) : open()),
    });
    webhooks.attach('main', flaky);
    assert.notEqual(await testTool.rejectionOf(webhooks.findMessage('msg_1')), undefined);
    assert.equal(await webhooks.findMessage('msg_1'), undefined);
    assert.equal(await webhooks.findDelivery('dlv_1'), undefined);
  });
});

describe('metrics', () => {
  test('[webhook-t159] the metrics never carry the URL or the owner as a label', async () => {
    metricFactory.$testReset();
    webhookMetrics.$testReset();
    const specs: MetricSpec[] = [];
    const labels: MetricLabels[] = [];
    const metric = {
      inc: (l: MetricLabels) => {
        labels.push(l);
      },
      dec: (l: MetricLabels) => {
        labels.push(l);
      },
      observe: (l: MetricLabels) => {
        labels.push(l);
      },
    };
    const backend: MetricBackend = {
      createCounter: (spec) => (specs.push(spec), metric),
      createHistogram: (spec) => (specs.push(spec), metric),
      createGauge: (spec) => (specs.push(spec), metric),
    };
    metricFactory.use(backend);
    try {
      await endpointFor();
      await endpointFor(['*'], 'org-2');
      receiver.answer = (call) => (call.url.includes('org-1') ? reply(204) : reply(500));
      await webhooks.emit(paid());
      await webhooks.emit(paid(2, 'org-2'));
      assert.equal((await webhooks.runDue(at(0))).succeeded, 1);
      assert.deepEqual(specs.map((s) => [s.name, s.labelNames]).sort(), [
        ['webhook_deliveries_total', ['result']],
        ['webhook_delivery_duration_seconds', []],
      ]);
      assert.ok(labels.length >= 4, JSON.stringify(labels));
      for (const l of labels) {
        assert.ok(
          Object.keys(l).every((k) => k === 'result'),
          JSON.stringify(l),
        );
      }
      const text = JSON.stringify(labels);
      assert.ok(!text.includes('hooks.example.com') && !text.includes('org-'), text);
    } finally {
      metricFactory.$testReset();
      webhookMetrics.$testReset();
    }
  });
});
