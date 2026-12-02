# Limits

- GitHub and Shopify sign the body without a timestamp, so their dedupe holds only for `keepMs` (24 hours): the same captured call runs again after it, and a sender that resends under a new signature runs twice, so handlers must be idempotent (webhook-t126, webhook-t147).
