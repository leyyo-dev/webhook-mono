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

       ░██                                                                   ░██
       ░██                                                                   ░██
 ░████████ ░███████  ░███████ ░██    ░██░█████████████  ░███████ ░████████░████████
░██    ░██░██    ░██░██    ░██░██    ░██░██   ░██   ░██░██    ░██░██    ░██  ░██
░██    ░██░██    ░██░██       ░██    ░██░██   ░██   ░██░█████████░██    ░██  ░██
░██   ░███░██    ░██░██    ░██░██   ░███░██   ░██   ░██░██       ░██    ░██  ░██
 ░█████░██ ░███████  ░███████  ░█████░██░██   ░██   ░██ ░███████ ░██    ░██   ░████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 webhook
🟩 document
🟩 database
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/webhook-document

The store of `@leyyo/webhook` on a store of `@leyyo/document` (Couchbase, MongoDB, Cosmos DB,
DynamoDB, Firestore): endpoints, messages, deliveries and attempts in four collections, one
document each.

## Setup

```ts
import { webhooks } from '@leyyo/webhook';
import { documentWebhookStore } from '@leyyo/webhook-document';

webhooks.use(documentWebhookStore('main')); // a name in documents, a token, or the store itself
webhooks.use(documentWebhookStore('main', { prefix: 'hooks' })); // hooks_endpoints, ...
```

The collections and indexes are made by the schema step `webhook` (`leyyo run core.schema`, or at
the start where `WEBHOOK_SCHEMA_ON_START` / `SCHEMA_ON_START` says so);
`{ shouldCreateCollections: true }` makes them whenever the store opens.

| Collection            | Key                           | Indexes                                                         |
| --------------------- | ----------------------------- | --------------------------------------------------------------- |
| `{prefix}_endpoints`  | the id                        | owner, createdAt                                                |
| `{prefix}_messages`   | the id                        |                                                                 |
| `{prefix}_deliveries` | the id                        | availableAt; owner, createdAt; endpointId, createdAt; messageId |
| `{prefix}_attempts`   | `{deliveryId}:{attempt}:{at}` | deliveryId; at                                                  |

## How it works

- A delivery carries `availableAt`: its `nextAt` while it waits, the end of its claim while it is
  claimed, nothing once it succeeded or died. One condition and one index find the due ones.
- A claim and every change of a delivery or an endpoint read it and replace it guarded by its CAS;
  a write that lost a race reads again, so two pods never take the same delivery. A delivery a
  claim loses to another pod is skipped and the batch is filled with the next ones (three reads at
  most).
- A message is written before its deliveries, marked `isWriting`, and the mark is cleared once
  they are all written; `findMessage` does not see a marked message. A running sender that claims
  a delivery whose message it cannot find puts it back (5 s) while the delivery is younger than
  five minutes, by its `createdAt`; only after that it dies with `message-removed`. The message's
  insert decides between two emits with a key: the one that lost writes no delivery, so a keyed
  emit run twice delivers once. When the process stops halfway, the keyed emit run again finds the
  mark, writes the missing deliveries (their ids derive from the message and the endpoint, so
  none is written twice) and clears it. An emit without a key that stops halfway leaves a marked
  message nobody sees; its deliveries die after the five minutes.
- The write of a try changes the delivery first and adds its attempt after; an attempt lost in
  between is only missing from the log.

## Tests

`webhookStoreSuite` of `@leyyo/webhook-testing` runs on the memory store of `@leyyo/document`
always, and on MongoDB, Couchbase, Firestore, DynamoDB and Cosmos DB when their variables are set
(`DOCUMENT_MONGODB_URL`, `DOCUMENT_COUCHBASE_URL`, `FIRESTORE_EMULATOR_HOST`,
`DOCUMENT_DYNAMODB_ENDPOINT`, `DOCUMENT_COSMOS_ENDPOINT`, with the other keys of the leyyo
catalog, `test-containers/README.md` of leyyo/docker-compose; Couchbase over
`couchbase://127.0.0.1:41210?network=external`). On Cosmos DB every collection lives in the store's one container; the emulator was run,
an account not yet: a real account serves a sort by two keys only from a composite index of the
container, which the emulator does not ask for.
