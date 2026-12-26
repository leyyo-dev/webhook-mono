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
🟩 records
🟩 store
🟩 experimental

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental, no stability promise yet.

# @leyyo/webhook-records

The store of `@leyyo/webhook` on the system records of `@leyyo/record`: endpoints,
messages, deliveries and attempts in four collections of one record store, so webhooks run on every
database the record stores run on (PostgreSQL, MySQL, SQL Server, Oracle, MongoDB, Couchbase,
Cosmos DB, Firestore, DynamoDB) without a driver of their own.

```bash
npm install @leyyo/webhook @leyyo/webhook-records @leyyo/record
```

```ts
import { WebhookRecords } from '@leyyo/webhook-records';

WebhookRecords.create().configure({ store: 'main' }).attach(); // the record store, by name
```

`WebhookRecords.create(name = 'main')` starts the setup, `configure(options)` names the record
store (once: a second call is `leyyo.webhook.records.configured`), and `attach()` builds the store
and hands it to `webhooks.attach(name, store)` (without `configure` it is
`leyyo.webhook.records.not-configured`); webhooks run on `main` (webhook-t168).

## Schema

The four collections and their indexes are in two schema steps of `@leyyo/core`, and making them
twice is harmless (`ensure()` leaves what exists):

- **`records.webhook.{store}`** (`records.webhook.main` for the store `main`), which
  `RecordCollection.define` of `@leyyo/record` registers when the store is made;
- **`webhook`**, the step of `@leyyo/webhook`: `store.applySchema()`.

Deploy with plain `leyyo run core.schema` (a deploy Job or an init container): it runs every step,
`--dry-run` prints the plan. To run only this store's, name its records step,
`--step records.webhook.main`: the step `webhook` works on the store `webhooks` has, which a
`leyyo run` that never attached one does not. At the start (`webhooks.start()`, when the
application gets ready):

- **In development and test** (`WEBHOOK_SCHEMA_ON_START`, else `SCHEMA_ON_START`, else on in
  `development` and `test` only) `webhooks.start()` runs `applySchema()` and `open()` makes the
  collections before its check; `WEBHOOK_SCHEMA_ON_START=false` keeps both from making them
  (webhook-t158).
- **In staging and production** `open()` checks that the collections and their indexes exist and
  stops the start with the developer error `leyyo.record.missing-collection` until the
  schema step has run, instead of failing at the first delivery.

`store.applySchema()` makes them at once, for a script of your own.

## What it keeps

The namespace `webhook` of the record layer; the prefix is `RECORD_TABLE_PREFIX` of
`@leyyo/record`, `leyyo_` by default.

| Collection                 | Key                           | Indexes                                                                               |
| -------------------------- | ----------------------------- | ------------------------------------------------------------------------------------- |
| `leyyo_webhook_endpoints`  | the id                        | `owner` (owner, createdAt, id)                                                        |
| `leyyo_webhook_messages`   | the id                        |                                                                                       |
| `leyyo_webhook_deliveries` | the id                        | `due` (dueAt); `owner`, `endpoint`, `status` (… createdAt, id); `message` (messageId) |
| `leyyo_webhook_attempts`   | `{deliveryId}:{attempt}:{at}` | `delivery` (deliveryId, attempt); `at` (atMs)                                         |

| `WebhookStore`                    | On the records                                                                                                                                                         |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `open()`                          | `start()` of each collection: finds the record store; checks the clock, `claimDue` and `expire`; makes the collections in development and test; checks that they exist |
| `now()`                           | `now()` of the record layer, the store's clock; the sender's rounds take their time from it                                                                            |
| `addEndpoint`, `addDelivery`      | `insertIfAbsent` of the record; a taken id is a `RecordConflictError`                                                                                                  |
| `updateEndpoint`, `postpone`      | `update` at the revision read; a write that lost a race reads again (five times at most)                                                                               |
| `removeEndpoint`                  | `remove` at the revision read                                                                                                                                          |
| `addMessage`                      | `insertIfAbsent` of the message marked `isWriting`, of each delivery, then `update` clearing the mark                                                                  |
| `claimDue`                        | the claim of the record layer at the round's time: native `SKIP LOCKED` where the store has it, else by revision                                                       |
| `finishTry`                       | `update` at the revision while the pod holds the claim, then `insertIfAbsent` of the attempt                                                                           |
| `listEndpoints`, `listDeliveries` | a query on the indexes with `offset`, and its count                                                                                                                    |
| `pruneAttempts`                   | `expire` of the record layer on `atMs`: one `DELETE` where the store has it, else a sweep by revision                                                                  |
| `pruneMessages`                   | `expire` of the done deliveries on `doneMs`, then `remove` of each older message that no delivery names                                                                |

