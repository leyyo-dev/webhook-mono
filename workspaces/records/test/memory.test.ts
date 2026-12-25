import { afterEach, beforeAll, beforeEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  backgroundWork,
  config,
  provider,
  SchemaConfig,
  ServiceUnavailableError,
  scheduledRounds,
  settings,
  testResets,
} from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { recordStores, type RecordStore } from '@leyyo/record';
import { MemoryRecordStore } from '@leyyo/record/testing';
import { MemoryHttpClientProvider } from '@leyyo/http/testing';
import { dataProtection, keyRing } from '@leyyo/protect';
import {
  WebhookSchemaConfig,
  WebhookSettings,
  webhookEndpoints,
  webhooks,
  type EmittedMessage,
  type SendRound,
} from '@leyyo/webhook';
import { memoryWebhookReceiver, type MemoryWebhookReceiver } from '@leyyo/webhook/testing';
import { webhookStoreSuite } from '@leyyo/webhook-testing';
import { WebhookRecords, type RecordsWebhookStore } from '@leyyo/webhook-records';
import {
  recordsWebhookStore,
  type RecordsWebhookStoreOptions,
} from '../src/records-webhook-store.ts';

let count = 0;

const T = '2026-11-26T09:00:00.000Z';

/** A connected memory record store of its own, on `clock` when given. */
async function memoryRecordStore(clock?: () => number): Promise<RecordStore> {
  count++;
  const setup = MemoryRecordStore.create(`webhook-${String(count)}`);
  const entity = (clock === undefined ? setup : setup.clock(clock)).attach();
  await entity.connect();
  return entity;
}

/** A records store, its schema made and opened, on a new memory record store. */
async function memoryStore(
  options: RecordsWebhookStoreOptions = {},
  clock?: () => number,
): Promise<{ readonly store: RecordsWebhookStore; readonly entity: RecordStore }> {
  const entity = await memoryRecordStore(clock);
  const store = recordsWebhookStore({ store: entity.name, ...options });
  await store.applySchema();
  await store.open();
  return { store, entity };
}

const messageRecord = (body = '{}') => ({
  id: 'msg-1',
  owner: 'org-1',
  type: 'invoices.invoice-paid',
  body,
  createdAt: T,
});

const deliveryRecord = (id: string, endpointId = 'ep-1') => ({
  id,
  messageId: 'msg-1',
  endpointId,
  owner: 'org-1',
  status: 'pending' as const,
  attempt: 0,
  nextAt: T,
  createdAt: T,
});

/** The prototype of the memory store's collections, to put a step between two writes. */
const collectionProto = (entity: RecordStore) =>
  Object.getPrototypeOf(entity.collection('leyyo_webhook_messages')) as {
    insert: (this: { readonly name: string }, key: string, value: unknown) => Promise<unknown>;
  };

beforeAll(() => {
  // The table prefix is read from the config; outside a lifecycle the tests load it.
  if (!config.isLoaded) {
    config.load({ sources: [testTool.source({})] });
  }
});

describe('on the memory record store', () => {
  beforeEach(() => {
    recordStores.$testReset();
  });

  webhookStoreSuite('records on memory', async () => (await memoryStore()).store);
});

