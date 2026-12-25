import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, testResets, type DeveloperError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { recordStores, type RecordStore } from '@leyyo/record';
import { MemoryRecordStore } from '@leyyo/record/testing';
import { webhookReceivers } from '@leyyo/webhook-receiver';
import { WebhookReceiverRecords } from '@leyyo/webhook-receiver-records';
import { recordsWebhookIdStore } from '../src/records-webhook-id-store.ts';

let count = 0;

/** A connected memory record store of its own. */
async function memoryRecordStore(): Promise<RecordStore> {
  count++;
  const entity = MemoryRecordStore.create(`receiver-${String(count)}`).attach();
  await entity.connect();
  return entity;
}

const codeOf = (run: () => unknown): string | undefined =>
  (testTool.errorOf(run) as DeveloperError | undefined)?.code;

beforeEach(() => {
  recordStores.$testReset();
  // The table prefix is read from the config; outside a lifecycle the tests load it (the reset
  // after each test unloads it).
  if (!config.isLoaded) {
    config.load({ sources: [testTool.source({})] });
  }
});

afterEach(async () => {
  await testResets.$testRun();
});

describe('the records store of webhook ids', () => {
  test('[webhook-t171] claimed, running, done, and free again after release or its time', async () => {
    const entity = await memoryRecordStore();
    const store = recordsWebhookIdStore({ store: entity.name, clockRefreshMs: 0 });
    await store.open();
    assert.equal(store.name, `records:${entity.name}`);
    assert.equal(store.records.table, 'leyyo_webhook_receiver_ids');
    assert.equal(await store.claim('k', 60_000), 'claimed');
    assert.equal(await store.claim('k', 60_000), 'running');
    await store.release('k');
    await store.release('k');
    assert.equal(await store.claim('k', 60_000), 'claimed');
    await store.complete('k', 60_000);
    assert.equal(await store.claim('k', 60_000), 'done');
    assert.equal(await store.claim('short', 0), 'claimed');
    assert.equal(await store.claim('short', 60_000), 'claimed');
    await store.expire();
    await store.stop();
  });

  test('[webhook-t190] an id is freed only for the call that holds it', async () => {
    const entity = await memoryRecordStore();
    const store = recordsWebhookIdStore({ store: entity.name, clockRefreshMs: 0 });
    await store.open();
    assert.equal(await store.claim('k', 0, 'slow'), 'claimed');
    // The time of the slow call ended: another one holds the id now.
    assert.equal(await store.claim('k', 60_000, 'next'), 'claimed');
    await store.release('k', 'slow');
    assert.equal(await store.claim('k', 60_000, 'third'), 'running');
    // The slow call handled the message after all; the other one failing does not undo it.
    await store.complete('k', 60_000);
    await store.release('k', 'next');
    assert.equal(await store.claim('k', 60_000, 'third'), 'done');
    await store.release('gone', 'next');
    await store.stop();
  });

  test('[webhook-t172] of two calls that claim one id at once, one gets it', async () => {
    const entity = await memoryRecordStore();
    const store = recordsWebhookIdStore({ store: entity.name });
    await store.open();
    const states = await Promise.all([store.claim('once', 60_000), store.claim('once', 60_000)]);
    assert.deepEqual([...states].sort(), ['claimed', 'running']);
    await store.stop();
  });

  test('[webhook-t173] WebhookReceiverRecords attaches the store to webhookReceivers once, after configure, and the start opens it', async () => {
    const entity = await memoryRecordStore();
    assert.equal(
      codeOf(() => WebhookReceiverRecords.create().attach()),
      'leyyo.webhook.receiver.records.not-configured',
    );
    const setup = WebhookReceiverRecords.create().configure({ store: entity.name });
    assert.equal(
      codeOf(() => setup.configure({ store: entity.name })),
      'leyyo.webhook.receiver.records.configured',
    );
    assert.equal(
      codeOf(() => WebhookReceiverRecords.create('bad').configure({ expireEveryMs: 0 }).attach()),
      'leyyo.webhook.receiver.records.invalid-number',
    );
    const store = setup.attach();
    assert.equal(webhookReceivers.get(), store);
    assert.equal(
      codeOf(() => WebhookReceiverRecords.create().configure({ store: entity.name }).attach()),
      'leyyo.webhook.receiver.name-taken',
    );
    await webhookReceivers.open();
    assert.equal(await webhookReceivers.get().claim('k', 60_000), 'claimed');
    await webhookReceivers.stop();
  });

  test('[webhook-t174] opening it without the record store is a developer error', async () => {
    assert.equal(
      await testTool.rejectionCodeOf(recordsWebhookIdStore({ store: 'missing' }).open()),
      'leyyo.record.store.not-found',
    );
  });

  test('[webhook-t197] every change of an id runs outside the transaction of the caller', async () => {
    const entity = await memoryRecordStore();
    const store = recordsWebhookIdStore({ store: entity.name });
    await store.open();
    const outside = vi.spyOn(entity, 'outsideTransaction');
    assert.equal(await store.claim('k', 60_000), 'claimed');
    assert.ok(outside.mock.calls.length > 0);
    outside.mockClear();
    await store.complete('k', 60_000);
    assert.ok(outside.mock.calls.length > 0);
    await store.stop();
  });
});
