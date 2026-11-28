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

Receives webhooks on routes of `@leyyo/server`: `@VerifyWebhook` checks the signature of a call
over its raw body before anything else reads it, and runs each message once. It knows the
[Standard Webhooks](https://www.standardwebhooks.com) spec (Svix, Resend, Clerk, `@leyyo/webhook`)
and the schemes of Stripe, GitHub, Slack, Shopify and Upstash QStash, through `webhookSchemes` of
`@leyyo/webhook-signature`.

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
  checks and the input pipeline: a forged or changed call never reaches the handler. It answers
  401 with the errors of `@leyyo/webhook-signature`: `WebhookHeaderAbsentError`,
  `WebhookTimestampStaleError`, `WebhookSignatureInvalidError`. A call without raw bytes (not over
  HTTP, or multipart) is refused the same way.
- `secrets` is a list, or a function read on every call, so a secret from config changes without a
  restart. Give two during a rotation; any of them may match.
- It is the route's security (tags `security` and `secures-itself`): the route needs no other, and
  an application without a security provider gets no `leyyo.core.security.none` for it
  (`@leyyo/core` 2.0.102 or later). On an application that
  secures every route, put `@Public()` of `@leyyo/security` next to it.
- The route returns nothing (`@Output('undefined')`): a repeat of a handled message answers
  without a body.

## Options

| Option        | Default                          | Meaning                                                                                                                                         |
| ------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `scheme`      | `'standard'`                     | `standard`, `stripe`, `github`, `slack`, `shopify` or `qstash`                                                                                  |
| `secrets`     | required                         | a list, or a function that reads them                                                                                                           |
| `endpointId`  |                                  | the endpoint id of `standard` with a public key (`v2a`)                                                                                         |
| `toleranceMs` | `300000` (5 minutes)             | how far a signed timestamp may be from now (`standard`, `stripe`, `slack`; the `exp` and `nbf` of `qstash`)                                     |
| `url`         |                                  | the public address QStash calls, a text or a function read on every call; the `sub` claim of `qstash` must equal it (not checked when left out) |
| `ids`         | a memory store of the pod        | where handled ids are kept; `false` runs every call                                                                                             |
| `keepMs`      | `WEBHOOK_KEEP_MS` (24 hours)     | how long a handled id is kept                                                                                                                   |
| `runningMs`   | `WEBHOOK_RUNNING_MS` (5 minutes) | how long a running call holds its id; a repeat after it runs again                                                                              |

Options without `secrets` are a developer error, `leyyo.webhook.receiver.no-secrets`; another
scheme is `leyyo.webhook.receiver.unknown-scheme`. Both stop the start, where the decorator is
written.

## Once per message

With an id in the call (`webhook-id`, `X-GitHub-Delivery`, `X-Shopify-Webhook-Id`) a message runs
once:

| The id is        | The call                                                                 |
| ---------------- | ------------------------------------------------------------------------ |
| new              | is claimed (`runningMs` at most), runs, and is kept as done for `keepMs` |
| done             | answers without running the handler, so the sender stops retrying        |
| running          | answers 409 `WebhookInProgressError`, so the sender tries again later    |
| failed last time | the failed handler freed it: the next try of the sender runs it          |

- The key is the scheme, the path of the call and the id, so routes do not share ids.
- The memory store (`memoryWebhookIdStore()`) serves one pod and keeps at most 100,000 ids. With
  several pods give a shared `WebhookIdStore` (`claim`, `complete`, `release`) on Redis or a table;
  its `claim` must be atomic.
- Stripe carries the id in the body (`id` of the event) and Slack none: their handlers dedupe by
  the event themselves, or set `ids: false`.

## Errors

| Error                    | Status | When                                    |
| ------------------------ | ------ | --------------------------------------- |
| `WebhookInProgressError` | 409    | the same message is still being handled |

FQNs start with `leyyo.webhook.receiver.`; the decorator is `leyyo.webhook.receiver.VerifyWebhook`.