describe('the records webhook store', () => {
  beforeEach(() => {
    recordStores.$testReset();
  });

  test('[webhook-t153] keeps four collections in the namespace webhook and plans them with their indexes', async () => {
    const { store, entity } = await memoryStore();
    assert.equal(store.name, `records:${entity.name}`);
    assert.equal(recordsWebhookStore().name, 'records:main');
    assert.deepEqual(
      [store.endpoints, store.messages, store.deliveries, store.attempts].map((r) => r.table),
      [
        'leyyo_webhook_endpoints',
        'leyyo_webhook_messages',
        'leyyo_webhook_deliveries',
        'leyyo_webhook_attempts',
      ],
    );
    const plan = await store.planSchema();
    assert.equal(plan.length, 4);
    assert.equal(
      plan[0],
      'collection leyyo_webhook_endpoints, index ix_leyyo_webhook_endpoints_owner (owner, createdAt, id)',
    );
    assert.ok(plan[2]?.includes('index ix_leyyo_webhook_deliveries_due (dueAt)'));
    assert.ok(plan[3]?.includes('index ix_leyyo_webhook_attempts_at (atMs)'));
    // The schema step may run again.
    await store.applySchema();
  });

  test('[webhook-t154] opening it without the record store, or on a store without claims, a clock or expiry, is a developer error', async () => {
    assert.equal(
      await testTool.rejectionCodeOf(recordsWebhookStore({ store: 'missing' }).open()),
      'leyyo.record.store.not-found',
    );
    for (const capabilities of [
      { claimDue: 'none', expire: 'fallback', clock: 'native' },
      { claimDue: 'fallback', expire: 'fallback', clock: 'none' },
      { claimDue: 'fallback', expire: 'none', clock: 'native' },
    ]) {
      const entity = await memoryRecordStore();
      // A store that lacks one, as ClickHouse lacks all three.
      Object.defineProperty(entity, 'recordCapabilities', { get: () => capabilities });
      assert.equal(
        await testTool.rejectionCodeOf(recordsWebhookStore({ store: entity.name }).open()),
        'leyyo.record.store.no-capability',
      );
    }
  });

  test('[webhook-t155] a delivery carries its due time and claim in milliseconds while it may be claimed, and none once done', async () => {
    const { store } = await memoryStore();
    await store.addMessage(messageRecord(), [deliveryRecord('d-1')]);
    const stored = async () => (await store.deliveries.collection.get('d-1'))?.value;
    assert.equal((await stored())?.['dueAt'], Date.parse(T));
    const until = new Date(Date.parse(T) + 60_000);
    const [claimed] = await store.claimDue({ now: new Date(T), limit: 1, owner: 'p1', until });
    assert.equal(claimed?.claimedBy, 'p1');
    assert.equal(claimed.claimedUntil, until.toISOString());
    assert.equal((await stored())?.['claimUntil'], until.getTime());
    assert.equal(
      await store.finishTry(
        'd-1',
        'p1',
        { status: 'succeeded', attempt: 1, lastStatus: 200, doneAt: T },
        { deliveryId: 'd-1', endpointId: 'ep-1', attempt: 1, at: T, durationMs: 3, status: 200 },
      ),
      true,
    );
    const done = await stored();
    assert.equal(done?.['dueAt'], undefined);
    assert.equal(done?.['claimUntil'], undefined);
    assert.equal(done?.['claimedBy'], undefined);
    assert.deepEqual(
      (await store.attempts.collection.find({ isConsistent: true })).map((r) => r.value['atMs']),
      [Date.parse(T)],
    );
  });

  test('[webhook-t156] two pods claiming at the same time never get the same delivery', async () => {
    const { store } = await memoryStore();
    await store.addMessage(
      messageRecord(),
      Array.from({ length: 20 }, (_, i) => deliveryRecord(`d-${String(i).padStart(2, '0')}`)),
    );
    const until = new Date(Date.parse(T) + 60_000);
    const claims = await Promise.all(
      ['p1', 'p2', 'p3'].map((owner) =>
        store.claimDue({ now: new Date(T), limit: 10, owner, until }),
      ),
    );
    const ids = claims.flat().map((d) => d.id);
    assert.equal(ids.length, 20);
    assert.equal(new Set(ids).size, 20);
  });

  test("[webhook-t162] the claim and the prune run at the sender's time, never at the record store's own clock", async () => {
    // The record store's clock is an hour ahead: by it, everything would be due and old.
    const { store } = await memoryStore({}, () => Date.parse(T) + 3_600_000);
    const claimDue = vi.spyOn(store.deliveries, 'claimDue');
    const expire = vi.spyOn(store.attempts, 'expire');
    const clock = vi.spyOn(store.deliveries, 'now');
    await store.addMessage(messageRecord(), [deliveryRecord('d-1')]);
    const before = new Date(Date.parse(T) - 60_000);
    const until = (now: Date) => new Date(now.getTime() + 60_000);
    assert.deepEqual(
      await store.claimDue({ now: before, limit: 1, owner: 'p1', until: until(before) }),
      [],
    );
    assert.equal(claimDue.mock.calls[0]?.[0].now, before.getTime());
    const [claimed] = await store.claimDue({
      now: new Date(T),
      limit: 1,
      owner: 'p1',
      until: until(new Date(T)),
    });
    assert.equal(claimed?.id, 'd-1');
    await store.finishTry(
      'd-1',
      'p1',
      { status: 'succeeded', attempt: 1, lastStatus: 200, doneAt: T },
      { deliveryId: 'd-1', endpointId: 'ep-1', attempt: 1, at: T, durationMs: 3, status: 200 },
    );
    assert.equal(await store.pruneAttempts(new Date(T)), 0);
    assert.deepEqual(expire.mock.calls[0]?.[0], { field: 'atMs', now: Date.parse(T) - 1 });
    assert.equal(await store.pruneAttempts(new Date(Date.parse(T) + 1)), 1);
    assert.equal(clock.mock.calls.length, 0);
  });

  test('[webhook-t137] writes the message first and hides it until its deliveries are written; a claim in between finds no message', async () => {
    const { store, entity } = await memoryStore();
    const message = messageRecord();
    const order: string[] = [];
    const seen: unknown[] = [];
    const proto = collectionProto(entity);
    const insert = proto.insert;
    proto.insert = async function (this: { readonly name: string }, key, value) {
      order.push(key);
      const written = await insert.call(this, key, value);
      if (key === 'd-1') {
        // A running sender claims d-1 before the emit is done: the message is not there yet.
        const claimed = await store.claimDue({
          now: new Date(T),
          limit: 10,
          owner: 'p1',
          until: new Date(Date.parse(T) + 60_000),
        });
        seen.push(
          claimed.map((d) => d.id),
          await store.findMessage('msg-1'),
        );
      }
      return written;
    };
    try {
      assert.equal(
        await store.addMessage(message, [deliveryRecord('d-1'), deliveryRecord('d-2', 'ep-2')]),
        'added',
      );
    } finally {
      proto.insert = insert;
    }
    assert.deepEqual(order, ['msg-1', 'd-1', 'd-2']);
    assert.deepEqual(seen, [['d-1'], undefined]);
    assert.deepEqual(await store.findMessage('msg-1'), message);
  });

  test('[webhook-t138] a keyed emit that finds its message still being written writes only the missing deliveries and finishes it', async () => {
    const { store, entity } = await memoryStore();
    const deliveries = [deliveryRecord('d-1'), deliveryRecord('d-2', 'ep-2')];
    // The first emit stops after its first delivery.
    const proto = collectionProto(entity);
    const insert = proto.insert;
    proto.insert = async function (this: { readonly name: string }, key, value) {
      if (key === 'd-2') {
        throw new TypeError('the process stopped');
      }
      return insert.call(this, key, value);
    };
    try {
      await assert.rejects(store.addMessage(messageRecord(), deliveries), TypeError);
    } finally {
      proto.insert = insert;
    }
    assert.equal(await store.findMessage('msg-1'), undefined);
    assert.ok((await store.findDelivery('d-1')) !== undefined);
    // Its retry with the key: the same message id, the same delivery ids.
    assert.equal(await store.addMessage(messageRecord('{"again":true}'), deliveries), 'kept');
    assert.deepEqual(await store.findMessage('msg-1'), messageRecord());
    const listed = await store.listDeliveries({ messageId: 'msg-1' }, { limit: 10, offset: 0 });
    assert.deepEqual(listed.items.map((d) => d.id).sort(), ['d-1', 'd-2']);
    // A message that is complete is kept as it is, and nothing is written.
    assert.equal(await store.addMessage(messageRecord(), [deliveryRecord('d-3', 'ep-3')]), 'kept');
    assert.equal(await store.findDelivery('d-3'), undefined);
  });

  test('[webhook-t158] WEBHOOK_SCHEMA_ON_START false keeps open from making the collections in development and test; unset falls back to SCHEMA_ON_START', async () => {
    const entity = MemoryRecordStore.create('webhook-strict').strictSchema(true).attach();
    await entity.connect();
    const store = recordsWebhookStore({ store: 'webhook-strict' });
    const missing = 'leyyo.record.missing-collection';
    try {
      // A test run makes the schema at start by default; the package's own false wins.
      config.$testSet(SchemaConfig, {});
      config.$testSet(WebhookSchemaConfig, { onStart: false });
      assert.equal(await testTool.rejectionCodeOf(store.open()), missing);
      assert.equal((await store.deliveries.collection.inspect())?.hasCollection, false);
      // Unset: SCHEMA_ON_START decides, off first, then the default of a test run.
      config.$testSet(WebhookSchemaConfig, {});
      config.$testSet(SchemaConfig, { onStart: false });
      assert.equal(await testTool.rejectionCodeOf(store.open()), missing);
      config.$testSet(SchemaConfig, {});
      await store.open();
      assert.equal((await store.deliveries.collection.inspect())?.hasCollection, true);
    } finally {
      config.$testSet(SchemaConfig, {});
      config.$testSet(WebhookSchemaConfig, {});
    }
  });

  test('[webhook-t168] WebhookRecords attaches the store to webhooks once, and only after configure', async () => {
    await testResets.$testRun();
    const entity = await memoryRecordStore();
    const notConfigured = testTool.errorOf(() => WebhookRecords.create().attach());
    assert.equal((notConfigured as { code?: string }).code, 'leyyo.webhook.records.not-configured');
    const setup = WebhookRecords.create().configure({ store: entity.name });
    const configured = testTool.errorOf(() => setup.configure({ store: entity.name }));
    assert.equal((configured as { code?: string }).code, 'leyyo.webhook.records.configured');
    const store = setup.attach();
    assert.equal(webhooks.get(), store);
    assert.equal(store.name, `records:${entity.name}`);
    const taken = testTool.errorOf(() =>
      WebhookRecords.create().configure({ store: entity.name }).attach(),
    );
    assert.equal((taken as { code?: string }).code, 'leyyo.webhook.name-taken');
    await testResets.$testRun();
  });
});

