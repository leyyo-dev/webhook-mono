# Use cases

The reasons behind features, written down when they were decided, so the examples, the tutorials
and the getting-started guide (Phase 6 of `common-mono/docs/todo.md`) can tell the story behind
each API. One section per feature: the situation, what NestJS does, what Leyyo offers, what it
brings.

## A webhook runs once, whatever its unsigned headers say (2026-12-02)

**Situation.** A shop service takes GitHub and Shopify webhooks and QStash deliveries, and books an
order on each. Someone who once saw a call (a proxy log, a leaked capture) sends it again with a
new `X-GitHub-Delivery`, `X-Shopify-Webhook-Id` or `Upstash-Message-Id`. The signature still
holds, since none of these headers is signed, and a guard keyed on them books the order twice.

**In NestJS.** There is no webhook receiver; each team checks the signature by hand and dedupes,
if at all, by the delivery id the provider sends, which is the unsigned header above.

**What Leyyo offers.** `@VerifyWebhook` keys its run-once guard on what the signature fixes:
`webhook-id` for Standard Webhooks (signed), the `jti` claim of the QStash token, and the SHA-256
of the verified signature for GitHub, Shopify, Stripe and Slack. The key has no path, so the same
delivery on two routes that share a store runs once.

```ts
@Post('/shopify')
@VerifyWebhook({ scheme: 'shopify', secrets: () => [config.get(HooksConfig).shopifySecret] })
@Input(OrderCreatedDto)
@Output('undefined')
@Status(204)
orderCreated(input: OrderCreatedDto): Promise<void> {
  return orders.book(input); // idempotent: the dedupe lasts 24 hours
}
```

**What it brings.**

- A replay with a changed id header is answered without running the handler again.
- Two genuine deliveries with different signatures both run.
- The README promises what is true: a 24-hour dedupe (`keepMs`), with idempotent handlers.

**Why it is shaped this way.** A key the attacker can choose guards nothing. Keying on the
signature closes it, at a known cost: GitHub and Shopify sign the body alone and no time, so two
deliveries of the same body count as one within `keepMs`, and the same call passes again after
it; no receiver can tell those apart without a signed timestamp. QStash signs a new token on each
retry, so its `jti` dedupes replays, not its own retries; the token's `exp` bounds how long the key
is kept.

**webhook-u152** webhook-t144, webhook-t145, webhook-t146, webhook-t147, webhook-t148, webhook-t149, webhook-t150, webhook-t151
