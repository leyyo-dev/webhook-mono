# Limits

- An `emit` without a `key` that stops halfway leaves a message nobody sees, and its deliveries die with `message-removed` after five minutes; emit with a `key`, so running it again finishes the message (webhook-t138).
