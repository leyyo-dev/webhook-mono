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

░█████████████  ░███████ ░████████  ░███████
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██ ░███████ ░██    ░██ ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

# @leyyo/webhook-mono

Webhooks of the Leyyo platform: sending events to URLs that users register, and checking the signatures of received ones

Workspaces (each versions on its own):

- `workspaces/types`: `@leyyo/webhook-types`, the types and literal lists shared with front ends
  (`x-js-component`).
- `workspaces/signature`: `@leyyo/webhook-signature`, signing and verifying webhooks by the
  Standard Webhooks spec and the schemes of Stripe, GitHub, Slack and Shopify (`x-be-component`).
- `workspaces/receiver`: `@leyyo/webhook-receiver`, `@VerifyWebhook` for routes of
  `@leyyo/server` that receive webhooks (`x-be-component`).

- `workspaces/base`: `@leyyo/webhook`, endpoints, messages and the sender, with a memory store, a
  memory receiver under `/testing` (`x-be-component`).
- `workspaces/testing`: `@leyyo/webhook-testing`, the shared store tests on Vitest, a dev dependency
  of tests only (`x-be-component`).

- `workspaces/records`: `@leyyo/webhook-records`, the store on the system records of
  `@leyyo/record`, on any record store (`x-be-component`).
- `workspaces/receiver-records`: `@leyyo/webhook-receiver-records`, the store of webhook ids of the
  receiver on the system records of `@leyyo/record`, shared by every pod (`x-be-component`).
- `workspaces/http`: `@leyyo/webhook-http`, the management routes as a contract of
  `@leyyo/common-http` (`x-be-component`).

The design is `docs/design.md`.

## Commands

- `npm run check`: types, lint, format, unused code (knip) and tests; it must pass before a commit.
- `npm run fix`: formats and fixes what lint can.
- `leyyo commit "<message>"`, `leyyo publish`: the global leyyo CLI (`npm i -g @leyyo/cli-runner`).
- `leyyo generate <kind> <Name>` (`leyyo g`): new files of the leyyo kinds; `leyyo generate help`.