## How it works

- A delivery carries `dueAt`, its `nextAt` in milliseconds while it may be claimed (`pending`,
  `failed`), nothing once it succeeded or died; and while it is claimed `claimedBy` (the pod, the
  claim's token) and `claimUntil` (the end of the lease in milliseconds), given back to callers as
  `claimedUntil`. The claim of the record layer takes the due ones whose claim is missing or ran
  out, the earliest first, atomically: two pods never hold the same delivery at once (webhook-t156).
  A pod that dies leaves its deliveries to be claimed again when the lease (`leaseMs`) runs out.
- Times come from the store's clock: the sender's rounds run at `now()` of the store, so the due
  times, the leases and the cutoff of the attempts are compared with one clock on every pod.
- A message is written before its deliveries, marked `isWriting`, and the mark is cleared once
  they are all written; `findMessage` does not see a marked message. No family needs a
  transaction for it. A running sender that claims a delivery whose message it cannot find puts it
  back (5 s) while the delivery is younger than five minutes, by its `createdAt`; only after that
  it dies with `message-removed`. The message's insert decides between two emits with a key: the
  one that lost writes no delivery, so a keyed emit run twice delivers once (webhook-t137,
  webhook-t140). When the process stops halfway, the keyed emit run again finds the mark, writes
  the missing deliveries (their ids derive from the message and the endpoint, so none is written
  twice) and clears it (webhook-t138, webhook-t141). An emit without a key that stops halfway
  leaves a marked message nobody sees; its deliveries die after the five minutes (see
  `limits.md`).
- The write of a try changes the delivery first and adds its attempt after; an attempt lost in
  between is only missing from the log. **Behaviour change (2026-12-25):** the same when writing the
  attempt fails: a warning, and the endpoint's health and the `deliveryDead` hook follow as usual
  (webhook-t196).
- The lists page with the record layer's `find` (`offset`, ordered by `createdAt` and the id, both
  in the indexes) and take their total from its `count`; `endpointsOf` and `listAttempts` read every
  page. The claim and the prune pass the sender's time to the layer (`claimDue({ now })`,
  `expire({ field: 'atMs', now })`), so the store never reads the record store's collection itself
  (webhook-t162). A write the database stops as a deadlock is run again by the layer.

## Options

The options of `configure`:

| Option           | Default | What                                                                                   |
| ---------------- | ------- | -------------------------------------------------------------------------------------- |
| `store`          | `main`  | the record store the records live in, by name; the store's `name` is `records:{store}` |
| `clockRefreshMs` | `10000` | how long the offset to the store's clock is used; `0` reads it every time              |

Developer errors are those of `@leyyo/record`:
`leyyo.record.store.not-found`, `leyyo.record.store.no-capability` (ClickHouse has no claims,
expiry or clock), `leyyo.record.invalid-name`.

## Tests

`webhookStoreSuite` of `@leyyo/webhook-testing` runs on the memory record store always, and on
PostgreSQL, MySQL, SQL Server, Oracle, MongoDB and Couchbase when their keys are set, each run in a schema, database or
scope of its own: the containers `ly-postgres` (PostgreSQL 16), `ly-mysql` (MySQL 8.4), `ly-mssql` (SQL Server
2025), `ly-oracle` (Oracle Database 23ai Free), `ly-mongo` (MongoDB 8) and `ly-couchbase`
(Couchbase Server 8) of leyyo/docker-compose (`test-containers/compose.yaml`;
`test-containers/README.md` gives their ports and env values), whose keys are: `SQL_POSTGRES_HOST`, `_PORT`, `_DATABASE`, `_USER`,
`_PASSWORD`; `SQL_MYSQL_HOST`, `_PORT`, `_DATABASE`, `_USER`, `_PASSWORD`; the same five of
`SQL_MSSQL_` and `SQL_ORACLE_` (Oracle with `SQL_ORACLE_USER=system`, which makes a user per run);
`DOCUMENT_MONGODB_URL`,
`_DATABASE`; `DOCUMENT_COUCHBASE_URL`, `_USERNAME`, `_PASSWORD`, `_BUCKET`.

Not yet run here: Cosmos DB, Firestore and DynamoDB, until an account is at hand. The store relies on the record layer for them.
