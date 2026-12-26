# Design

Designed on 2026-11-26. Built on 2026-11-26: `@leyyo/webhook-signature` (section 3), the address
guard of `@leyyo/http` (`addressGuard`, section 7), `@leyyo/webhook` (sections 4 to 8 and 11;
what changed while it was built is noted where it happened), the stores `@leyyo/webhook-sql`
and `@leyyo/webhook-document` (replaced on 2026-12-02 by `@leyyo/webhook-records`, section 13), and the routes `@leyyo/webhook-http`
with `@leyyo/webhook-types` (section 10; the application declares the controller with its own
security, `WebhookControllers({ ownerOf })`, and the literal lists moved from `@leyyo/webhook` to
the types package, which the base re-exports), and the asymmetric `v2a` signatures (section 3).
Nothing is left in leyyo/common-mono `docs/todo.md`. The decisions of section 12 were taken on 2026-11-26 (the user:
the recommendations as written).

## 1. What it is

Webhooks: HTTP calls a service makes to URLs its users registered, when something happens on its
side ("an invoice was paid"), and the check of such calls when a service receives them.

| Need                                                                  | Where                        |
| --------------------------------------------------------------------- | ---------------------------- |
| Tell outside systems about events, at URLs they registered            | this monorepo (sending)      |
| Check the signature of a webhook a service receives                   | this monorepo (signature)    |
| The route that receives it (raw body, a decorator)                    | leyyo/server-mono, server-37 |
| Events between services of one system                                 | leyyo/broker-mono            |
| A library telling a central application what its instances do (hooks) | `@leyyo/core` hooks          |

Why not the broker: the receivers are outside, speak only HTTP, sign nothing back, are slow or down
for hours, and each of them registers its own URL, events and secret. Why not a job queue: the
deliveries of an endpoint must be listed, replayed and paused together, which a queue cannot query.
Why not leyyo's hooks: they are pulled by a leyyo application and carry metadata only.

## 2. Packages

