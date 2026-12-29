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

_Infrastructure for delivering webhooks and verifying incoming signatures._

# @leyyo/webhook-mono

Webhooks of the Leyyo platform: sending events to URLs that users register, and checking the signatures of received ones

Workspaces (each versions on its own):

| Workspace                                                                                           | Package                                                                                            | What it is                                                                                                                            |
| --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| [types](https://github.com/leyyo-dev/webhook-mono/tree/main/workspaces/types)                       | [`@leyyo/webhook-types`](https://www.npmjs.com/package/@leyyo/webhook-types)                       | the types and literal lists shared with front ends (`x-js-component`).                                                                |
| [signature](https://github.com/leyyo-dev/webhook-mono/tree/main/workspaces/signature)               | [`@leyyo/webhook-signature`](https://www.npmjs.com/package/@leyyo/webhook-signature)               | signing and verifying webhooks by the Standard Webhooks spec and the schemes of Stripe, GitHub, Slack and Shopify (`x-be-component`). |
| [receiver](https://github.com/leyyo-dev/webhook-mono/tree/main/workspaces/receiver)                 | [`@leyyo/webhook-receiver`](https://www.npmjs.com/package/@leyyo/webhook-receiver)                 | `@VerifyWebhook` for routes of `@leyyo/server` that receive webhooks (`x-be-component`).                                              |
| [base](https://github.com/leyyo-dev/webhook-mono/tree/main/workspaces/base)                         | [`@leyyo/webhook`](https://www.npmjs.com/package/@leyyo/webhook)                                   | endpoints, messages and the sender, with a memory store, a memory receiver under `/testing` (`x-be-component`).                       |
| [testing](https://github.com/leyyo-dev/webhook-mono/tree/main/workspaces/testing)                   | [`@leyyo/webhook-testing`](https://www.npmjs.com/package/@leyyo/webhook-testing)                   | the shared store tests on Vitest, a dev dependency of tests only (`x-be-component`).                                                  |
| [records](https://github.com/leyyo-dev/webhook-mono/tree/main/workspaces/records)                   | [`@leyyo/webhook-records`](https://www.npmjs.com/package/@leyyo/webhook-records)                   | the store on the system records of `@leyyo/record`, on any record store (`x-be-component`).                                           |
| [receiver-records](https://github.com/leyyo-dev/webhook-mono/tree/main/workspaces/receiver-records) | [`@leyyo/webhook-receiver-records`](https://www.npmjs.com/package/@leyyo/webhook-receiver-records) | the store of webhook ids of the receiver on the system records of `@leyyo/record`, shared by every pod (`x-be-component`).            |
| [http](https://github.com/leyyo-dev/webhook-mono/tree/main/workspaces/http)                         | [`@leyyo/webhook-http`](https://www.npmjs.com/package/@leyyo/webhook-http)                         | the management routes as a contract of `@leyyo/common-http` (`x-be-component`).                                                       |

The design is `docs/design.md`.

## Commands

- `npm run check`: types, lint, format, unused code (knip) and tests; it must pass before a commit.
- `npm run fix`: formats and fixes what lint can.
- `leyyo commit "<message>"`, `leyyo publish`: the global leyyo CLI (`npm i -g @leyyo/cli-runner`).
- `leyyo generate <kind> <Name>` (`leyyo g`): new files of the leyyo kinds; `leyyo generate help`.
