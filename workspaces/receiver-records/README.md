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

                                     ░██

░██░████░███████  ░███████  ░███████ ░██░██    ░██ ░███████ ░██░████
░███   ░██    ░██░██    ░██░██    ░██░██░██    ░██░██    ░██░███
░██    ░█████████░██       ░█████████░██ ░██  ░██ ░█████████░██
░██    ░██       ░██    ░██░██       ░██  ░██░██  ░██       ░██
░██     ░███████  ░███████  ░███████ ░██   ░███    ░███████ ░██

                                                   ░██
                                                   ░██
░██░████░███████  ░███████  ░███████ ░██░████░████████ ░███████
░███   ░██    ░██░██    ░██░██    ░██░███   ░██    ░██░██
░██    ░█████████░██       ░██    ░██░██    ░██    ░██ ░███████
░██    ░██       ░██    ░██░██    ░██░██    ░██   ░███       ░██
░██     ░███████  ░███████  ░███████ ░██     ░█████░██ ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 webhook
🟩 receiver
🟩 records
🟩 idempotency
🟩 experimental

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental, no stability promise yet.

# @leyyo/webhook-receiver-records

The durable store of webhook ids of `@leyyo/webhook-receiver` on the system records of
`@leyyo/record`: `@VerifyWebhook` runs a message once across every pod, on every database the
record stores run on (PostgreSQL, MySQL, SQL Server, Oracle, MongoDB, Couchbase, Cosmos DB,
Firestore, DynamoDB), without a driver of its own.

```bash
npm install @leyyo/webhook-receiver @leyyo/webhook-receiver-records @leyyo/record
```

```ts
import { WebhookReceiverRecords } from '@leyyo/webhook-receiver-records';

WebhookReceiverRecords.create().configure({ store: 'main' }).attach(); // the record store, by name
```

`WebhookReceiverRecords.create(name = 'main')` starts the setup, `configure(options)` names the
record store (once: a second call is `leyyo.webhook.receiver.records.configured`), and `attach()`
builds the store and hands it to `webhookReceivers.attach(name, store)` of
`@leyyo/webhook-receiver` (without `configure` it is
`leyyo.webhook.receiver.records.not-configured`). A route names the store with `ids` of
`@VerifyWebhook`, `main` by default; `WebhookReceiverHost` opens it in the start (webhook-t173).

## What it keeps

The collection `webhook.receiver_ids` (`leyyo_webhook_receiver_ids`; the prefix is
`RECORD_TABLE_PREFIX` of `@leyyo/record`, `leyyo_` by default), one record per signed key:
`state` (`running` or `done`) and `expiresAt`, the TTL in milliseconds by the store's clock.

| `WebhookIdStore`           | On the records                                                                                                    |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `open()`                   | `start()` of the collection: finds the record store, checks the clock and `expire`, the table                     |
| `claim(key, ttlMs, token)` | `insertIfAbsent` of a `running` record with its `token`: an ended one is removed first; of two calls one inserts  |
| `complete(key, keepMs)`    | `upsert` of a `done` record kept for `keepMs`                                                                     |
| `release(key, token)`      | `remove` at its revision, only while the record still has that `token`; an id already gone is free (webhook-t190) |
| `stop()`                   | stops the removal of the ended ids                                                                                |

- An ended id reads as absent at once; the opened store removes the ended ones every
  `expireEveryMs` (`expire()` of the record layer) (webhook-t171, webhook-t172).
- **Outside the caller's transaction.** The ids are read and written on a connection of their own
  (`shouldJoinTransaction: false` of `@leyyo/record`), also inside `@Transactional`: other pods see an id
  at once, and a rollback of the handler forgets none
  (webhook-t197, webhook-t198). The connection pool therefore needs more connections than transactions open
  at once. On SQLite, with its one connection, they stay in the transaction. It needs
  `@leyyo/record-sql` 0.1.15 or later beside the driver; with an older one they still join the
  transaction, without an error.

  **Behaviour change (2026-12-25):** on a SQL store they joined the caller's transaction and were
  undone with it.

- The table is made by the step `records.webhook.{store}` of `leyyo run core.schema`; in
  development and test the start makes it. In staging and production the start stops with
  `leyyo.record.missing-collection` until the step has run.

## Options

The options of `configure`:

| Option           | Default  | What                                                                                            |
| ---------------- | -------- | ----------------------------------------------------------------------------------------------- |
| `store`          | `main`   | the record store the ids live in, by name; the store's `name` is `records:{store}`              |
| `expireEveryMs`  | `600000` | how often the ended ids are removed; below 1 is `leyyo.webhook.receiver.records.invalid-number` |
| `clockRefreshMs` | `10000`  | how long the offset to the store's clock is used; `0` reads it every time                       |

The other developer errors are those of `@leyyo/record`: `leyyo.record.store.not-found`,
`leyyo.record.store.no-capability`, `leyyo.record.invalid-name` (webhook-t174).
