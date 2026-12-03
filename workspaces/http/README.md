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

░██         ░██      ░██
░██         ░██      ░██
░████████░████████░████████░████████
░██    ░██  ░██      ░██   ░██    ░██
░██    ░██  ░██      ░██   ░██    ░██
░██    ░██  ░██      ░██   ░███   ░██
░██    ░██   ░████    ░████░██░█████
                           ░██
                           ░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 webhook
🟩 http
🟩 routes
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/webhook-http

The management routes of `@leyyo/webhook` as a contract of `@leyyo/common-http`: the owner of a
call manages its endpoints, their secrets, pauses and test calls, and reads its messages, their
deliveries and attempts, and replays them. The shapes are those of `@leyyo/webhook-types`, which a
front end installs.

## Setup

The application declares the two controllers, with its own security and FQNs, so the routes are
its own and say who may call them:

```ts
import { asl, AUTH_CLAIMS } from '@leyyo/core';
import { Controller } from '@leyyo/server';
import { Authenticate } from '@leyyo/security';
import { WebhookControllers } from '@leyyo/webhook-http';

const hooks = WebhookControllers({
  ownerOf: () => asl.find(AUTH_CLAIMS)?.['org'] as string | undefined,
});

@Controller()
@Authenticate()
export class HookEndpointsController extends hooks.endpoints {}

@Controller()
@Authenticate()
export class HookDeliveriesController extends hooks.deliveries {}
```

- `ownerOf` is required: every route acts for the owner it gives (a tenant, an app, a user), never
  for one named in the body (webhook-t89, webhook-t160). `undefined` answers 401.
- A record of another owner answers 404 (`WebhookRecordNotFoundError`), so its existence does not
  leak.
- `testType` names the event type of `send-test` (`webhooks.test-sent` by default).

## Routes

Below the service's context path, at `/webhooks`: the endpoints in `WebhookEndpointApi`, the
public keys, messages, deliveries and attempts in `WebhookDeliveryApi` (two contracts, so neither
has more than ten routes):

| Method   | Path                                   | Does                                                            |
| -------- | -------------------------------------- | --------------------------------------------------------------- |
| `GET`    | `/endpoints?limit&offset`              | the endpoints of the owner, the oldest first                    |
| `POST`   | `/endpoints`                           | registers one; 201 with its secret, shown only here             |
| `GET`    | `/endpoints/:endpointId`               | one endpoint, never its secret                                  |
| `PATCH`  | `/endpoints/:endpointId`               | changes `url`, `types` or `description` (`null` clears it)      |
| `DELETE` | `/endpoints/:endpointId`               | removes it; 204; its waiting deliveries die                     |
| `POST`   | `/endpoints/:endpointId/pause`         | `{ ms }` or until resumed                                       |
| `POST`   | `/endpoints/:endpointId/resume`        | active again, its failures forgotten                            |
| `POST`   | `/endpoints/:endpointId/disable`       | disabled by its owner                                           |
| `GET`    | `/public-keys`                         | the public keys of `v2a` signatures; none without them          |
| `POST`   | `/endpoints/:endpointId/rotate-secret` | a new secret, shown only here; the old one signs for a day      |
| `POST`   | `/endpoints/:endpointId/send-test`     | 202; a test message to it alone, whatever its types             |
| `GET`    | `/endpoints/:endpointId/deliveries`    | its deliveries, the latest first; `?status=dead`                |
| `GET`    | `/messages/:messageId`                 | one message, with its body as it was sent                       |
| `GET`    | `/messages/:messageId/deliveries`      | its deliveries                                                  |
| `POST`   | `/messages/:messageId/replay`          | 202; again with its `webhook-id`, `{ endpointId }` for one      |
| `GET`    | `/deliveries/:deliveryId`              | one delivery                                                    |
| `GET`    | `/deliveries/:deliveryId/attempts`     | its tries still kept: status, duration, the start of the answer |

Lists answer `{ items, pagination }` and take `limit` (1 to 100) and `offset`, corrected rather
than refused. A URL the rules refuse or an event type that is not valid is 400 (`WebhookUrlInvalidError`,
`WebhookTypeInvalidError`); an input that does not fit its field (a `status` that is no delivery
status, a `limit` that is no number) is 422 `ValidationError`.

Another service calls the routes with `@Remote`, extending `WebhookEndpointApi` and
`WebhookDeliveryApi`.