| Workspace                     | Package                           | Role                                                                                                                                                              |
| ----------------------------- | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspaces/signature`        | `@leyyo/webhook-signature`        | sign and verify by the Standard Webhooks spec, verify the schemes of Stripe, GitHub, Slack and Shopify, the HMAC helpers; light, no store and no HTTP (section 3) |
| `workspaces/receiver`         | `@leyyo/webhook-receiver`         | `@VerifyWebhook` on routes of `@leyyo/server`: the signature over the raw body before anything else, a message run once (section 9)                               |
| `workspaces/base`             | `@leyyo/webhook`                  | endpoints, `emit`, fan-out, the sender (runner), the store contract; a memory store, a memory receiver under `/testing`                                           |
| `workspaces/testing`          | `@leyyo/webhook-testing`          | `webhookStoreSuite`, the shared store tests on Vitest; a dev dependency of tests only                                                                             |
| `workspaces/records`          | `@leyyo/webhook-records`          | the store on the system records of `@leyyo/record`, any record store (section 13)                                                                                 |
| `workspaces/receiver-records` | `@leyyo/webhook-receiver-records` | the store of webhook ids of the receiver on the system records of `@leyyo/record`, shared by every pod (section 9)                                                |
| `workspaces/http`             | `@leyyo/webhook-http`             | the management routes as a contract of `@leyyo/common-http` (section 10)                                                                                          |
| `workspaces/types`            | `@leyyo/webhook-types`            | with `webhook-http` only: the shapes of its answers, for front ends (`mon.2.1`)                                                                                   |

- All are `x-be-component` (`web.1.6`: no front end runs this code). `webhook-signature` is a light
  workspace of its own (`mon.3.11`): receivers (leyyo/server-mono, leyyo/payment-mono,
  leyyo/sms-mono) need it without the sender, its store and its runner. The base depends on it.
- `webhook-receiver-records` is a workspace of its own, not a part of `webhook-records`: a
  receiver needs neither the sender nor its store.
- The store builds on the record layer of `@leyyo/record` (entity-681), never on a driver,
  and takes the record store the application attached, by name (`g:prv.6.3`):
  `WebhookRecords.create().configure({ store: 'main' }).attach()` (the store convention of
  `docs/stores.md` of leyyo/common-mono, webhook-164).
  No store on a cache: a lost delivery is an event the receiver never hears of (`g:cas.1.3`).
- The memory stores of both sides (`webhooks.attachMemory`, `webhookReceivers.attachMemory`, and
  the `main` a call makes) are checked against the environment at the start (`webhooks.start`,
  `WebhookReceiverHost`). A process that never runs that start has no start to fail at, so there
  the first call that needs the store checks it (the user, 2026-12-23): any call of `webhooks` or
  `webhookEndpoints` on `main`, and `webhookReceivers.get(name)`, the one way a `@VerifyWebhook`
  route gets its ids. Refused, the call fails with `…memory-refused` and keeps nothing (a `main`
  it would have made is not kept); allowed, the line `…memory.exception` is logged then (now with
  a `hint`). Each store is checked and logged once, whichever path comes first; a later call costs
  one flag. A call before the config stage is not checked yet (the variable cannot be read there);
  the start or the next call is. An empty option no longer hides the variable (before,
  `memory: { reason: '' }` was refused although `WEBHOOK_MEMORY_REASON` or
  `WEBHOOK_RECEIVER_MEMORY_REASON` was set). A store taken with `webhooks.get()` and written by
  hand is not checked there.
- No `webhook-contracts` until two backend workspaces share runtime code (`mon.2.2.5` does not apply,
  as in the other library monorepos).

## 3. Signature

The Standard Webhooks spec (<https://www.standardwebhooks.com>), used by Svix, Resend, Clerk and
others; any receiver with one of their libraries checks leyyo's calls.

- Headers: `webhook-id` (the message id, the same on every try), `webhook-timestamp` (Unix seconds of
  this try) and `webhook-signature`: `v1,<base64 HMAC-SHA256 of "{id}.{timestamp}.{body}">`.
- Secrets are `whsec_<base64>`: `createSecret()` makes 32 random bytes, and any base64 is taken. During a rotation both secrets sign and the
  header holds both signatures, separated by a space; the old one stops after `rotationMs` (24 h).
- Asymmetric signing is `v2a` (built 2026-11-26): an ed25519 signature of the SHA-256 of
  `{endpointId}.{id}.{timestamp}.{body}`, keys `whsk_` / `whpk_` of 32 bytes each. The spec
  deprecated `v1a` (no endpoint id, a key pair per endpoint) for it, so `v1a` is not made. One
  key pair per environment signs every call next to the endpoint's secret
  (`WEBHOOK_SIGNING_KEYS`); receivers get the public keys (`webhooks.publicKeys()`,
  `GET /public-keys`) and the id of their endpoint.

```ts
const headers = webhookSignature.sign({ id, timestampS, body, secrets }); // the three headers
webhookSignature.verify({ body, headers, secrets, toleranceMs: 300_000 }); // throws, or returns
```

- `verify` takes the raw body (bytes or the exact string), never a parsed object. It compares in
  constant time, accepts when any signature matches any secret, and refuses a timestamp outside
  `toleranceMs` (5 min) on either side.
- Errors, one class per kind (`err.1.2`): `WebhookHeaderAbsentError({ header })`,
  `WebhookTimestampStaleError({ timestamp, toleranceMs })`, `WebhookSignatureInvalidError`; all 401.
  The message id for idempotency is the receiver's job (server-37 keeps it).
- `webhookHmac` holds the HMAC helpers that the provider-specific schemes need (an HMAC over chosen
  parts, hex or base64, constant-time compare, a freshness check). `paymentWebhookTool` of
  `@leyyo/payment` is the same thing today and moves here; the schemes of Stripe, PayPal, Twilio, ...
  stay in their own drivers, which know their headers.

## 4. The model

| Record   | Fields                                                                                                                                                                                                  |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| endpoint | `id`, `owner`, `url`, `types` (filters), `secret`, `previousSecret` and `previousUntil` (protected; never in a read), `status`, `pausedUntil`, `failureStreak`, `description`, `createdAt`, `updatedAt` |
| message  | `id`, `owner`, `type`, `data`, `key` (optional), `createdAt`                                                                                                                                            |
| delivery | `id`, `messageId`, `endpointId`, `status`, `attempt`, `nextAt`, `claimedBy`, `claimedUntil`, `lastStatus`, `lastError`, `doneAt`; removed `messageTtlMs` (30 days) after `doneAt`                       |
| attempt  | `deliveryId`, `attempt`, `at`, `durationMs`, `status` (the HTTP status or none), `error`, `responseHead` (first 1 KiB); kept `attemptTtlMs` (7 days)                                                    |

- `owner` is the opaque id of whoever owns the endpoints (a tenant, an app, a user); `emit` reaches
  only the endpoints of its owner. One service with no owners passes one constant.
- Event types are `<domain>.<event-name>`, kebab-case segments, past tense, like broker topics
  (`g:nam.9.1`, `g:nam.9.5`): `invoices.invoice-paid`. A filter is a type, a domain with `*`
  (`invoices.*`) or `*`.
- `status` of an endpoint: `active`, `paused` (until `pausedUntil`), `disabled` (by its owner, or by
  the sender after a `410 Gone` or a long failure, section 6).
- `status` of a delivery: `pending`, `succeeded`, `failed` (tries left, waits for `nextAt`), `dead`
  (no tries left; replay only).

## 5. Use

```ts
WebhookRecords.create().configure({ store: 'main' }).attach(); // once, before the start

