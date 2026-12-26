<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
                           ░██       ░██                           ░██
                           ░██       ░██                           ░██
░██    ░██    ░██ ░███████ ░████████ ░████████  ░███████  ░███████ ░██    ░██
░██    ░██    ░██░██    ░██░██    ░██░██    ░██░██    ░██░██    ░██░██   ░██
 ░██  ░████  ░██ ░█████████░██    ░██░██    ░██░██    ░██░██    ░██░███████
  ░██░██ ░██░██  ░██       ░███   ░██░██    ░██░██    ░██░██    ░██░██   ░██
   ░███   ░███    ░███████ ░██░█████ ░██    ░██ ░███████  ░███████ ░██    ░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 webhook
🟩 delivery
🟩 retry
🟩 standard-webhooks
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/webhook

Webhooks a service sends: its users register endpoints (a URL and the event types they want), the
service emits events, and every endpoint that takes the type gets a signed call
([Standard Webhooks](https://www.standardwebhooks.com), through `@leyyo/webhook-signature`), tried
again on Svix's schedule, paused when it keeps failing, disabled when it is gone, and replayable.
Everything is kept in a store the application attaches, so nothing is lost on a restart and every
delivery is sent by one pod.

## Install

```bash
npm install @leyyo/webhook @leyyo/webhook-signature @leyyo/core @leyyo/http @leyyo/protect
```

All are peer dependencies. The application attaches:

- a store: `WebhookRecords` of `@leyyo/webhook-records`, on any record store of `@leyyo/record`
  (without one, the first call makes a memory store, see "The store" below);
- an HTTP client provider that guards addresses: undici, axios, got or superagent of
  `@leyyo/http-*` (fetch and ky cannot, and the start refuses them);
- `@leyyo/protect`, which keeps the secrets of the endpoints encrypted.

```ts
import { WebhookRecords } from '@leyyo/webhook-records';
import { UndiciProvider } from '@leyyo/http-undici';

UndiciProvider.create().client({ timeoutMs: 15_000 }).attach();
WebhookRecords.create().configure({ store: 'main' }).attach(); // the record store, by name
```

## The store

Webhooks keep their stores by name and run on `main` (`docs/stores.md` of leyyo/common-mono):

- `WebhookRecords.create(name).configure({ store, clockRefreshMs }).attach()` of
  `@leyyo/webhook-records` builds the store and calls `webhooks.attach(name, store)`; a store of
  your own goes there too. `webhooks.get(name?)` answers it, `webhooks.find(name?)` without making
  one. A taken name is `leyyo.webhook.name-taken`, a name that is not kebab-case
  `leyyo.webhook.invalid-name`, another name never attached `leyyo.webhook.unknown`; a setup
  configured twice or attached without `configure` is `leyyo.webhook.records.configured` /
  `.not-configured`.
- `webhooks.attachMemory(name?, { memory: { reason } }?)` keeps the records in the process: one pod,
  lost on restart. Without an attached `main`, the first call that needs it (an endpoint, an emit)
  makes one so, and a started `WebhookHost` starts the sender then. In `development` and `test`
  it is a developer warning (`leyyo.webhook.memory`); elsewhere a memory store is refused at the
  start, and a memory `main` made by a call after the start fails that call
  (`leyyo.webhook.memory-refused`), unless a reason is given: `memory: { reason }` or
  `WEBHOOK_MEMORY_REASON` (webhook-t166, webhook-t167). In a process that never starts its
  webhooks the first call that needs the store checks it instead (webhook-t178); either way a
  store is checked and logged once.

`WebhookHost` starts the sender when the application gets ready and stops it when it drains. The
rounds of the sender's timer are deferred work of `backgroundWork` (`@leyyo/core`), so the stop of
the application waits for a round's last writes (at most a hook's time) before the shutdown hooks
close the store.

## Endpoints

```ts
import { webhookEndpoints } from '@leyyo/webhook';

const { endpoint, secret } = await webhookEndpoints.create({
  owner: orgId, // whoever owns it: a tenant, an app, a user
  url: 'https://example.com/hooks/leyyo',
  types: ['invoices.*'], // a type, <domain>.* or *
});
// show `secret` to the user now: it is never read back

await webhookEndpoints.rotateSecret(endpoint.id); // a new secret; the old one signs too for a day
await webhookEndpoints.pause(endpoint.id, { ms: 3_600_000 }); // or without ms: until resume
await webhookEndpoints.resume(endpoint.id);
await webhookEndpoints.disable(endpoint.id);
await webhookEndpoints.update(endpoint.id, { types: ['*'] });
await webhookEndpoints.list(orgId, { limit: 20, offset: 0 }); // { items, pagination }
```

- The service checks that the caller may act on an endpoint (`endpoint.owner`) before it calls
  these; the package knows no callers.
- A URL is refused (`WebhookUrlInvalidError`, 400, with the origin and a `reason`) when it is not
  `https`, has a user or a password, uses a port below 1024 other than 80 and 443, or points to
  `localhost`, `*.localhost`, `*.local`, `*.internal`, a name without a dot or an IP that is not
  public. `allowHttp` and `allowHosts` of `WebhookSettings` loosen it for development and for
  internal receivers.
- Reads and lists never show a secret (webhook-t51). In the store it is protected by
  `@leyyo/protect` (purpose `leyyo.webhook.endpoint-secret`).

## Emitting

```ts
const { messageId, deliveries } = await webhooks.emit({
  owner: orgId,
  type: 'invoices.invoice-paid', // <domain>.<event-name>, kebab-case, past tense
  data: { invoiceId, amount }, // the receiver sees it as it is
  key: `invoice-paid:${invoiceId}`, // optional: a second emit with it adds nothing
});
```

- A keyed emit run twice, also at the same time on two pods, delivers once: the deliveries of an
  emit have ids derived from the message and the endpoint, and the second emit adds none
  (webhook-t142, webhook-t140). When the first stopped halfway, the second writes the deliveries
  that are missing.

- The body is `{ "type", "timestamp", "data" }`; at most `maxBodyBytes` (256 KiB).
- One delivery is made per endpoint of the owner that takes the type, paused ones too. An endpoint
  created later does not get older messages.
- `emit` does not join a transaction of the caller. A webhook that must leave with a record's change
  is emitted from the record's event (the outbox of `@leyyo/entity`) with a `key` that names the
  change: the outbox delivers at least once, the key makes a repeat add nothing (webhook-t35). Use
  the record's id and its revision (`invoice-paid:${id}:${revision}`); an in-process handler of the
  outbox gets the topic and the data, no event id, while a broker carries one.

## Sending

Every pod may run the sender. Each round claims the due deliveries (a claim holds `leaseMs`) and
sends each as a `POST` with `webhook-id` (the message id, the same on every try), `webhook-timestamp`
and `webhook-signature`, `content-type: application/json` and the `user-agent` of the settings.

| The receiver answers                      | Then                                                                 |
| ----------------------------------------- | -------------------------------------------------------------------- |
| 2xx                                       | `succeeded`; the endpoint's failures are forgotten                   |
| `410 Gone`                                | `dead`, the endpoint is disabled (`disabledReason: 'gone'`)          |
| `429` or `503` with `Retry-After`         | tried again after it, at most twice the wait of the schedule         |
| anything else, no answer, a timeout       | tried again after the next wait of `schedule`; `dead` after the last |
| an address that is not public (the guard) | `dead` at once                                                       |

- The schedule is Svix's: 5 s, 5 min, 30 min, 2 h, 5 h, 10 h, 10 h (8 tries over about a day), each
  wait ±10 %.
- `pauseAfter` (3) dead deliveries in a row pause the endpoint for `pauseMs` (30 min); its
  deliveries wait and are sent when the pause ends. `resume` sends the ones held by a pause at once
  (**behaviour change, 2026-12-25**: they waited for their old date before). A store of your own needs the
  new `releaseHeld(endpointId, now)` and `heldUntil` of a postponed delivery for it. An endpoint that fails for `disableAfterMs`
  (5 days) without a success is disabled (`'failing'`); the waiting deliveries of a disabled or
  removed endpoint die.
- A `Retry-After` is taken as the receiver asked, without jitter, sooner than the schedule too, at
  most twice the wait of the schedule: seconds count from the round, an HTTP date is a time of its
  own, never before the round (webhook-t39, webhook-t109).
- A try that pauses or disables an endpoint stops its next deliveries of the same round: they wait
  or die untried. A call already on its way when that happens finishes.
- **Behaviour change (2026-12-25):** what the owner writes in between wins over the sender: a pause,
  its end or a disable of the sender is written only while the endpoint is as it was read, so a
  `disable`, `pause` or `resume` of the owner is not overwritten (webhook-t192, webhook-t193). Two
  rotations at once keep both new secrets signing (webhook-t195). A store of your own needs the
  third argument of `updateEndpoint(id, patch, only)` for it (webhook-t191); without it the last
  write wins, as before.
- **Behaviour change (2026-12-25):** a round that meets a store error starts no new call, waits for
  the ones on their way, gives the deliveries it did not start back and then fails, so `stop()`
  never returns while a call runs (webhook-t194).
- One endpoint gets at most `perEndpoint` (4) calls at a time from a pod.
- A delivery whose message the store does not give yet is put back (5 s) while it is younger than
  five minutes: a store without transactions (`@leyyo/webhook-records`) writes the message first
  and shows it once its deliveries are written. After that it dies with `message-removed`.
- Delivery is at least once and not in order (webhook-t38, webhook-t47): the receiver drops repeats
  by `webhook-id` and reads `timestamp`, or fetches the current state.
- The attempts of a delivery (status, duration, the first 1 KiB of the answer) are kept for
  `attemptTtlMs` (7 days).
- **Messages and deliveries are removed** `messageTtlMs` (30 days) after a delivery succeeded or
  died; a message goes once none of its deliveries is left. A delivery that still waits is never
  removed, however old, and keeps its message (webhook-t197). A removed message cannot be
  replayed, and a `key` it was emitted with sends again (webhook-t198): raise the setting when a
  key must hold longer. The sender removes them itself, 500 messages a round at most.

```ts
await webhooks.replay(messageId); // to every endpoint that takes it, with the same webhook-id
await webhooks.replay(messageId, { endpointId });
await webhooks.listDeliveries({ endpointId, status: 'dead' }, { limit: 20, offset: 0 });
await webhooks.listAttempts(deliveryId);
```

### A platform cron

On a platform without a long-running process (a function, an edge isolate) set `isTimed: false`.
`WebhookHost` adds the round `leyyo.webhook` to `scheduledRounds` of `@leyyo/core` at bootstrap
(and removes it at shutdown); a Workers `scheduled` handler or the entry of a Kubernetes CronJob
calls only `scheduledRounds.run(...)`, which runs the rounds of every package (the README of
`@leyyo/core`, "Scheduled entry point"):

```ts
export default {
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    if (!config.isLoaded) {
      config.load({ env });
    }
    await lifecycle.startOnce();
    await scheduledRounds.run({
      at: new Date(controller.scheduledTime),
      cron: controller.cron,
      deadline: new Date(Date.now() + 25_000), // within the trigger's time
      waitUntil: ctx.waitUntil.bind(ctx),
    });
  },
};
```

- The round runs `webhooks.tick({ deadline })` only with `isTimed: false`, and only from the start
  of the sender until its drain; with `isTimed: true` (the default) the sender's own timer runs the
  rounds and the round does nothing.
- The claims use the time the round runs, not the planned time of the tick: a delivery due between
  the two is sent now. What comes due after the tick waits for the next one.
- A round without a time of its own (`runDue()`, `tick()`, the timer) runs at the store's clock,
  `WebhookStore.now()` where the store has one (`@leyyo/webhook-records` does), else at the
  process clock, so pods whose clocks differ agree on due times and leases.

## Asymmetric signatures

With `WEBHOOK_SIGNING_KEYS` (`whsk_` keys of `webhookSignature.createKeyPair()`, separated by `;`)
every call carries a `v2a` signature per key next to the `v1` of its endpoint's secret; the
endpoint's id (`ep_...`) is in what it signs. Receivers check it with a public key and the id of
their endpoint, which the service gives them: `webhooks.publicKeys()`, or `GET /public-keys` of
`@leyyo/webhook-http`. A key that cannot be read stops the start. One pair per environment is
enough; rotate by adding the new key, giving out its public key, and removing the old one later.

## Hooks and metrics

```ts
webhooks.hook({
  endpointPaused: (e) => notifyOwner(e.owner, 'paused', e.pausedUntil),
  endpointDisabled: (e) => notifyOwner(e.owner, 'disabled', e.reason),
  deliveryDead: (e) => log.warn('webhook dead', e),
});
```

`webhook_deliveries_total{result}` and `webhook_delivery_duration_seconds`, never the URL or the
owner as a label (webhook-t159).

## Settings

`WebhookSettings` (`leyyo.webhook.WebhookSettings`), changeable while the application runs:

| Setting          | Default         | What it is                                                         |
| ---------------- | --------------- | ------------------------------------------------------------------ |
| `isTimed`        | `true`          | the sender keeps a timer; `false`: a platform cron runs it (above) |
| `intervalMs`     | 1000            | the wait between rounds that found less than a batch               |
| `batchSize`      | 100             | deliveries a round claims                                          |
| `concurrency`    | 10              | deliveries a pod sends at the same time                            |
| `perEndpoint`    | 4               | of them to one endpoint                                            |
| `leaseMs`        | 60000           | how long a claim holds; above `timeoutMs`                          |
| `timeoutMs`      | 15000           | the time limit of a call                                           |
| `schedule`       | Svix's          | the waits after each failed try                                    |
| `jitter`         | 0.1             | the spread of a wait, either way                                   |
| `pauseAfter`     | 3               | dead deliveries in a row before a pause                            |
| `pauseMs`        | 1800000         | how long the pause lasts                                           |
| `disableAfterMs` | 432000000       | failing without a success before the endpoint is disabled          |
| `attemptTtlMs`   | 604800000       | how long attempts are kept                                         |
| `messageTtlMs`   | 2592000000      | how long a message is kept once its deliveries are done            |
| `maxBodyBytes`   | 262144          | the largest body                                                   |
| `rotationMs`     | 86400000        | how long the previous secret still signs                           |
| `userAgent`      | `leyyo-webhook` | the `user-agent` of the calls                                      |
| `allowHttp`      | `false`         | `http` endpoints, for local development                            |
| `allowHosts`     | `[]`            | hosts let through the URL rules and the address guard              |

## In tests

```ts
import { MemoryHttpClientProvider } from '@leyyo/http/testing';
import { memoryWebhookReceiver } from '@leyyo/webhook/testing';

const receiver = memoryWebhookReceiver();
MemoryHttpClientProvider.create().client({ timeoutMs: 1000 }).handle(receiver.handle).attach();
webhooks.attachMemory();

receiver.answer = () => ({ status: 500, headers: {}, body: new Uint8Array() });
await webhooks.runDue(new Date());
receiver.verify(receiver.calls[0], [secret]);
```

A store of another package runs the shared tests: `webhookStoreSuite('records', create)` of
`@leyyo/webhook-testing`; `memoryWebhookStore()` of `@leyyo/webhook/testing` is the memory store
for it.
