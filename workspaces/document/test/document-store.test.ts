import { afterAll, afterEach, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch, testTool } from '@leyyo/core/testing';
import { DocumentChangedError, documents, type DocumentBase } from '@leyyo/document';
import { DocumentCosmos } from '@leyyo/document-cosmos';
import { DocumentCouchbase } from '@leyyo/document-couchbase';
import { DocumentDynamodb } from '@leyyo/document-dynamodb';
import { dynamodb } from '@leyyo/document-dynamodb/sdk';
import { DocumentFirestore } from '@leyyo/document-firestore';
import { DocumentMongodb } from '@leyyo/document-mongodb';
import { DocumentMemory } from '@leyyo/document/testing';
import { webhookStoreSuite } from '@leyyo/webhook/testing/suite';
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

  test('[webhook-t75] a message that lost the race to another emit with its key takes its deliveries back', async () => {
    const base = await memory();
    const store = documentWebhookStore(base, { shouldCreateCollections: true });
    await store.open();
    const message = {
      id: 'msg-1',
      owner: 'org-1',
      type: 'invoices.invoice-paid',
      body: '{}',
      createdAt: '2026-11-26T09:00:00.000Z',
    };
    const delivery = {
      id: 'd-1',
      messageId: 'msg-1',
      endpointId: 'ep-1',
      owner: 'org-1',
      status: 'pending' as const,
      attempt: 0,
      nextAt: '2026-11-26T09:00:00.000Z',
      createdAt: '2026-11-26T09:00:00.000Z',
    };
    // The other emit inserts the message between the check and the insert of this one.
    const proto = Object.getPrototypeOf(base.collection('webhook_messages')) as {
      insert: (this: { readonly name: string }, key: string, value: unknown) => Promise<unknown>;
    };
    const insert = proto.insert;
    let isRaced = false;
    proto.insert = async function (this: { readonly name: string }, key, value) {
      if (!isRaced && key === 'msg-1') {
        isRaced = true;
        await insert.call(this, key, value);
      }
      return insert.call(this, key, value);
    };
    try {
      assert.equal(await store.addMessage(message, [delivery]), 'kept');
    } finally {
      proto.insert = insert;
    }
    assert.equal(await store.findDelivery('d-1'), undefined);
    assert.equal(await store.removeEndpoint('ep-missing'), false);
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

// MongoDB runs when DOCUMENT_MONGODB_URL is set (my-mongo of the container catalog); every test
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

// Couchbase runs when DOCUMENT_COUCHBASE_URL is set (my-couchbase of the container catalog); four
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

// Firestore runs when FIRESTORE_EMULATOR_HOST is set (my-firestore-emulator); every test gets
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

// DynamoDB runs when DOCUMENT_DYNAMODB_ENDPOINT is set (my-dynamodb); four tables for the file,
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

// Cosmos DB runs when DOCUMENT_COSMOS_ENDPOINT is set (my-cosmos, or an account); every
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
