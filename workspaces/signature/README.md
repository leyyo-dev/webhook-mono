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

          ░██                               ░██
                                            ░██
 ░███████ ░██ ░████████░████████  ░██████░████████░██    ░██░██░████░███████
░██       ░██░██    ░██░██    ░██      ░██  ░██   ░██    ░██░███   ░██    ░██
 ░███████ ░██░██    ░██░██    ░██ ░███████  ░██   ░██    ░██░██    ░█████████
       ░██░██░██   ░███░██    ░██░██   ░██  ░██   ░██   ░███░██    ░██
 ░███████ ░██ ░█████░██░██    ░██ ░█████░██  ░████ ░█████░██░██     ░███████
                    ░██
              ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 webhook
🟩 signature
🟩 hmac
🟩 standard-webhooks
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/webhook-signature

Signs and verifies webhooks by the [Standard Webhooks](https://www.standardwebhooks.com) spec, the
scheme of Svix, Resend, Clerk and others: an HMAC-SHA256 of `{id}.{timestamp}.{body}` in the
headers `webhook-id`, `webhook-timestamp` and `webhook-signature`, with secrets of the form
`whsec_<base64>`. A receiver using a library of the spec checks what `sign` gives, and `verify`
checks what such senders send. It also holds the HMAC helpers that the schemes of single providers
(Stripe, PayPal, Twilio, ...) build on in their own packages.

It is light on purpose: no store, no HTTP. Receivers (a route of `@leyyo/server`, a payment or SMS
driver) take it without the sender of `@leyyo/webhook`.

## Install

```bash
npm install @leyyo/webhook-signature @leyyo/core
```

`@leyyo/core` is a peer dependency.

## Sending

```ts
import { webhookSignature } from '@leyyo/webhook-signature';

const secret = webhookSignature.createSecret(); // 'whsec_' + 32 random bytes in base64; show it once
const body = JSON.stringify({ type: 'invoices.invoice-paid', timestamp, data });
const headers = webhookSignature.sign({ id: messageId, body, secrets: [secret] });
// { 'webhook-id': messageId, 'webhook-timestamp': '1764150000', 'webhook-signature': 'v1,...' }
```

- `id` is the id of the message, the same on every try, so the receiver drops repeats by it.
- `timestampS` is now when not given; give it to sign a try at another time.
- Sign exactly the bytes you send. During a rotation give both secrets: the header carries one
  `v1,` signature per secret, separated by a space, and a receiver with either secret accepts it.

## Receiving

```ts
import { webhookSignature } from '@leyyo/webhook-signature';

const { id, timestampS } = webhookSignature.verify({
  body: rawBody, // the exact bytes or text that arrived, never JSON.stringify of a parsed body
  headers: req.headers, // names in any case
  secrets: [secret], // two during a rotation; any of them may match
  toleranceMs: 300_000, // the default (WEBHOOK_TOLERANCE_MS)
});
// `id` is signed: keep it past the sender's retries (24 hours) and drop a second call with it
```

The checks, in order, each an error of its own (all 401, `UnauthorizedError`):

| Error                          | When                                                                                    |
| ------------------------------ | --------------------------------------------------------------------------------------- |
| `WebhookHeaderAbsentError`     | a header is missing or empty (`header` in its params)                                   |
| `WebhookTimestampStaleError`   | the timestamp is no whole number of seconds, or past the tolerance, before or after now |
| `WebhookSignatureInvalidError` | no `v1` signature matches under any of the secrets (`id` in its params)                 |

- Signatures are compared in constant time. Entries of other versions are skipped; a call that
  carries only those fails.
- A header given twice counts by its first value.
- A secret is taken with or without the `whsec_` prefix. No secret, or one that is not base64, is a
  developer error (`leyyo.webhook.no-secret`, `leyyo.webhook.invalid-secret` with the secret's place
  in the list, never its value; webhook-t21).
- The keys of the developer errors start with `leyyo.webhook.`; the FQNs of the error classes with
  `leyyo.webhook.signature.` (`leyyo.webhook.signature.WebhookSignatureInvalidError`), the
  package's own namespace.

## Asymmetric signatures (`v2a`)

With an ed25519 key pair the receiver needs no shared secret: the sender keeps `whsk_` and gives
`whpk_` to everyone, with the id of each endpoint. `v2a` signs the SHA-256 of
`{endpointId}.{id}.{timestamp}.{body}`; the endpoint id is never sent in the call (webhook-t99).

```ts
const { secretKey, publicKey } = webhookSignature.createKeyPair(); // whsk_..., whpk_...
const headers = webhookSignature.sign({
  id: messageId,
  body,
  secrets: [endpointSecret, secretKey], // v1,... v2a,...
  endpointId: 'ep_2fVZdC8Kx9TR4ZoCqHWt3NnLgRb',
});

webhookSignature.verify({ body, headers, secrets: [publicKey], endpointId }); // the id it was given
webhookSignature.publicKeyOf(secretKey); // whpk_...
```

- Keys are `whsk_` and `whpk_` with the base64 of 32 bytes each (the seed and the public key), as
  in the spec's example, which the tests check byte for byte.
- A secret and a key pair may sign the same call; a receiver with either passes it.
- `verify` takes a secret key (`whsk_`) too: it checks with its public key.
- `v2a` needs an endpoint id without a `.`, on both sides (`leyyo.webhook.invalid-endpoint-id`);
  a public key cannot sign (`leyyo.webhook.sign.public-key`).
- `v1a`, the earlier asymmetric version without the endpoint id, is deprecated by the spec and not
  made; its entries are skipped.

## Provider schemes

```ts
import { webhookSchemes } from '@leyyo/webhook-signature';

const { id, key, keyUntilMs, timestampS } = webhookSchemes.verify({
  scheme: 'stripe', // 'standard' | 'stripe' | 'github' | 'slack' | 'shopify' | 'qstash'
  body: rawBody,
  headers: req.headers,
  secrets: [process.env.STRIPE_WEBHOOK_SECRET], // as the provider shows it, used as text
});
```

| Scheme     | Header                                                                       | Signed content                                      | Id (`id`)              | Key (`key`)                  |
| ---------- | ---------------------------------------------------------------------------- | --------------------------------------------------- | ---------------------- | ---------------------------- |
| `standard` | `webhook-signature`                                                          | see "Receiving"                                     | `webhook-id` (signed)  | `webhook-id`                 |
| `stripe`   | `Stripe-Signature: t=<s>,v1=<hex>`                                           | `{t}.{body}`                                        | none (in the body)     | SHA-256 of the signature     |
| `github`   | `X-Hub-Signature-256: sha256=<hex>`                                          | the body                                            | `X-GitHub-Delivery`    | SHA-256 of the signature     |
| `slack`    | `X-Slack-Signature: v0=<hex>`, `X-Slack-Request-Timestamp`                   | `v0:{timestamp}:{body}`                             | none                   | SHA-256 of the signature     |
| `shopify`  | `X-Shopify-Hmac-Sha256: <base64>`                                            | the body                                            | `X-Shopify-Webhook-Id` | SHA-256 of the signature     |
| `qstash`   | `Upstash-Signature`: a JWT (HS256) under the current or the next signing key | its `body` claim: the base64url SHA-256 of the body | `Upstash-Message-Id`   | the `jti` claim of the token |

- `id` is the sender's name of the message, for logs and support. Only `webhook-id` is signed;
  `X-GitHub-Delivery`, `X-Shopify-Webhook-Id` and `Upstash-Message-Id` are outside the signature,
  so a replay may change them: never drop a repeat by `id`.
- `key` is what a receiver drops a repeat by: a value the signature fixes. For a scheme keyed by its
  signature it is the SHA-256 (hex) of the signature as computed here, so writing the same signature
  another way never gives a new key (webhook-t150). A `qstash` token without `jti` is keyed by its
  signature too. `keyUntilMs` is when the same call stops passing (the signed timestamp of `stripe`
  and `slack`, the `exp` of `qstash`, plus the tolerance); a receiver need not keep the key longer.
- Each is an HMAC-SHA256 compared in constant time; any of the secrets may match, and any `v1` of
  Stripe's header. The errors are those of "Receiving" (all 401).
- Stripe and Slack sign a timestamp, checked against `toleranceMs` (5 minutes by default); GitHub
  and Shopify sign none, so the same call verifies again at any later time. A receiver keeps `key`
  for a while to drop repeats (`@VerifyWebhook` of `@leyyo/webhook-receiver`: 24 hours); that is
  a dedupe for a time, not a replay guard, and handlers must be idempotent.
- `qstash` checks `iss` (`Upstash`), `exp` and `nbf` within the tolerance, and `sub` against `url`
  of the input (the address QStash called) when it is given; the secrets are the current and the
  next signing key (`sig_...`).
- No secret is `leyyo.webhook.no-secret`, another scheme `leyyo.webhook.unknown-scheme`.

## HMAC helpers

```ts
import { webhookHmac } from '@leyyo/webhook-signature';

const expected = webhookHmac.hmac('sha256', secret, `${timestamp}.${rawBody}`, 'hex');
webhookHmac.isEqual(expected, givenSignature); // constant time; false for undefined
webhookHmac.isFresh(timestamp, 300_000); // whole seconds within the tolerance, either way
```

## Standards

| Standard                                                 | Where                            |
| -------------------------------------------------------- | -------------------------------- |
| [Standard Webhooks](https://www.standardwebhooks.com) v1 | `webhookSignature` (`v1`, `v2a`) |
| RFC 8032 (EdDSA, ed25519), RFC 8410                      | `v2a` keys and signatures        |
| RFC 2104 (HMAC), FIPS 180-4 (SHA-256)                    | `webhookHmac`, `webhookSchemes`  |
