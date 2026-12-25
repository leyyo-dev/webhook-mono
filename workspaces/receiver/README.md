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
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 webhook
🟩 receiver
🟩 signature
🟩 idempotency
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/webhook-receiver

Receives webhooks on routes of `@leyyo/server`: `@VerifyWebhook` checks the signature of a call over
its raw body before anything else reads it, and runs each message once within 24 hours
(webhook-t122, webhook-t123). It knows the [Standard Webhooks](https://www.standardwebhooks.com)
spec (Svix, Resend, Clerk, `@leyyo/webhook`) and the schemes of Stripe, GitHub, Slack, Shopify and
Upstash QStash, through `webhookSchemes` of `@leyyo/webhook-signature`.

## Install

```bash
npm install @leyyo/webhook-receiver @leyyo/webhook-signature @leyyo/server @leyyo/core
```

`@leyyo/core`, `@leyyo/server` and `@leyyo/webhook-signature` are peer dependencies.

## Use

```ts
import { Input, Output } from '@leyyo/core';
import { HttpApi, Post, Status } from '@leyyo/common-http';
import { Controller } from '@leyyo/server';
import { VerifyWebhook } from '@leyyo/webhook-receiver';

@HttpApi('/hooks')
class HooksApi {
  @Post('/github')
  @VerifyWebhook({ scheme: 'github', secrets: () => [config.get(HooksConfig).githubSecret] })
  @Input(PushEventDto)
  @Output('undefined')
  @Status(204)
  github(input: PushEventDto): Promise<void> {
    return contract(input);
  }
}
```

- The signature is checked over `HttpRequest.rawBody`, the bytes as they came, before the other
  checks and the input pipeline: a forged or changed call never reaches the handler (webhook-t121).
  It answers 401 with the errors of `@leyyo/webhook-signature`: `WebhookHeaderAbsentError`,
  `WebhookTimestampStaleError`, `WebhookSignatureInvalidError`. A call without raw bytes (not over
  HTTP, or multipart) is refused the same way.
- `secrets` is a list, or a function read on every call, so a secret from config changes without a
  restart. Give two during a rotation; any of them may match.
- It is the route's security (tags `security` and `secures-itself`): the signature authenticates
  the sender of the call, and the route has no user. The route needs no other security, and an
  application without a security provider gets no `leyyo.core.security.none` for it
  (`@leyyo/core` 2.0.102 or later).
- With `@leyyo/security`: the route starts as it is, with or without `@Public()`
  (a `@leyyo/security` later than 2.0.48; up to 2.0.48 the start stopped with
  `leyyo.security.auth.no-authentication` either way). On an application that authenticates every
  route (`pipeline.use(registry.get(Authenticate))`, or `@Authenticate()` on the controller), put
  `@Public()` of `@leyyo/security` next to it: it drops the `@Authenticate` of the application and
  the controller, never `@VerifyWebhook`, so the signature is still checked. Without `@Public()`
  there, the route asks for a user too, and the sender, which only signs, gets 401.

  ```ts
  @Post('/github')
  @Public()
  @VerifyWebhook({ scheme: 'github', secrets: () => [config.get(HooksConfig).githubSecret] })
  @Input(PushEventDto)
  @Output('undefined')
  @Status(204)
  github(input: PushEventDto): void {}
  ```

  With `@VerifyWebhook(...)` on the controller (every route of it takes the same sender),
  `@Public()` goes on the controller or on a method, with the same result: the rule on the
  controller stays under a method's `@Public()` (`@leyyo/core` 2.0.277 or later; before, the
  method's `@Public()` dropped it and that route was open). Only the user is not asked for; a call
  without a right signature is still 401. `@Skip(VerifyWebhook)` is refused at start, so a route
  that must be open goes into another controller.

- The route returns nothing (`@Output('undefined')`): a repeat of a handled message answers
  without a body.
- It promises a 24-hour dedupe (`keepMs`), not a replay guard: **handlers must be idempotent.**
  GitHub and Shopify sign no timestamp, so the same captured call passes the signature again after
  `keepMs`, and a sender that never got the answer may send a message again under a new key.

## Options

| Option        | Default                          | Meaning                                                                                                                                         |
| ------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `scheme`      | `'standard'`                     | `standard`, `stripe`, `github`, `slack`, `shopify` or `qstash`                                                                                  |
| `secrets`     | required                         | a list, or a function that reads them                                                                                                           |
| `endpointId`  |                                  | the endpoint id of `standard` with a public key (`v2a`)                                                                                         |
| `toleranceMs` | `300000` (5 minutes)             | how far a signed timestamp may be from now (`standard`, `stripe`, `slack`; the `exp` and `nbf` of `qstash`)                                     |
| `url`         |                                  | the public address QStash calls, a text or a function read on every call; the `sub` claim of `qstash` must equal it (not checked when left out) |
| `ids`         | `'main'`                         | the name of the store of `webhookReceivers` the handled ids are kept in; `false` runs every call                                                |
| `keepMs`      | `WEBHOOK_KEEP_MS` (24 hours)     | how long a handled id is kept                                                                                                                   |
| `runningMs`   | `WEBHOOK_RUNNING_MS` (5 minutes) | how long a running call holds its id; a repeat after it runs again                                                                              |

Options without `secrets` are a developer error, `leyyo.webhook.receiver.no-secrets`; another
scheme is `leyyo.webhook.receiver.unknown-scheme`. Both stop the start, where the decorator is
written.

## Once per message (a 24-hour dedupe)

A message runs once within `keepMs`, by a key the signature fixes (`key` of
`webhookSchemes.verify`), never by an unsigned header: a replay with a changed id header is the
same message (webhook-t144, webhook-t145, webhook-t146, webhook-t150).

| Scheme     | Key                                   | Kept                                                       |
| ---------- | ------------------------------------- | ---------------------------------------------------------- |
| `standard` | `webhook-id` (signed)                 | `keepMs`                                                   |
| `github`   | the SHA-256 of the verified signature | `keepMs`                                                   |
| `shopify`  | the SHA-256 of the verified signature | `keepMs`                                                   |
| `stripe`   | the SHA-256 of the verified signature | until its timestamp leaves `toleranceMs`, at most `keepMs` |
| `slack`    | the SHA-256 of the verified signature | until its timestamp leaves `toleranceMs`, at most `keepMs` |
| `qstash`   | the `jti` claim of the verified token | until its `exp` (plus `toleranceMs`), at most `keepMs`     |

| The key is       | The call                                                                 |
| ---------------- | ------------------------------------------------------------------------ |
| new              | is claimed (`runningMs` at most), runs, and is kept as done for `keepMs` |
| done             | answers without running the handler, so the sender stops retrying        |
| running          | answers 409 `WebhookInProgressError`, so the sender tries again later    |
| failed last time | the failed handler freed it: the next try of the sender runs it          |

- It is a dedupe, not a replay guard; handlers must be idempotent. GitHub and Shopify sign the body
  alone, with no timestamp: the same call passes again once `keepMs` is over, and two deliveries of
  the same body count as one within it. Stripe and Slack sign a timestamp, so each of their tries is
  its own key (their handlers dedupe by the event id in the body); a replay within `toleranceMs`
  runs once (webhook-t161). QStash signs a new token on each retry, so a retry after an answer it
  never got runs again (webhook-t147).
- The key is the scheme and the signed value, without the path: the same delivery on two routes
  that share a store runs once (webhook-t148).
- **Behaviour change (2026-12-25):** when the store cannot mark a handled message done, the call
  still answers its result with a warning in the log, no longer 500: the sender does not send it
  again (webhook-t187). When it cannot free the id of a failed handler, the error is the handler's,
  no longer the store's, and the id is free once `runningMs` is over (webhook-t188). A call that
  outlasted `runningMs` no longer frees the id of the call that took it over, nor of a message
  handled meanwhile: `claim` and `release` of a store take a `token` as their last argument; a
  store of your own that ignores it works as before (webhook-t189, webhook-t190).
- The ids live in a store of `webhookReceivers`, named by `ids` (`main` by default); `ids: false`
  runs every call. See "Stores of ids" below.

## Stores of ids

The stores are attached by name (`docs/stores.md` of leyyo/common-mono):

```ts
import { WebhookReceiverRecords } from '@leyyo/webhook-receiver-records';

WebhookReceiverRecords.create().configure({ store: 'main' }).attach(); // shared by every pod
```

- `WebhookReceiverRecords` of `@leyyo/webhook-receiver-records` keeps the ids on the system
  records of `@leyyo/record`, on any record store: one store for every pod, so a message runs once
  across them. A store of your own (`WebhookIdStore`: `name`, `claim`, `complete`, `release`, and
  `open` and `stop` when it needs them; `claim` must be atomic) goes to
  `webhookReceivers.attach(name, store)`. `webhookReceivers.get(name?)` answers a store,
  `webhookReceivers.find(name?)` without making one.
- `webhookReceivers.attachMemory(name?, { memory: { reason } }?)` keeps the ids of one pod
  (`memoryWebhookIdStore()`, at most 100,000 keys, the oldest dropped first): with several pods a
  message may run once per pod. Without an attached `main`, a route on it makes one so.
- `WebhookReceiverHost` opens the stores with the checks of the start (`@OnVerify`, before any port
  opens) and checks the names the routes use: an unknown one is `leyyo.webhook.receiver.unknown`.
  A memory store is a developer warning in `development` and `test`
  (`leyyo.webhook.receiver.memory`); elsewhere it stops the start
  (`leyyo.webhook.receiver.memory-refused`) unless a reason is given: `memory: { reason }` or
  `WEBHOOK_RECEIVER_MEMORY_REASON` (webhook-t169, webhook-t170). The check runs after every
  `@OnReady` hook, as a ready hook may still attach the store; so a ready hook that fails first
  (a server not reached) stops the start before it. Attach the stores in the setup, or give the
  reason, before the first deploy outside `development` and `test`. In a process that never
  starts the host, the first call that asks for a memory store (`webhookReceivers.get(name)`, as a
  route does) checks it instead (webhook-t179); either way a store is checked and logged once.
- A taken name is `leyyo.webhook.receiver.name-taken`, a name that is not kebab-case
  `leyyo.webhook.receiver.invalid-name`, an `ids` that is no name
  `leyyo.webhook.receiver.invalid-ids`.

## Errors

| Error                    | Status | When                                    |
| ------------------------ | ------ | --------------------------------------- |
| `WebhookInProgressError` | 409    | the same message is still being handled |

FQNs start with `leyyo.webhook.receiver.`; the decorator is `leyyo.webhook.receiver.VerifyWebhook`.
