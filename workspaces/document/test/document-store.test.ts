import { afterAll, afterEach, beforeAll, beforeEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import {
  backgroundWork,
  config,
  provider,
  scheduledRounds,
  settings,
  testResets,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { DocumentChangedError, documents, type DocumentBase } from '@leyyo/document';
import { DocumentCosmos } from '@leyyo/document-cosmos';
import { DocumentCouchbase } from '@leyyo/document-couchbase';
import { DocumentDynamodb } from '@leyyo/document-dynamodb';
import { dynamodb } from '@leyyo/document-dynamodb/sdk';
import { DocumentFirestore } from '@leyyo/document-firestore';
import { DocumentMongodb } from '@leyyo/document-mongodb';
import { DocumentMemory } from '@leyyo/document/testing';
import { MemoryHttpClientProvider } from '@leyyo/http/testing';
import { dataProtection, keyRing } from '@leyyo/protect';
import { MemoryKeyStore } from '@leyyo/protect/testing';
import {
  WebhookSettings,
  webhookEndpoints,
  webhooks,
  type EmittedMessage,
  type SendRound,
} from '@leyyo/webhook';
import { memoryWebhookReceiver, type MemoryWebhookReceiver } from '@leyyo/webhook/testing';
import { webhookStoreSuite } from '@leyyo/webhook-testing';
import { documentWebhookStore } from '@leyyo/webhook-document';

const KINDS = ['endpoints', 'messages', 'deliveries', 'attempts'] as const;

let count = 0;
const memory = async (name?: string): Promise<DocumentMemory> => {
  count++;
  const store = DocumentMemory.create(name ?? `webhook-${String(count)}`)
    .configure({})
    .attach();
  await store.connect();
  return store;
};

const T = '2026-11-26T09:00:00.000Z';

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
const collectionProto = (base: DocumentBase) =>
  Object.getPrototypeOf(base.collection('webhook_messages')) as {
    insert: (this: { readonly name: string }, key: string, value: unknown) => Promise<unknown>;
  };

/** Removes every document of the four collections of a prefix, so a test starts empty. */
const empty = async (store: DocumentBase, prefix: string): Promise<void> => {
  for (const kind of KINDS) {
    const collection = store.collection(`${prefix}_${kind}`);
    for (const found of await collection.find({ isConsistent: true })) {
      await collection.remove(found.key);
    }
  }
};

describe('memory', () => {
  afterEach(async () => {
    for (const store of documents.list()) {
      await store.close();
    }
    documents.$testReset();
  });

  // The memory store of @leyyo/document answers every query, so the shared suite always runs.
  webhookStoreSuite('document memory', async () => {
    const store = documentWebhookStore(await memory(), { shouldCreateCollections: true });
    await store.open();
    return store;
  });

  test('[webhook-t73] finds the document store by its name and plans four collections', async () => {
    await memory('billing');
    const store = documentWebhookStore('billing', { prefix: 'hooks' });
    await store.open();
    assert.equal(store.name, 'document:billing');
    const plan = (await store.planSchema?.()) ?? [];
    assert.equal(plan.length, 4);
    assert.ok(plan[0]?.startsWith('collection hooks_endpoints'));
  });

  test('[webhook-t74] an unknown store, another kind of object, or a use before open is a developer error', async () => {
    await assert.rejects(
      documentWebhookStore('nope').open(),
      testMatch.error({ code: 'leyyo.webhook.document.not-found' }),
    );
    await assert.rejects(
      documentWebhookStore({} as never).open(),
      testMatch.error({ code: 'leyyo.webhook.document.wrong-kind' }),
    );
    await memory('unopened');
    assert.equal(
      await testTool.rejectionCodeOf(() => documentWebhookStore('unopened').findMessage('m')),
      'leyyo.webhook.document.not-open',
    );
  });

  test('[webhook-t137] writes the message first and hides it until its deliveries are written; a claim in between finds no message', async () => {
    const base = await memory();
    const store = documentWebhookStore(base, { shouldCreateCollections: true });
    await store.open();
    const message = messageRecord();
    const order: string[] = [];
    const seen: unknown[] = [];
    const proto = collectionProto(base);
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
    const base = await memory();
    const store = documentWebhookStore(base, { shouldCreateCollections: true });
    await store.open();
    const deliveries = [deliveryRecord('d-1'), deliveryRecord('d-2', 'ep-2')];
    // The first emit stops after its first delivery.
    const proto = collectionProto(base);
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

  test('[webhook-t111] a claim that loses a delivery to another pod fills its batch with the next ones', async () => {
    const store = documentWebhookStore(await memory(), { shouldCreateCollections: true });
    await store.open();
    const at = (seconds: number): string =>
      new Date(Date.UTC(2026, 10, 26, 9, 0, seconds)).toISOString();
    const delivery = (id: string, seconds: number) => ({
      id,
      messageId: 'msg-1',
      endpointId: 'ep-1',
      owner: 'org-1',
      status: 'pending' as const,
      attempt: 0,
      nextAt: at(seconds),
      createdAt: at(seconds),
    });
    await store.addMessage(
      { id: 'msg-1', owner: 'org-1', type: 'a.b', body: '{}', createdAt: at(0) },
      [delivery('d-1', 1), delivery('d-2', 2), delivery('d-3', 3), delivery('d-4', 4)],
    );
    // Another pod claims d-1 between the read and the claim of this one: its `availableAt` moves to
    // that pod's lease end, so it leaves the query of due deliveries.
    const proto = Object.getPrototypeOf((await memory()).collection('webhook_deliveries')) as {
      replace: (this: unknown, key: string, ...rest: unknown[]) => Promise<unknown>;
    };
    const replace = proto.replace;
    let isTaken = false;
    proto.replace = async function (this: unknown, key: string, ...rest: unknown[]) {
      if (key === 'd-1' && !isTaken) {
        isTaken = true;
        const [value] = rest as [Record<string, unknown>];
        await replace.call(this, key, { ...value, claimedBy: 'p2' });
        throw new DocumentChangedError({ key });
      }
      return replace.call(this, key, ...rest);
    };
    try {
      const claimed = await store.claimDue({
        now: new Date(at(10)),
        limit: 2,
        owner: 'p1',
        until: new Date(at(70)),
      });
      // d-3 is not skipped for d-1, which left the query.
      assert.deepEqual(
        claimed.map((d) => d.id),
        ['d-2', 'd-3'],
      );
      assert.equal((await store.findDelivery('d-1'))?.claimedBy, 'p2');
    } finally {
      proto.replace = replace;
    }
  });
});

describe('the sender on the document store', () => {
  const T0 = new Date(T);
  let receiver: MemoryWebhookReceiver;
  let base: DocumentMemory;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    config.$testReset();
    config.load({
      sources: [testTool.source({ PROTECT_MASTER_KEYS: randomBytes(32).toString('base64') })],
    });
    dataProtection.configure({ store: new MemoryKeyStore() });
    await keyRing.refresh();
    settings.get(WebhookSettings);
    settings.$testSet(WebhookSettings, { jitter: 0 });
    base = await memory();
    const store = documentWebhookStore(base, { shouldCreateCollections: true });
    await store.open();
    webhooks.use(store);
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
    for (const store of documents.list()) {
      await store.close();
    }
    documents.$testReset();
  });

  const endpoint = (types: readonly string[]) =>
    webhookEndpoints.create({ owner: 'org-1', url: 'https://hooks.example.com/in', types });

  const paid = { owner: 'org-1', type: 'invoices.invoice-paid', data: { invoiceId: 'inv-1' } };

  test('[webhook-t139] a sender round that runs while an emit is writing puts its deliveries back and sends them once the emit is done', async () => {
    await endpoint(['invoices.*']);
    await endpoint(['*']);
    const proto = collectionProto(base);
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
});

// MongoDB runs when DOCUMENT_MONGODB_URL is set (ly-mongo of the leyyo catalog); every test
// gets collections of its own.
const mongo = testTool.envOf('DOCUMENT_MONGODB');
const mongoUrl = mongo['url'];
describe.skipIf(mongoUrl === undefined)('mongodb', () => {
  let store: DocumentMongodb | undefined;
  const suffix = Date.now().toString(36);
  const made: string[] = [];

  beforeAll(async () => {
    store = DocumentMongodb.create('webhook-mongodb')
      .configure({ url: mongoUrl ?? '', database: mongo['database'] ?? 'leyyo_test' })
      .attach();
    await store.connect();
  });

  afterAll(async () => {
    for (const name of made) {
      await store?.native.db(mongo['database'] ?? 'leyyo_test').dropCollection(name);
    }
    await store?.close();
    documents.$testReset();
  });

  webhookStoreSuite('mongodb', async () => {
    if (store === undefined) {
      throw new TypeError('the MongoDB store did not open');
    }
    count++;
    const prefix = `webhook_${suffix}_${String(count)}`;
    made.push(...KINDS.map((k) => `${prefix}_${k}`));
    const hooks = documentWebhookStore(store, { prefix, shouldCreateCollections: true });
    await hooks.open();
    return hooks;
  });
});

// Couchbase runs when DOCUMENT_COUCHBASE_URL is set (ly-couchbase of the leyyo catalog); four
// collections for the file, emptied before each test.
const couchbase = testTool.envOf('DOCUMENT_COUCHBASE');
const couchbaseUrl = couchbase['url'];
describe.skipIf(couchbaseUrl === undefined)('couchbase', () => {
  let store: DocumentCouchbase | undefined;
  const prefix = `webhook_${Date.now().toString(36)}`;

  beforeAll(async () => {
    store = DocumentCouchbase.create('webhook-couchbase')
      .configure({
        url: couchbaseUrl ?? '',
        bucket: couchbase['bucket'] ?? 'leyyo_test',
        scope: '_default',
        username: couchbase['username'] ?? '',
        password: couchbase['password'] ?? '',
      })
      // Generous: the tests share a busy machine.
      .native({
        timeouts: {
          connectTimeout: 120_000,
          bootstrapTimeout: 120_000,
          kvTimeout: 60_000,
          queryTimeout: 120_000,
          managementTimeout: 120_000,
        },
      })
      .attach();
    await store.connect();
    await documentWebhookStore(store, { prefix, shouldCreateCollections: true }).open();
    // A new collection takes a moment before it takes writes and queries.
    for (const kind of KINDS) {
      const collection = store.collection(`${prefix}_${kind}`);
      for (let attempt = 0; attempt < 60; attempt++) {
        try {
          await collection.insert('probe', {});
          await collection.remove('probe');
          await collection.find({ limit: 1, isConsistent: true });
          break;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
      }
    }
  }, 600_000);

  afterAll(async () => {
    if (store?.isConnected === true) {
      for (const kind of KINDS) {
        await store.connected.bucket
          .collections()
          .dropCollection(`${prefix}_${kind}`, '_default')
          .catch(() => undefined);
      }
      await store.close();
    }
    documents.$testReset();
  }, 300_000);

  webhookStoreSuite('couchbase', async () => {
    if (store === undefined) {
      throw new TypeError('the Couchbase store did not open');
    }
    await empty(store, prefix);
    const hooks = documentWebhookStore(store, { prefix });
    await hooks.open();
    return hooks;
  });
});

// Firestore runs when FIRESTORE_EMULATOR_HOST is set (ly-firestore-emulator); every test gets
// collections of its own, and the emulator keeps nothing on restart.
const firestoreHost = testTool.envOf('FIRESTORE')['emulatorHost'];
describe.skipIf(firestoreHost === undefined)('firestore', () => {
  let store: DocumentFirestore | undefined;
  const suffix = Date.now().toString(36);

  beforeAll(async () => {
    store = DocumentFirestore.create('webhook-firestore')
      .configure({ projectId: 'leyyo-test', emulatorHost: firestoreHost ?? '' })
      .attach();
    await store.connect();
  }, 120_000);

  afterAll(async () => {
    await store?.close();
    documents.$testReset();
  });

  webhookStoreSuite('firestore', async () => {
    if (store === undefined) {
      throw new TypeError('the Firestore store did not open');
    }
    count++;
    const hooks = documentWebhookStore(store, {
      prefix: `webhook_${suffix}_${String(count)}`,
      shouldCreateCollections: true,
    });
    await hooks.open();
    return hooks;
  });
});

// DynamoDB runs when DOCUMENT_DYNAMODB_ENDPOINT is set (ly-dynamodb); four tables for the file,
// emptied before each test and deleted at the end.
const dynamoEndpoint = testTool.envOf('DOCUMENT_DYNAMODB')['endpoint'];
describe.skipIf(dynamoEndpoint === undefined)('dynamodb', () => {
  let store: DocumentDynamodb | undefined;
  const prefix = `webhook_${Date.now().toString(36)}`;

  beforeAll(async () => {
    store = DocumentDynamodb.create('webhook-dynamodb')
      .configure({ endpoint: dynamoEndpoint ?? '', region: 'local', tablePrefix: 'leyyo_test_' })
      .native({ credentials: { accessKeyId: 'local', secretAccessKey: 'local' } })
      .attach();
    await store.connect();
    await documentWebhookStore(store, { prefix, shouldCreateCollections: true }).open();
  }, 120_000);

  afterAll(async () => {
    if (store?.isConnected === true) {
      for (const kind of KINDS) {
        await store.connected.raw.send(
          new dynamodb.DeleteTableCommand({
            TableName: store.collection(`${prefix}_${kind}`).table,
          }),
        );
      }
      await store.close();
    }
    documents.$testReset();
  });

  webhookStoreSuite('dynamodb', async () => {
    if (store === undefined) {
      throw new TypeError('the DynamoDB store did not open');
    }
    await empty(store, prefix);
    const hooks = documentWebhookStore(store, { prefix });
    await hooks.open();
    return hooks;
  });
});

// Cosmos DB runs when DOCUMENT_COSMOS_ENDPOINT is set (ly-cosmos, or an account); every
// collection of a store lives in one container, made for the file, emptied before each test and
// deleted at the end.
const cosmos = testTool.envOf('DOCUMENT_COSMOS');
const cosmosEndpoint = cosmos['endpoint'];
describe.skipIf(cosmosEndpoint === undefined)('cosmos', { timeout: 120_000 }, () => {
  let store: DocumentCosmos | undefined;
  const container = `webhook_${Date.now().toString(36)}`;
  const prefix = 'webhook';

  beforeAll(async () => {
    store = DocumentCosmos.create('webhook-cosmos')
      .configure({
        endpoint: cosmosEndpoint ?? '',
        key: cosmos['key'] ?? '',
        database: cosmos['database'] ?? 'leyyo_test',
        container,
      })
      .attach();
    await store.connect();
    await documentWebhookStore(store, { prefix, shouldCreateCollections: true }).open();
  }, 300_000);

  afterAll(async () => {
    if (store?.isConnected === true) {
      await store.collection(`${prefix}_endpoints`).native.delete();
      await store.close();
    }
    documents.$testReset();
  }, 300_000);

  webhookStoreSuite('cosmos', async () => {
    if (store === undefined) {
      throw new TypeError('the Cosmos DB store did not open');
    }
    await empty(store, prefix);
    const hooks = documentWebhookStore(store, { prefix });
    await hooks.open();
    return hooks;
  });
});
