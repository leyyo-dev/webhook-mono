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
 ░███████  ░████████░██
░██       ░██    ░██░██
 ░███████ ░██    ░██░██
       ░██░██   ░███░██
 ░███████  ░█████░██░██
                 ░██
                 ░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 webhook
🟩 sql
🟩 database
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/webhook-sql

The store of `@leyyo/webhook` on a SQL connection of `@leyyo/sql`: endpoints, messages,
deliveries and attempts in four tables, claimed by one pod at a time.

| Database    | `tech`        | Driver                      | Times                  | Claim                        |
| ----------- | ------------- | --------------------------- | ---------------------- | ---------------------------- |
| PostgreSQL  | `postgres`    | `@leyyo/sql-postgres`       | `TIMESTAMPTZ`          | one statement, `SKIP LOCKED` |
| CockroachDB | `cockroachdb` | `@leyyo/newsql-cockroachdb` | `TIMESTAMPTZ`          | one statement, `SKIP LOCKED` |
| YugabyteDB  | `yugabytedb`  | `@leyyo/newsql-yugabytedb`  | `TIMESTAMPTZ`          | one statement, `SKIP LOCKED` |
| SQLite      | `sqlite`      | `@leyyo/sql-sqlite`         | ISO 8601 text          | one statement                |
| MySQL       | `mysql`       | `@leyyo/sql-mysql`          | epoch ms, `BIGINT`     | in steps                     |
| TiDB        | `tidb`        | `@leyyo/newsql-tidb`        | epoch ms, `BIGINT`     | in steps                     |
| SQL Server  | `mssql`       | `@leyyo/sql-mssql`          | epoch ms, `BIGINT`     | in steps                     |
| Oracle 23ai | `oracle`      | `@leyyo/sql-oracle`         | epoch ms, `NUMBER(19)` | in steps                     |
| Spanner     | `spanner`     | `@leyyo/newsql-spanner`     | `TIMESTAMP`            | in steps                     |

Another database stops the start (`leyyo.webhook.sql.unsupported-database`).

## Setup

```ts
import { webhooks } from '@leyyo/webhook';
import { sqlWebhookStore } from '@leyyo/webhook-sql';

webhooks.use(sqlWebhookStore('main')); // a name in sqls, a token, or the connection itself
```

The tables are made by the schema step `webhook` (`leyyo run core.schema`, or at the start where
`WEBHOOK_SCHEMA_ON_START` / `SCHEMA_ON_START` says so); without them the store refuses to open
(`leyyo.webhook.sql.missing-table`). `sqlWebhookStore('main', { shouldCreateTables: true })` makes
them whenever it opens, for development and tests. `store.planSchema()` gives the statements of
the database.

## Tables

| Table                | Key                                      | What it holds                                              |
| -------------------- | ---------------------------------------- | ---------------------------------------------------------- |
| `webhook_endpoints`  | `id`                                     | the endpoints; `types` as JSON text, the secrets protected |
| `webhook_messages`   | `id`                                     | the messages; `body` exactly as sent (a CLOB on Oracle)    |
| `webhook_deliveries` | `id`                                     | a message on its way to an endpoint, with its claim        |
| `webhook_attempts`   | `delivery_id`, `attempt`, `attempted_at` | the tries, removed after `attemptTtlMs`                    |

Indexes: `ix_webhook_endpoints_owner` (owner, created_at, id), `ix_webhook_deliveries_due`
(next_at, id), `ix_webhook_deliveries_owner`, `_endpoint`, `_message`, `ix_webhook_attempts_at`.

## How it works

- A message and its deliveries are written in one transaction; a second message of the same id (a
  key used again) writes nothing (`kept`). Spanner uses `INSERT OR IGNORE`, the others the
  database's duplicate key.
- A claim takes the due deliveries (`pending` or `failed`, `next_at` passed, no claim that holds).
  PostgreSQL and its kin, and SQLite, do it in one statement; the others read the due ids, mark them
  with a conditional update, and read back the rows this pod marked, so two pods never get the
  same row.
- The write of a try (the delivery's new state and its attempt) is one transaction, and only the
  pod that holds the claim writes it.

## Tests

`webhookStoreSuite` of `@leyyo/webhook/testing/suite` runs on SQLite in memory always, and on every
database whose variables are set (`SQL_POSTGRES_HOST`, `SQL_MYSQL_HOST`, `SQL_MSSQL_HOST`,
`SQL_ORACLE_HOST`, `NEWSQL_COCKROACHDB_HOST`, `NEWSQL_YUGABYTEDB_HOST`, `NEWSQL_TIDB_HOST`,
`SPANNER_EMULATOR_HOST`, with the other keys of the leyyo catalog,
`test-containers/README.md` of leyyo/docker-compose).