const { endpoint, secret } = await webhookEndpoints.create({
  owner: orgId,
  url: 'https://example.com/hooks/leyyo',
  types: ['invoices.*'],
}); // the secret is returned here once, never read back
await webhookEndpoints.rotateSecret(endpoint.id); // the new one, once; the old signs for rotationMs
await webhookEndpoints.pause(endpoint.id); // resume, disable, update, remove alike

const { messageId, deliveries } = await webhooks.emit({
  owner: orgId,
  type: 'invoices.invoice-paid',
  data: { invoiceId, amount },
  key: `invoice-paid:${invoiceId}`, // optional; a second emit with the key is skipped
});
await webhooks.replay(messageId, { endpointId }); // a new delivery, the same webhook-id
```

- The body is the envelope of the spec: `{ "type", "timestamp", "data" }`, JSON. `data` is the
  caller's object; it is never masked or reshaped, so the caller sends only what the receiver may see.
- **Fan-out at emit.** `emit` writes the message and one delivery per active or paused endpoint of
  the owner whose filters match, in one store write where the store has transactions (the memory
  store), else in the order below. An endpoint created later does not get older messages; one paused now gets them
  when it resumes.
- **The write order without a transaction** (the records store on every family, review 21-39, 2026-12-02): the
  message first, marked `isWriting`, then its deliveries, then the mark cleared; `findMessage`
  does not see a marked message. The sender puts a delivery whose message it cannot find back
  (5 s) while the delivery is younger than five minutes by its `createdAt` (fixed and generous,
  not `leaseMs`: the emit may run on a pod with another clock), and kills it with
  `message-removed` only after that. The message's insert decides between two keyed emits; the
  one that lost writes no delivery. The deliveries of an emit have ids derived from the message
  and the endpoint (UUID v5), so a keyed emit that finds the mark still set writes only the missing
  ones and clears it, finishing an emit that stopped halfway, and never a second delivery to an
  endpoint. The order before (deliveries first, the message last "so they die instead of being
  sent twice") lost events: a running sender claimed a delivery before its message was written
  and killed it, while `emit` returned success; and a delivery of the emit that lost the key's
  race could be sent with the winner's message. Writing the deliveries unclaimable and opening
  them after the message was rejected: a crash in between leaves them closed, and a keyed re-emit
  answers `kept` without opening them. An emit without a key that stops halfway leaves a marked
  message nobody sees; its deliveries die after the five minutes.
- **Atomic with a record write.** `emit` does not join the caller's transaction. A webhook that must
  leave exactly when a record changes is emitted from the record's event through the outbox of
  `@leyyo/entity` (a handler of its relay); the relay delivers at least once, so the handler passes
  a key that names the change, and a repeated event emits nothing: the record's id and revision
  (an in-process handler of the relay gets the topic and the data, no event id), or the event id
  a broker carries.
- `emit` checks `type` and the size of the body (`maxBodyBytes`, 256 KiB) and fails with
  `WebhookBodyTooLargeError`; it never calls a receiver itself.

## 6. The sender

- Every pod may run one, like the runner of leyyo/delayed-mono: every `intervalMs` (1000) it reads
  the due deliveries (`pending` or `failed` with `nextAt <= now`, endpoint `active`) by `nextAt`, at
  most `batchSize`, and claims them with a lease (`claimedBy`, `claimedUntil`, `leaseMs`): no two
  pods hold one delivery at once, and a pod that dies leaves it to the next claim when the lease
  ends. A round runs at the store's clock (`WebhookStore.now`, section 13) unless it is given a
  time.
- It hands its request to the provider of the `http-client` area with `addressGuard` (section 7;
  decided when it was built): an `HttpClient` takes no query in its `baseUrl`, while many receivers
  carry a token in the query, and it would send the correlation id, the baggage and a token. The
  start refuses no provider and one without `supportsAddressGuard`. `POST`, the three headers,
  `content-type: application/json`, `user-agent` from the settings, `timeoutMs` (15 s), no
  redirects; the answer is read up to 1 MiB and its first 1 KiB kept with the attempt.
- **Success** is a 2xx. **At least once**: a pod that dies after the call but before the write sends
  it again; the receiver dedupes by `webhook-id`.
- **Retries** follow `schedule`, the waits after each failed try. Default: now, 5 s, 5 min, 30 min, 2 h, 5 h, 10 h, 10 h (8 tries over about a
  day; Svix's, as the spec sets no schedule), each with ±10 % jitter. A `429` or `503` with `Retry-After` waits that long, at most the
  next step of the schedule × 2. After the last try the delivery is `dead`.
- **Not retried:** `410 Gone` disables the endpoint at once; a URL the guard refuses is `dead` at
  once (the endpoint stays, its owner fixes it).
- **Endpoint health.** `failureStreak` counts dead deliveries in a row and resets on any success.
  At `pauseAfter` (3) the endpoint is `paused` for `pauseMs` (30 min); its deliveries wait and are
  not tried. At `disableAfterMs` (5 days) of failure with no success the endpoint is `disabled`.
  Both are told to the hooks of `webhooks.hook(...)` (`endpointPaused`, `endpointDisabled`, and
  `deliveryDead`), like the hooks of leyyo/delayed-mono, so the service can tell the owner (built
  this way instead of local events of `@leyyo/app-events`: no dependency, and the same pattern as
  the siblings). The writes of one endpoint's health run one by one within a round; two pods may
  still race on the streak, which the next dead delivery corrects.
- **Without a try.** A delivery whose endpoint is removed or disabled, whose message is gone (five
  minutes after its `createdAt`, section 5), or whose secret cannot be read (its key revoked) dies
  with that error and no call. One whose
  endpoint is paused is held (`heldUntil`) and put back to `pausedUntil`, or by `pauseMs` for a
  pause without an end; `resume` releases the held ones at once (`releaseHeld`, 2026-12-25), and
  one whose endpoint has `perEndpoint` calls running is put back to now.
- **Order** is not kept: a retry may arrive after a later message. Receivers that need order read
  `timestamp` or fetch the current state; the README says so.
- **Concurrency** per endpoint is capped (`perEndpoint`, 4), so one slow receiver neither takes all
  the sender's slots nor gets flooded.
- Metrics (`g:nam.10`): `webhook_deliveries_total{result}`, `webhook_delivery_duration_seconds`;
  never the URL or the owner as a label.
- **A platform cron** (common-1549, 2026-11-28). With `WebhookSettings.isTimed: false` the sender
  keeps no timer; the round `leyyo.webhook` of core's `scheduledRounds` (added by `WebhookHost` at
  bootstrap, removed at shutdown) calls `webhooks.tick({ deadline })` at every tick, from the start
  until the drain. With `isTimed: true` the round does nothing, so a pod's timer and a tick never
  both run rounds. The tick's claims use the time the round runs (the store's clock), not the
  tick's planned time.
- **The stop.** The wait between rounds is `backgroundWork.retryLater` and the round is deferred
  work, so `lifecycle.stop()` waits for its last writes before the shutdown hooks close the store.

## 7. Address guard (SSRF)

The URL comes from a user, so the sender would otherwise call any host its pod can reach: the cloud
metadata service, the cluster's services, localhost.

- On create and update: `https` only (`http` only with `allowHttp`, for local development), no user
  or password in the URL, a host name or a public IP, ports 443, 80 and 1024–65535.
- On every call, after DNS: every resolved address must be public; refused are loopback,
  private (RFC 1918, `fc00::/7`), link-local (`169.254.0.0/16`, `fe80::/10`, the metadata address),
  CGNAT (`100.64.0.0/10`), multicast, unspecified, documentation and benchmark ranges, and IPv4
  mapped in IPv6. The socket connects to the address that was checked (no second lookup), so DNS
  rebinding cannot swap it. `HttpClientAddressRefusedError({ host, address })` of `@leyyo/http`.
- `allowHosts` (config) lets chosen internal hosts through, for a service whose receivers are inside.
- The check at connect time lives in leyyo/http-mono (built 2026-11-26): `addressGuard` of an
  `HttpClient` (or of an `HttpClientRequest`), `HttpClientAddressRefusedError` (403, never tried
  again), `allowHosts`; the undici, axios, got and superagent providers connect through its lookup,
  fetch and ky refuse a guarded request. This monorepo never opens sockets of its own. The URL rules
  of the first bullet (https, ports, no credentials) are this monorepo's, checked when an endpoint
  is saved.

## 8. Secrets

- Created by the sender (`node:crypto`, 32 bytes), returned once, never in a list or a read.
- The store keeps them protected by `@leyyo/protect` (a peer of `@leyyo/webhook`), purpose
  `leyyo.webhook.endpoint-secret`: encrypted and authenticated with its key ring, which rotates and
  can be revoked. The sender needs the plain secret to sign, and a dump of the store must not sign
  for anyone. No key of its own (an earlier draft had `WEBHOOK_SECRET_KEY`; protect-mono does it).
- Rotation: section 3.

## 9. Receiving

- `@leyyo/server` gives every handler the bytes of the body as they came
  (`HttpRequest.rawBody`, all providers; not for multipart), server-37.
- `@VerifyWebhook({ scheme, secrets, ids })` of `@leyyo/webhook-receiver` is an interceptor that
  wraps the whole call (`wraps: 'call'`), tagged `security`: it verifies with
  `webhookSchemes.verify` before the other checks and the input pipeline, so a forged call is
  refused (401) before anything reads it. `secrets` may be a function, read on every call, so a
  secret from config changes without a restart.
- With `@leyyo/security` (2026-12-23, nvl-t291 and nvl-t1005 of the comparison repo): the
  signature authenticates the sender, and the route has no user. The tags are the contract
  (webhook-t180): `security` makes the route count as secured for the HTTP server,
  `secures-itself` tells `@leyyo/core` that no security layer is missing and `@leyyo/security`
  (later than 2.0.48) that the rule needs no `@Authenticate`; up to 2.0.48 its start check took the
  rule for one on an authenticated user and stopped the start
  (`leyyo.security.auth.no-authentication`), with `@Public()` and without. The defect was in
  `@leyyo/security`; nothing changed here but the README, which now says when `@Public()` is
  needed (an application that authenticates every route) and that it never drops the signature
  check.
- `@VerifyWebhook` on a controller under a method's `@Public()` (2026-12-24, `@leyyo/core`
  2.0.277): an opener drops the rules that ask for a caller of the levels above it and never a
  rule tagged `secures-itself`, whatever level it was put on. Before, the method's `@Public()`
  dropped the controller's `@VerifyWebhook` and the route was silently open. Nothing changed in
  this package but its floor of `@leyyo/core` (`^2.0.277`), the README and the tests that pin it
  with the real decorator and a stand-in of the opener (webhook-t181 on the controller,
  webhook-t182 beside the rule on the route).
- A message runs once by a key the signature fixes (`key` of `webhookSchemes.verify`, 2026-12-02,
  review 21-02): `standard` by `webhook-id` (signed); `github`, `shopify`, `stripe` and `slack` by
  the SHA-256 of the signature that matched (as computed, so another spelling of it is refused,
  never a new key); `qstash` by the `jti` claim of its token (the signature's hash without one).
  The unsigned id headers (`X-GitHub-Delivery`, `X-Shopify-Webhook-Id`, `Upstash-Message-Id`) are
  only `id`, for logs: keyed on them, a replay with a changed header ran again. The key is
  claimed in a `WebhookIdStore` before the handler (at most 5 minutes), marked done after it and
  freed when it fails. A claim has a token (2026-12-25), so only its own call frees it; marking done
  needs none, as the message is handled whoever holds the id. A store that fails after the handler
  is logged and changes nothing of the answer. The stores are attached by name to `webhookReceivers` (the store convention
  of `docs/stores.md` of leyyo/common-mono, webhook-165): `WebhookReceiverRecords` of
  `@leyyo/webhook-receiver-records` on the records, shared by every pod; a memory one of one pod
  only with a warning in development and test, elsewhere with a reason. `ids` of `@VerifyWebhook`
  names the store, `main` by default. A repeat of a done message answers without running the handler, so the
  sender stops retrying; a repeat of a running one answers 409 (`WebhookInProgressError`), so it
  tries later.
- The key is kept `keepMs` (24 hours, longer than the retries of the senders), shorter when the
  same call stops passing sooner (`keyUntilMs`: the signed timestamp of `stripe` and `slack`, the
  `exp` of `qstash`, plus the tolerance). It is a 24-hour dedupe, not a replay guard, and handlers
  must be idempotent: GitHub and Shopify sign no timestamp, so a captured call passes again after
  `keepMs`, and two deliveries of the same body count as one within it; QStash signs a new token
  on each retry.
- The key has no path (review 21-01): the same delivery on two routes that share a store runs
  once. The default store is in memory, per pod, shared by the routes of the pod. Several pods
  share a store the application gives (Redis, a SQL table); `false` turns it off.
- The provider schemes live in `webhookSchemes` of `@leyyo/webhook-signature`, on
  `webhookHmac`. leyyo/payment-mono's drivers keep their own checks (their schemes carry more:
  PayPal's verification API, Adyen's HMAC over fields); they use `webhookHmac` for the parts.

## 10. Management routes

`@leyyo/webhook-http` (built 2026-11-26): the endpoints (list, create, read, update, pause, resume,
disable, remove, rotate the secret, send a test message), the messages and deliveries of an
endpoint with their attempts, and replay; lists by `g:pag`. The owner comes from the call
(`ownerOf` of `WebhookController`, required), never from the body, and a record of another owner
answers 404. The application declares the two controllers of `WebhookControllers({ ownerOf })`
(`WebhookEndpointApi` and `WebhookDeliveryApi`, split so neither has more than ten routes) with
its own `@Controller()`, security and FQNs, like `EntityController`; the routes of a class in Leyyo's FQN scope would skip the check of
unsecured routes, which these must not. The shapes are in `@leyyo/webhook-types`; `send-test`
emits with `endpointIds` of `webhooks.emit`, added for it. The screens are not leyyo's business.

## 11. Testing

- The memory store under `@leyyo/webhook/testing` (`prv.6.8`, `prv.6.11`); the shared store suite
  (`webhookStoreSuite`) in `@leyyo/webhook-testing`, a dev dependency next to Vitest.
- A memory receiver (`prv.6.10`): an `http-client` stand-in that keeps every call, checks its
  signature, and answers what the test tells it (a status, a delay, `Retry-After`), so the retries,
  the pause and `410` run without a network.
- The sender's clock is injectable, so the schedule runs in a test without waiting.

## 12. Decisions (the user, 2026-11-26)

| #   | Question                                                                                         | Decision                                                                                               |
| --- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| 1   | The default retry schedule: Svix's (8 tries, about a day) or a short one (3 tries: 1 min, 5 min) | Svix's; a receiver down for an hour still gets its messages; a short one is a config                   |
| 2   | Pause and disable: `pauseAfter` 3 dead deliveries, `pauseMs` 30 min, `disableAfterMs` 5 days     | as written                                                                                             |
| 3   | The address guard in leyyo/http-mono (`addressGuard`) before this monorepo is built              | yes; without it the sender is an open SSRF                                                             |
| 4   | Asymmetric signing (ed25519) now or later                                                        | later; built the same day as `v2a` (`v1a` is deprecated by the spec)                                   |
| 5   | `owner` as one opaque string, or the isolation of `@leyyo/entity`                                | an opaque string; the service maps its tenant to it                                                    |
| 6   | Secrets encrypted in the store, or plain                                                         | encrypted, by `@leyyo/protect`                                                                         |
| 7   | Move `paymentWebhookTool` of `@leyyo/payment` into `webhookHmac`                                 | yes, when `webhook-signature` is published                                                             |
| 8   | `@leyyo/webhook-http` and `@leyyo/webhook-types` in the first release                            | no; after the sender runs in a service                                                                 |
| 9   | A broker as the input (`emit` from a topic, the sender as a consumer group) besides the store    | no; the entity outbox covers atomic emits, and the store is still needed for retries, pause and replay |

## 13. The records store (entity-681, 2026-12-02)

`@leyyo/webhook-records` keeps the four kinds of records in the namespace `webhook` of the record
layer (`leyyo_webhook_endpoints`, `_messages`, `_deliveries`, `_attempts`; the prefix is
`RECORD_TABLE_PREFIX`), on any record store: PostgreSQL, MySQL, SQL Server, Oracle, MongoDB,
Couchbase, Cosmos DB, Firestore, DynamoDB. Its README maps each method of the contract.

- **Claims.** A delivery carries `dueAt` (its `nextAt` in milliseconds) only while it is `pending`
  or `failed`, so the claim of the record layer (`claimDue` of the collection: `FOR UPDATE SKIP
