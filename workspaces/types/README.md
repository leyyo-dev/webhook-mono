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
   ░██
░████████░██    ░██░████████  ░███████  ░███████
   ░██   ░██    ░██░██    ░██░██    ░██░██
   ░██   ░██    ░██░██    ░██░█████████ ░███████
   ░██   ░██   ░███░███   ░██░██              ░██
    ░████ ░█████░██░██░█████  ░███████  ░███████
                ░██░██
          ░███████ ░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 webhook
🟩 types
🟩 stable

🟦 typescript

🟥 x-js-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/webhook-types

The types and literal lists of Leyyo webhooks, for Node.js and front ends alike: no runtime code
but the literal lists, no dependencies, neither Node.js nor DOM types. A front end that shows the
routes of `@leyyo/webhook-http` takes its shapes from here and never writes them again.

| Type                                                                                      | What it is                                |
| ----------------------------------------------------------------------------------------- | ----------------------------------------- |
| `WebhookEndpoint`                                                                         | an endpoint without its secrets           |
| `CreatedEndpoint`                                                                         | a new endpoint and its secret, shown once |
| `RotatedSecret`                                                                           | a new secret, shown once                  |
| `PublicKeys`                                                                              | the public keys of `v2a` signatures       |
| `WebhookMessage`                                                                          | a message with its body as it was sent    |
| `WebhookDelivery`                                                                         | a message on its way to one endpoint      |
| `WebhookAttempt`                                                                          | one try of a delivery                     |
| `QueuedDeliveries`                                                                        | what a replay or a test made              |
| `CreateEndpointRequest`, `UpdateEndpointRequest`, `PauseEndpointRequest`, `ReplayRequest` | the bodies of the routes                  |

| Literal          | Values                                   |
| ---------------- | ---------------------------------------- |
| `EndpointStatus` | `active`, `paused`, `disabled`           |
| `DisableReason`  | `owner`, `gone`, `failing`               |
| `DeliveryStatus` | `pending`, `failed`, `succeeded`, `dead` |

Their texts are in `src/assets/i18n`, under `leyyo.webhook.<Literal>`; the FQNs of the types
(`leyyo.webhook.WebhookEndpoint`, ...) come from `"leyyo": { "fqn": "leyyo.webhook" }` of the
package.json, for `leyyo extract`.