describe('the sender on the records store', () => {
  const T0 = new Date(T);
  let receiver: MemoryWebhookReceiver;
  let entity: RecordStore;
  let webhookStore: RecordsWebhookStore;
  let storeClock: number;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    recordStores.$testReset();
    config.$testReset();
    config.load({
      sources: [testTool.source({ PROTECT_MASTER_KEYS: randomBytes(32).toString('base64') })],
    });
    dataProtection.attachMemory();
    await keyRing.refresh();
    settings.get(WebhookSettings);
    settings.$testSet(WebhookSettings, { jitter: 0 });
    // The store's clock runs with the process clock unless a test moves it.
    storeClock = 0;
    const made = await memoryStore({ clockRefreshMs: 0 }, () => Date.now() + storeClock);
    entity = made.entity;
    webhookStore = made.store;
    webhooks.attach('main', made.store);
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
    recordStores.$testReset();
  });

  const endpoint = (types: readonly string[]) =>
    webhookEndpoints.create({ owner: 'org-1', url: 'https://hooks.example.com/in', types });

  const paid = { owner: 'org-1', type: 'invoices.invoice-paid', data: { invoiceId: 'inv-1' } };

  test('[webhook-t196] an attempt that cannot be written is only missing from the log: the dead delivery is told and its endpoint paused', async () => {
    settings.$testSet(WebhookSettings, { jitter: 0, schedule: [], pauseAfter: 1 });
    const { endpoint: created } = await endpoint(['*']);
    const dead: string[] = [];
    webhooks.hook({ deliveryDead: (e) => void dead.push(e.deliveryId) });
    receiver.answer = () => ({ status: 500, headers: {}, body: new Uint8Array() });
    await webhooks.emit(paid);
    vi.spyOn(webhookStore.attempts, 'insertIfAbsent').mockRejectedValueOnce(
      new ServiceUnavailableError({ store: 'records' }),
    );
    assert.equal((await webhooks.runDue()).dead, 1);
    await testTool.settle();
    assert.equal(dead.length, 1);
    assert.equal((await webhookEndpoints.find(created.id))?.status, 'paused');
  });

  test('[webhook-t139] a sender round that runs while an emit is writing puts its deliveries back and sends them once the emit is done', async () => {
    await endpoint(['invoices.*']);
    await endpoint(['*']);
    const proto = collectionProto(entity);
    const insert = proto.insert;
    const rounds: SendRound[] = [];
    proto.insert = async function (this: { readonly name: string }, key, value) {
      const written = await insert.call(this, key, value);
      if (rounds.length === 0 && key.startsWith('dlv_')) {
        // A running sender claims the first delivery before the emit has written the rest.
        rounds.push(await webhooks.runDue(T0));
      }
      return written;
    };
    let emitted: EmittedMessage;
    try {
      emitted = await webhooks.emit(paid);
    } finally {
      proto.insert = insert;
    }
    assert.equal(emitted.outcome, 'added');
    assert.equal(rounds[0]?.postponed, 1);
    assert.equal(rounds[0].dead, 0);
    assert.equal(receiver.calls.length, 0);
    vi.setSystemTime(new Date(T0.getTime() + 5_000));
    assert.equal((await webhooks.runDue(new Date(T0.getTime() + 5_000))).succeeded, 2);
    assert.equal(receiver.calls.length, 2);
    const listed = await webhooks.listDeliveries({ messageId: emitted.messageId });
    assert.deepEqual(
      listed.items.map((d) => d.status),
      ['succeeded', 'succeeded'],
    );
  });

  test('[webhook-t140] a keyed emit run twice at the same time delivers once to each endpoint', async () => {
    await endpoint(['invoices.*']);
    await endpoint(['*']);
    const [first, second] = await Promise.all([
      webhooks.emit({ ...paid, key: 'invoice-paid:1' }),
      webhooks.emit({ ...paid, key: 'invoice-paid:1' }),
    ]);
    assert.equal(first.messageId, second.messageId);
    assert.deepEqual([first.outcome, second.outcome].sort(), ['added', 'kept']);
    assert.equal(
      (await webhooks.listDeliveries({ messageId: first.messageId })).pagination.total,
      2,
    );
    assert.equal((await webhooks.runDue(T0)).succeeded, 2);
    assert.equal(receiver.calls.length, 2);
    assert.equal((await webhooks.runDue(new Date(T0.getTime() + 60_000))).succeeded, 0);
  });

  test("[webhook-t157] a round without a time of its own runs on the store's clock, not the pod's", async () => {
    await endpoint(['*']);
    // The store's clock is a minute behind the pod's: nothing is due on it yet.
    storeClock = -60_000;
    await webhooks.emit(paid);
    assert.equal((await webhooks.tick()).succeeded, 0);
    assert.equal(receiver.calls.length, 0);
    storeClock = 0;
    assert.equal((await webhooks.tick()).succeeded, 1);
    assert.equal(receiver.calls.length, 1);
  });
});

describe('docs', () => {
  test('[webhook-t143] the README tells the write order of a message as it is, not the old order as a protection', () => {
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
    const design = readFileSync(new URL('../../../docs/design.md', import.meta.url), 'utf8');
    assert.ok(readme.includes('A message is written before its deliveries, marked `isWriting`'));
    assert.ok(!readme.includes('A message is written after its deliveries'));
    assert.ok(!readme.includes('instead of being sent twice'));
    assert.ok(design.includes('marked `isWriting`, then its deliveries'));
  });
});