LOCKED` where native, else by revision) needs no other condition; the pod is the claim's token
  (`claimedBy`) and the lease ends at `claimUntil`, given back as `claimedUntil`.
- **Not a lock (lock-2, 2026-12-02).** The sender's lease is not moved onto `@leyyo/lock`. It is a
  claim inside the delivery's own record: `claimDue` writes the claim, and `postpone` and the write
  of a try are writes of that record at its revision, only while `claimedBy` is still this pod's,
  judged by the store's clock (`now()`). A lock of `@leyyo/lock` would be a second record per due
  delivery, written apart from it (a lock without its claim, a delivery claimed without a lock), a
  second store for the application to attach, and its fence would guard nothing the revision and
  the token do not already; `claimDue` of the record layer is the shared code, as for
  delayed-mono (its design 11) and flow-mono (its design 4.10).
- **Conditions (2026-12-25).** `updateEndpoint(id, patch, only)` writes only while the fields of
  `only` are as given, else gives the endpoint as it is: the sender's pause, its end and its disable
  carry the status it read, a rotation the secret it read, so none overwrites a write in between.
- **Times.** The contract hands the store the round's time (`now` and `until` of `claimDue`, the
  cutoff of `pruneAttempts`), and the sender takes it from the store's clock: `WebhookStore.now()`
  (optional, added on 2026-12-02) is the layer's `now()`, and `runDue()` and `tick()` without a
  time of their own run at it. So the store calls the claim and the expiry of the layer's
  collection with that time rather than `RecordCollection.claimDue` and `expire`, which read the
  clock themselves; the time is the same clock, and the shared suite keeps its fixed times.
- **Retention.** `pruneAttempts` is the layer's `expire` on `atMs`, the attempt's time in
  milliseconds (one `DELETE` where native, else a sweep by revision); no TTL is declared, so an
  attempt never reads as missing before the sender prunes it.
- **Messages and deliveries go too (the user, 2026-12-26).** Until then they were kept for good.
  `pruneMessages(before, limit)` removes the deliveries done before `messageTtlMs` (30 days,
  changeable) by `doneMs`, then the older messages no delivery names. The time counts from the end
  of a delivery, not from the message, so a waiting one is never touched. A round removes 500
  messages at most and the next goes on, so a long backlog never holds the deliveries up. Two known
  limits: a replay at the very moment its 30 day old message is removed dies with
  `message-removed`, and a delivery done before this version has no `doneMs` and stays.
- **No transaction.** The SQL store wrote a message and its deliveries in one transaction; the
  records store uses the order of section 5 (the message first, marked `isWriting`) on every
  family, as the document store did.
- **Lists.** `listEndpoints` and `listDeliveries` page with the layer's `find` (`offset`) and its
  `count` (entity-711 of leyyo/common-mono gave the layer both, 2026-12-02), ordered by
  `createdAt` and the id, which the indexes of the lists end with; the claim and the prune pass the
  sender's time to the layer (`claimDue({ now })`, `expire({ field: 'atMs', now })`), so no call
  reads the record store's collection itself.
- **The old stores.** `@leyyo/webhook-sql` (0.1.0 to 0.1.5) and `@leyyo/webhook-document` (0.1.0
  to 0.1.9) were on Verdaccio only, never on npmjs, and no other repository depended on them, so
  they were deleted rather than deprecated. Their tables (`webhook_*`, or a prefix of the
  application's) get no migration: they never left the development machines. The shared suite and
  the tests that went with the document store (webhook-t137 to webhook-t140, webhook-t143) run on
  the records store; the SQL store's own tests (dialects, its transaction) and webhook-t111 (a
  claim refilling its batch, now the layer's) went with them.
