import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import type {
  EndpointCondition,
  WebhookAttemptRecord,
  WebhookDeliveryRecord,
  WebhookEndpointRecord,
  WebhookMessageRecord,
  WebhookStore,
} from '@leyyo/webhook';

const T0 = new Date('2026-11-26T09:00:00.000Z');
const at = (seconds: number): Date => new Date(T0.getTime() + seconds * 1000);
const iso = (seconds: number): string => at(seconds).toISOString();

const endpointOf = (id: string, extra: Partial<WebhookEndpointRecord> = {}) =>
  ({
    id,
    owner: 'org-1',
    url: `https://hooks.example.com/${id}`,
    types: ['invoices.*'],
    status: 'active',
    failureStreak: 0,
    secret: 'protected-secret',
    createdAt: iso(0),
    updatedAt: iso(0),
    ...extra,
  }) satisfies WebhookEndpointRecord;

const messageOf = (id: string, extra: Partial<WebhookMessageRecord> = {}) =>
  ({
    id,
    owner: 'org-1',
    type: 'invoices.invoice-paid',
    body: '{"type":"invoices.invoice-paid","timestamp":"2026-11-26T09:00:00.000Z","data":{"n":1}}',
    createdAt: iso(0),
    ...extra,
  }) satisfies WebhookMessageRecord;

const deliveryOf = (
  id: string,
  nextAtSeconds: number,
  extra: Partial<WebhookDeliveryRecord> = {},
) =>
  ({
    id,
    messageId: 'msg-1',
    endpointId: 'ep-1',
    owner: 'org-1',
    status: 'pending',
    attempt: 0,
    nextAt: iso(nextAtSeconds),
    createdAt: iso(nextAtSeconds),
    ...extra,
  }) satisfies WebhookDeliveryRecord;

const attemptOf = (deliveryId: string, attempt: number, atSeconds: number) =>
  ({
    deliveryId,
    endpointId: 'ep-1',
    attempt,
    at: iso(atSeconds),
    durationMs: 12,
    status: 500,
  }) satisfies WebhookAttemptRecord;

/**
 * The tests every webhook store passes: `webhookStoreSuite('sql', () => sqlStore)`. The factory
 * gives an empty, opened store for every test.
 */
