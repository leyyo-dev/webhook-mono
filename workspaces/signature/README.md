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

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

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
// keep `id` for a while (toleranceMs × 2) and drop a second call with it
```

The checks, in order, each an error of its own (all 401, `UnauthorizedError`):

| Error                          | When                                                                                    |
| ------------------------------ | --------------------------------------------------------------------------------------- |
| `WebhookHeaderAbsentError`     | a header is missing or empty (`header` in its params)                                   |
| `WebhookTimestampStaleError`   | the timestamp is no whole number of seconds, or past the tolerance, before or after now |
| `WebhookSignatureInvalidError` | no `v1` signature matches under any of the secrets (`id` in its params)                 |

- Signatures are compared in constant time. Entries of other versions (`v1a`, ed25519) are skipped
  for now; a call that carries only those fails.
- A header given twice counts by its first value.
- A secret is taken with or without the `whsec_` prefix. No secret, or one that is not base64, is
  a developer error (`leyyo.webhook.no-secret`, `leyyo.webhook.invalid-secret` with the secret's
  place in the list, never its value).

## HMAC helpers

```ts
import { webhookHmac } from '@leyyo/webhook-signature';

const expected = webhookHmac.hmac('sha256', secret, `${timestamp}.${rawBody}`, 'hex');
webhookHmac.isEqual(expected, givenSignature); // constant time; false for undefined
webhookHmac.isFresh(timestamp, 300_000); // whole seconds within the tolerance, either way
```

## Standards

| Standard                                                 | Where              |
| -------------------------------------------------------- | ------------------ |
| [Standard Webhooks](https://www.standardwebhooks.com) v1 | `webhookSignature` |
| RFC 2104 (HMAC), FIPS 180-4 (SHA-256)                    | `webhookHmac`      |