export function webhookStoreSuite(name: string, create: () => Promise<WebhookStore>): void {
  describe(`webhook store: ${name}`, () => {
    test('[webhook-t24] adds an endpoint and finds it as it was given', async () => {
      const store = await create();
      await store.addEndpoint(endpointOf('ep-1', { description: 'billing' }));
      assert.deepEqual(
        await store.findEndpoint('ep-1'),
        endpointOf('ep-1', { description: 'billing' }),
      );
      assert.equal(await store.findEndpoint('missing'), undefined);
    });

    test('[webhook-t25] updateEndpoint writes the fields given, clears the null ones and keeps the rest', async () => {
      const store = await create();
      await store.addEndpoint(
        endpointOf('ep-1', { description: 'billing', pausedUntil: iso(60), status: 'paused' }),
      );
      const updated = await store.updateEndpoint('ep-1', {
        status: 'active',
        pausedUntil: null,
        description: null,
        failureStreak: 2,
        types: ['*'],
        updatedAt: iso(5),
      });
      const expected = endpointOf('ep-1', { failureStreak: 2, types: ['*'], updatedAt: iso(5) });
      assert.deepEqual(updated, expected);
      assert.deepEqual(await store.findEndpoint('ep-1'), expected);
      assert.equal(await store.updateEndpoint('missing', { updatedAt: iso(5) }), undefined);
    });

    test('[webhook-t191] updateEndpoint with conditions writes only while they hold, else gives the endpoint as it is', async () => {
      const store = await create();
      await store.addEndpoint(endpointOf('ep-1', { pausedUntil: iso(60), status: 'paused' }));
      const now = await store.findEndpoint('ep-1');
      const patch = { status: 'active', pausedUntil: null, updatedAt: iso(5) } as const;
      for (const only of [{ status: 'active' }, { pausedUntil: iso(61) }, { pausedUntil: null }]) {
        const kept = await store.updateEndpoint('ep-1', patch, only as EndpointCondition);
        assert.deepEqual(kept, now);
        assert.deepEqual(await store.findEndpoint('ep-1'), now);
      }
      const only = { status: 'paused', pausedUntil: iso(60) } as const;
      assert.equal((await store.updateEndpoint('ep-1', patch, only))?.status, 'active');
      const again = { ...patch, status: 'disabled' } as const;
      const written = await store.updateEndpoint('ep-1', again, { pausedUntil: null });
      assert.equal(written?.status, 'disabled');
      assert.equal(await store.updateEndpoint('missing', patch, only), undefined);
    });

    test('[webhook-t26] lists the endpoints of an owner, the oldest first, and gives the ones a message goes to', async () => {
      const store = await create();
      await store.addEndpoint(endpointOf('ep-b', { createdAt: iso(2) }));
      await store.addEndpoint(endpointOf('ep-a', { createdAt: iso(1), status: 'disabled' }));
      await store.addEndpoint(endpointOf('ep-c', { createdAt: iso(3), status: 'paused' }));
      await store.addEndpoint(endpointOf('ep-x', { owner: 'org-2' }));
      const page = await store.listEndpoints('org-1', { limit: 2, offset: 0 });
      assert.deepEqual(
        page.items.map((e) => e.id),
        ['ep-a', 'ep-b'],
      );
      assert.equal(page.total, 3);
      const next = await store.listEndpoints('org-1', { limit: 2, offset: 2 });
      assert.deepEqual(
        next.items.map((e) => e.id),
        ['ep-c'],
      );
      const targets = (await store.endpointsOf('org-1')).map((e) => e.id).sort();
      assert.deepEqual(targets, ['ep-b', 'ep-c']);
    });

    test('[webhook-t27] removes an endpoint once', async () => {
      const store = await create();
      await store.addEndpoint(endpointOf('ep-1'));
      assert.equal(await store.removeEndpoint('ep-1'), true);
      assert.equal(await store.removeEndpoint('ep-1'), false);
      assert.equal(await store.findEndpoint('ep-1'), undefined);
    });

    test('[webhook-t28] adds a message with its deliveries, and keeps one of the same id without writing', async () => {
      const store = await create();
      const deliveries = [deliveryOf('d-1', 0), deliveryOf('d-2', 0, { endpointId: 'ep-2' })];
      assert.equal(await store.addMessage(messageOf('msg-1'), deliveries), 'added');
      assert.deepEqual(await store.findMessage('msg-1'), messageOf('msg-1'));
      assert.deepEqual(await store.findDelivery('d-2'), deliveries[1]);
      assert.equal(
        await store.addMessage(messageOf('msg-1', { body: '{}' }), [deliveryOf('d-3', 0)]),
        'kept',
      );
      assert.equal((await store.findMessage('msg-1'))?.body, messageOf('msg-1').body);
      assert.equal(await store.findDelivery('d-3'), undefined);
      await store.addDelivery(deliveryOf('d-4', 5));
      assert.equal((await store.findDelivery('d-4'))?.nextAt, iso(5));
    });

    test('[webhook-t136] two adds of one keyed message at the same time keep it once and write each delivery once', async () => {
      const store = await create();
      // A keyed emit on two pods: the same message id and, derived from it, the same delivery ids.
      const deliveries = [deliveryOf('d-1', 0), deliveryOf('d-2', 0, { endpointId: 'ep-2' })];
      const outcomes = await Promise.all([
        store.addMessage(messageOf('msg-1'), deliveries),
        store.addMessage(messageOf('msg-1', { body: '{}' }), deliveries),
      ]);
      assert.deepEqual([...outcomes].sort(), ['added', 'kept']);
      assert.ok((await store.findMessage('msg-1')) !== undefined);
      const listed = await store.listDeliveries({ messageId: 'msg-1' }, { limit: 10, offset: 0 });
      assert.deepEqual(listed.items.map((d) => d.id).sort(), ['d-1', 'd-2']);
      assert.equal(listed.total, 2);
    });

    test('[webhook-t29] claims the due deliveries, the oldest first, at most the limit, and never twice while a claim holds', async () => {
      const store = await create();
      await store.addMessage(messageOf('msg-1'), [
        deliveryOf('d-late', 30),
        deliveryOf('d-2', 2),
        deliveryOf('d-1', 1),
        deliveryOf('d-3', 3, { status: 'failed', attempt: 1 }),
        deliveryOf('d-done', 0, { status: 'succeeded', doneAt: iso(0) }),
        deliveryOf('d-dead', 0, { status: 'dead', doneAt: iso(0) }),
      ]);
      const first = await store.claimDue({ now: at(10), limit: 2, owner: 'p1', until: at(70) });
      assert.deepEqual(
        first.map((d) => d.id),
        ['d-1', 'd-2'],
      );
      assert.equal(first[0]?.claimedBy, 'p1');
      assert.equal(first[0].claimedUntil, iso(70));
      const second = await store.claimDue({ now: at(10), limit: 10, owner: 'p2', until: at(70) });
      assert.deepEqual(
        second.map((d) => d.id),
        ['d-3'],
      );
      const later = await store.claimDue({ now: at(71), limit: 10, owner: 'p2', until: at(130) });
      assert.deepEqual(
        later.map((d) => d.id),
        ['d-1', 'd-2', 'd-3', 'd-late'],
      );
    });

    test('[webhook-t30] postpone puts a claimed delivery back untried, only for the pod that holds it', async () => {
      const store = await create();
      await store.addMessage(messageOf('msg-1'), [deliveryOf('d-1', 0)]);
      await store.claimDue({ now: at(1), limit: 1, owner: 'p1', until: at(60) });
      await store.postpone('d-1', 'p2', at(500));
      assert.equal((await store.findDelivery('d-1'))?.nextAt, iso(0));
      await store.postpone('d-1', 'p1', at(30));
      const found = await store.findDelivery('d-1');
      assert.equal(found?.nextAt, iso(30));
      assert.equal(found.attempt, 0);
      assert.equal(found.claimedBy, undefined);
      assert.equal(found.claimedUntil, undefined);
      assert.equal(
        (await store.claimDue({ now: at(29), limit: 1, owner: 'p2', until: at(90) })).length,
        0,
      );
      assert.equal(
        (await store.claimDue({ now: at(30), limit: 1, owner: 'p2', until: at(90) })).length,
        1,
      );
    });

    test('[webhook-t183] releaseHeld makes the held deliveries of one endpoint due, and no other', async () => {
      const store = await create();
      await store.addMessage(messageOf('msg-1'), [
        deliveryOf('d-held', 0),
        deliveryOf('d-retry', 0),
        deliveryOf('d-other', 0, { endpointId: 'ep-other' }),
      ]);
      await store.claimDue({ now: at(1), limit: 10, owner: 'p1', until: at(60) });
      await store.postpone('d-held', 'p1', at(500), { isHeld: true });
      await store.postpone('d-other', 'p1', at(500), { isHeld: true });
      await store.postpone('d-retry', 'p1', at(400));
      assert.equal((await store.findDelivery('d-held'))?.heldUntil, iso(500));
      const endpointId = (await store.findDelivery('d-held'))?.endpointId ?? '';
      assert.equal(typeof store.releaseHeld, 'function');
      await store.releaseHeld?.(endpointId, at(10));
      const released = await store.findDelivery('d-held');
      assert.equal(released?.nextAt, iso(10));
      assert.equal(released.heldUntil, undefined);
      assert.equal((await store.findDelivery('d-retry'))?.nextAt, iso(400));
      assert.equal((await store.findDelivery('d-other'))?.nextAt, iso(500));
      const due = await store.claimDue({ now: at(10), limit: 10, owner: 'p2', until: at(70) });
      assert.deepEqual(
        due.map((d) => d.id),
        ['d-held'],
      );
    });

    test('[webhook-t31] finishTry writes the update and the attempt, frees the claim, and refuses a pod that lost it', async () => {
      const store = await create();
      await store.addMessage(messageOf('msg-1'), [deliveryOf('d-1', 0)]);
      await store.claimDue({ now: at(1), limit: 1, owner: 'p1', until: at(60) });
      assert.equal(
        await store.finishTry(
          'd-1',
          'p2',
          { status: 'succeeded', attempt: 1, doneAt: iso(2) },
          attemptOf('d-1', 1, 1),
        ),
        false,
      );
      assert.equal(
        await store.finishTry(
          'd-1',
          'p1',
          { status: 'failed', attempt: 1, nextAt: iso(10), lastStatus: 500, lastError: 'boom' },
          attemptOf('d-1', 1, 1),
        ),
        true,
      );
      assert.deepEqual(
        await store.findDelivery('d-1'),
        deliveryOf('d-1', 10, {
          status: 'failed',
          attempt: 1,
          lastStatus: 500,
          lastError: 'boom',
          createdAt: iso(0),
        }),
      );
      await store.claimDue({ now: at(10), limit: 1, owner: 'p1', until: at(70) });
      await store.finishTry(
        'd-1',
        'p1',
        { status: 'succeeded', attempt: 2, lastStatus: 200, doneAt: iso(11) },
        { ...attemptOf('d-1', 2, 10), status: 200 },
      );
      const done = await store.findDelivery('d-1');
      assert.equal(done?.status, 'succeeded');
      assert.equal(done.nextAt, undefined);
      assert.equal(done.lastError, undefined);
      assert.equal(done.doneAt, iso(11));
      assert.deepEqual(
        (await store.listAttempts('d-1')).map((a) => [a.attempt, a.status]),
        [
          [1, 500],
          [2, 200],
        ],
      );
    });

    test('[webhook-t32] lists deliveries by filter, the latest first, with the total', async () => {
      const store = await create();
      await store.addMessage(messageOf('msg-1'), [
        deliveryOf('d-1', 1),
        deliveryOf('d-2', 2, { endpointId: 'ep-2' }),
        deliveryOf('d-3', 3, { status: 'dead', doneAt: iso(3) }),
      ]);
      await store.addMessage(messageOf('msg-2', { owner: 'org-2' }), [
        deliveryOf('d-4', 4, { messageId: 'msg-2', owner: 'org-2', endpointId: 'ep-9' }),
      ]);
      const all = await store.listDeliveries({ owner: 'org-1' }, { limit: 2, offset: 0 });
      assert.deepEqual(
        all.items.map((d) => d.id),
        ['d-3', 'd-2'],
      );
      assert.equal(all.total, 3);
      const byEndpoint = await store.listDeliveries(
        { endpointId: 'ep-1' },
        { limit: 10, offset: 0 },
      );
      assert.deepEqual(
        byEndpoint.items.map((d) => d.id),
        ['d-3', 'd-1'],
      );
      const dead = await store.listDeliveries(
        { messageId: 'msg-1', status: 'dead' },
        { limit: 10, offset: 0 },
      );
      assert.deepEqual(
        dead.items.map((d) => d.id),
        ['d-3'],
      );
    });

    test('[webhook-t33] prunes the attempts made before a time and gives how many', async () => {
      const store = await create();
      await store.addMessage(messageOf('msg-1'), [deliveryOf('d-1', 0)]);
      for (const [attempt, seconds] of [
        [1, 0],
        [2, 100],
        [3, 200],
      ] as const) {
        await store.claimDue({ now: at(seconds), limit: 1, owner: 'p1', until: at(seconds + 60) });
        await store.finishTry(
          'd-1',
          'p1',
          { status: 'failed', attempt, nextAt: iso(seconds + 100) },
          attemptOf('d-1', attempt, seconds),
        );
      }
      assert.equal(await store.pruneAttempts(at(150)), 2);
      assert.deepEqual(
        (await store.listAttempts('d-1')).map((a) => a.attempt),
        [3],
      );
      assert.equal(await store.pruneAttempts(at(150)), 0);
    });

    test('[webhook-t199] prunes the done deliveries and the messages none is left of; a waiting delivery keeps its message', async () => {
      const store = await create();
      const done = (id: string, messageId: string, seconds: number): WebhookDeliveryRecord => {
        const delivery: { nextAt?: string } & WebhookDeliveryRecord = deliveryOf(id, 0, {
          messageId,
          status: 'succeeded',
          doneAt: iso(seconds),
        });
        delete delivery.nextAt;
        return delivery;
      };
      // The oldest one waits, so it must not stop the ones after it.
      await store.addMessage(messageOf('msg-1'), [
        done('d-1', 'msg-1', 10),
        deliveryOf('d-2', 900),
      ]);
      await store.addMessage(messageOf('msg-2', { createdAt: iso(1) }), [done('d-3', 'msg-2', 20)]);
      await store.addMessage(messageOf('msg-3', { createdAt: iso(2) }), []);
      await store.addMessage(messageOf('msg-4', { createdAt: iso(3) }), [
        done('d-4', 'msg-4', 200),
      ]);
      await store.addMessage(messageOf('msg-5', { createdAt: iso(300) }), []);
      assert.equal(await store.pruneMessages(at(150), 1), 1);
      assert.equal(await store.pruneMessages(at(150), 10), 1);
      assert.equal(await store.pruneMessages(at(150), 10), 0);
      const left: string[] = [];
      for (const id of ['msg-1', 'msg-2', 'msg-3', 'msg-4', 'msg-5']) {
        if ((await store.findMessage(id)) !== undefined) {
          left.push(id);
        }
      }
      assert.deepEqual(left, ['msg-1', 'msg-4', 'msg-5']);
      const kept = await store.listDeliveries({ owner: 'org-1' }, { limit: 10, offset: 0 });
      assert.deepEqual(kept.items.map((d) => d.id).sort(), ['d-2', 'd-4']);
      assert.equal((await store.findDelivery('d-4'))?.doneAt, iso(200));
    });
  });
}
