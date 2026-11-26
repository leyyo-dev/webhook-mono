import { container, DeveloperError, Token } from '@leyyo/core';
import { SqlBase, SqlDuplicateError, SqlQueryError, sqls, type SqlExecutor } from '@leyyo/sql';
import type {
  ClaimDueOptions,
  DeliveryFilter,
  DeliveryUpdate,
  EndpointPatch,
  PageRequest,
  StorePage,
  WebhookAttemptRecord,
  WebhookDeliveryRecord,
  WebhookEndpointRecord,
  WebhookMessageRecord,
  WebhookStore,
} from '@leyyo/webhook';
import { DIALECTS, type Dialect } from './dialects.ts';

/** Options of `sqlWebhookStore`. */
export interface SqlWebhookStoreOptions {
  /**
   * Creates the tables and their indexes whenever the store opens. Without it the schema step
   * `webhook` of `@leyyo/core` makes them (`leyyo run core.schema`, or at the start where
   * `schemaSteps.isOnStart` says so), and a missing table stops the start.
   */
  readonly shouldCreateTables?: boolean;
}

/** A SQL connection, given by its name in `sqls`, a DI token or the object itself (`prv.6.3`). */
export type SqlRef = string | Token<SqlBase> | SqlBase;

type Row = Record<string, unknown>;

/** Whether the value is a SQL connection. */
const isSql = (value: unknown): value is SqlBase => value instanceof SqlBase;

const ENDPOINT_COLUMNS = [
  'id',
  'owner',
  'url',
  'types',
  'status',
  'paused_until',
  'disabled_reason',
  'failure_streak',
  'failing_since',
  'description',
  'secret',
  'previous_secret',
  'previous_until',
  'created_at',
  'updated_at',
] as const;
const MESSAGE_COLUMNS = ['id', 'owner', 'event_type', 'body', 'msg_key', 'created_at'] as const;
const DELIVERY_COLUMNS = [
  'id',
  'message_id',
  'endpoint_id',
  'owner',
  'status',
  'attempt',
  'next_at',
  'claimed_by',
  'claimed_until',
  'last_status',
  'last_error',
  'done_at',
  'created_at',
] as const;
const ATTEMPT_COLUMNS = [
  'delivery_id',
  'attempt',
  'attempted_at',
  'endpoint_id',
  'duration_ms',
  'status',
  'error',
  'response_head',
] as const;

/** The column of each field of `EndpointPatch`, and whether it holds a time. */
const PATCH_COLUMNS: Readonly<
  Record<keyof EndpointPatch, readonly [string, 'time' | 'json' | 'value']>
> = {
  url: ['url', 'value'],
  types: ['types', 'json'],
  status: ['status', 'value'],
  pausedUntil: ['paused_until', 'time'],
  disabledReason: ['disabled_reason', 'value'],
  failureStreak: ['failure_streak', 'value'],
  failingSince: ['failing_since', 'time'],
  description: ['description', 'value'],
  secret: ['secret', 'value'],
  previousSecret: ['previous_secret', 'value'],
  previousUntil: ['previous_until', 'time'],
  updatedAt: ['updated_at', 'time'],
};

/** Not claimed at `{n}`: the claim is missing or ended. */
const isIdle = (n: number): string => `(claimed_until IS NULL OR claimed_until <= {${String(n)}})`;

/** `{from}`, `{from + 1}`, ... for a list of `count` values. */
const listOf = (from: number, count: number): string =>
  Array.from({ length: count }, (_, index) => `{${String(from + index)}}`).join(', ');

/** A field of a row when it has a value. */
const optional = <T>(key: string, value: T | null | undefined): Partial<Record<string, T>> =>
  value === undefined || value === null ? {} : { [key]: value };

/**
 * The store of webhooks on a SQL connection of `@leyyo/sql` (PostgreSQL, CockroachDB, YugabyteDB,
 * SQLite, MySQL, TiDB, SQL Server, Oracle, Spanner): the tables `webhook_endpoints`,
 * `webhook_messages`, `webhook_deliveries` and `webhook_attempts`. A claim and the write of a try
 * are conditional statements, so pods never send the same delivery twice at once.
 */
class SqlWebhookStore implements WebhookStore {
  private readonly _ref: SqlRef;
  private readonly _shouldCreateTables: boolean;
  private _db: SqlBase | undefined;
  private _dialect: Dialect | undefined;

  constructor(ref: SqlRef, options: SqlWebhookStoreOptions) {
    this._ref = ref;
    this._shouldCreateTables = options.shouldCreateTables ?? false;
  }

  get name(): string {
    return `sql:${this._db?.name ?? (typeof this._ref === 'string' ? this._ref : '?')}`;
  }

  /**
   * Resolves the connection and checks its database and the tables.
   * @throws {DeveloperError} `leyyo.webhook.sql.not-found`, `leyyo.webhook.sql.wrong-kind`,
   * `leyyo.webhook.sql.unsupported-database`, `leyyo.webhook.sql.missing-table`.
   */
  async open(): Promise<void> {
    const { db, d } = this._connect();
    if (this._shouldCreateTables) {
      for (const statement of d.ddl) {
        await db.execute(statement);
      }
    } else {
      await this._checkTables(db);
    }
  }

  planSchema(): Promise<readonly string[]> {
    return Promise.resolve(this._connect().d.ddl);
  }

  async applySchema(): Promise<void> {
    const { db, d } = this._connect();
    for (const statement of d.ddl) {
      await db.execute(statement);
    }
  }

  async addEndpoint(record: WebhookEndpointRecord): Promise<void> {
    const d = this._ready().d;
    await this._run(
      `INSERT INTO webhook_endpoints (${ENDPOINT_COLUMNS.join(', ')}) VALUES (${listOf(1, ENDPOINT_COLUMNS.length)})`,
      [
        record.id,
        record.owner,
        record.url,
        JSON.stringify(record.types),
        record.status,
        d.toTime(record.pausedUntil),
        record.disabledReason ?? null,
        record.failureStreak,
        d.toTime(record.failingSince),
        record.description ?? null,
        record.secret,
        record.previousSecret ?? null,
        d.toTime(record.previousUntil),
        d.toTime(record.createdAt),
        d.toTime(record.updatedAt),
      ],
    );
  }

  async findEndpoint(id: string): Promise<WebhookEndpointRecord | undefined> {
    const { rows } = await this._run(
      `SELECT ${ENDPOINT_COLUMNS.join(', ')} FROM webhook_endpoints WHERE id = {1}`,
      [id],
    );
    const [row] = rows;
    return row === undefined ? undefined : this._endpoint(row);
  }

  async updateEndpoint(
    id: string,
    patch: EndpointPatch,
  ): Promise<WebhookEndpointRecord | undefined> {
    const d = this._ready().d;
    const sets: string[] = [];
    const values: unknown[] = [];
    for (const [field, value] of Object.entries(patch) as [keyof EndpointPatch, unknown][]) {
      if (value === undefined) {
        continue;
      }
      const [column, kind] = PATCH_COLUMNS[field];
      values.push(
        value === null
          ? null
          : kind === 'time'
            ? d.toTime(value as string)
            : kind === 'json'
              ? JSON.stringify(value)
              : value,
      );
      sets.push(`${column} = {${String(values.length)}}`);
    }
    values.push(id);
    await this._run(
      `UPDATE webhook_endpoints SET ${sets.join(', ')} WHERE id = {${String(values.length)}}`,
      values,
    );
    return this.findEndpoint(id);
  }

  async removeEndpoint(id: string): Promise<boolean> {
    const { affected } = await this._run('DELETE FROM webhook_endpoints WHERE id = {1}', [id]);
    return affected > 0;
  }

  async listEndpoints(owner: string, page: PageRequest): Promise<StorePage<WebhookEndpointRecord>> {
    const d = this._ready().d;
    const { rows } = await this._run(
      `SELECT ${ENDPOINT_COLUMNS.join(', ')} FROM webhook_endpoints WHERE owner = {1} ` +
        `ORDER BY created_at, id ${d.page(2)}`,
      [owner, page.limit, page.offset],
    );
    return {
      items: rows.map((r) => this._endpoint(r)),
      total: await this._count('webhook_endpoints', 'owner = {1}', [owner]),
    };
  }

  async endpointsOf(owner: string): Promise<readonly WebhookEndpointRecord[]> {
    const { rows } = await this._run(
      `SELECT ${ENDPOINT_COLUMNS.join(', ')} FROM webhook_endpoints ` +
        "WHERE owner = {1} AND status <> 'disabled'",
      [owner],
    );
    return rows.map((r) => this._endpoint(r));
  }

  async addMessage(
    message: WebhookMessageRecord,
    deliveries: readonly WebhookDeliveryRecord[],
  ): Promise<'added' | 'kept'> {
    const { db, d } = this._ready();
    const insert = `INTO webhook_messages (${MESSAGE_COLUMNS.join(', ')}) VALUES (${listOf(1, MESSAGE_COLUMNS.length)})`;
    const values = [
      message.id,
      message.owner,
      message.type,
      message.body,
      message.key ?? null,
      d.toTime(message.createdAt),
    ];
    try {
      return await db.transaction(async (tx) => {
        if (d.insertIgnore !== undefined) {
          const { affected } = await this._run(`${d.insertIgnore} ${insert.slice(5)}`, values, tx);
          if (affected === 0) {
            return 'kept';
          }
        } else {
          await this._run(`INSERT ${insert}`, values, tx);
        }
        for (const delivery of deliveries) {
          await this._insertDelivery(delivery, tx);
        }
        return 'added';
      });
    } catch (e) {
      if (e instanceof SqlDuplicateError) {
        return 'kept';
      }
      throw e;
    }
  }

  async findMessage(id: string): Promise<WebhookMessageRecord | undefined> {
    const { rows } = await this._run(
      `SELECT ${MESSAGE_COLUMNS.join(', ')} FROM webhook_messages WHERE id = {1}`,
      [id],
    );
    const [row] = rows;
    if (row === undefined) {
      return undefined;
    }
    const d = this._ready().d;
    return {
      id: row['id'] as string,
      owner: row['owner'] as string,
      type: row['event_type'] as string,
      body: await this._textOf(row['body']),
      ...optional('key', row['msg_key'] as string | null),
      createdAt: d.fromTime(row['created_at']) ?? '',
    };
  }

  async addDelivery(record: WebhookDeliveryRecord): Promise<void> {
    await this._insertDelivery(record);
  }

  /** Inserts a delivery, in the transaction when one is given. */
  private async _insertDelivery(record: WebhookDeliveryRecord, tx?: SqlExecutor): Promise<void> {
    const d = this._ready().d;
    await this._run(
      `INSERT INTO webhook_deliveries (${DELIVERY_COLUMNS.join(', ')}) VALUES (${listOf(1, DELIVERY_COLUMNS.length)})`,
      [
        record.id,
        record.messageId,
        record.endpointId,
        record.owner,
        record.status,
        record.attempt,
        d.toTime(record.nextAt),
        record.claimedBy ?? null,
        d.toTime(record.claimedUntil),
        d.toNullableInt(record.lastStatus),
        record.lastError ?? null,
        d.toTime(record.doneAt),
        d.toTime(record.createdAt),
      ],
      tx,
    );
  }

  async findDelivery(id: string): Promise<WebhookDeliveryRecord | undefined> {
    const { rows } = await this._run(
      `SELECT ${DELIVERY_COLUMNS.join(', ')} FROM webhook_deliveries WHERE id = {1}`,
      [id],
    );
    const [row] = rows;
    return row === undefined ? undefined : this._delivery(row);
  }

  async claimDue(options: ClaimDueOptions): Promise<readonly WebhookDeliveryRecord[]> {
    const d = this._ready().d;
    const now = d.toTime(options.now);
    const until = d.toTime(options.until);
    const limit = Math.max(0, options.limit);
    const rows =
      d.claimDue === undefined
        ? await this._claimInSteps(now, until, limit, options.owner)
        : (await this._run(d.claimDue, [now, limit, options.owner, until])).rows;
    // The rows keep no order: the oldest first, as the claim chose them.
    return rows
      .map((r) => this._delivery(r))
      .sort(
        (a, b) =>
          Date.parse(a.nextAt ?? '') - Date.parse(b.nextAt ?? '') || a.id.localeCompare(b.id),
      );
  }

  async postpone(id: string, owner: string, nextAt: Date): Promise<void> {
    const d = this._ready().d;
    await this._run(
      'UPDATE webhook_deliveries SET next_at = {1}, claimed_by = NULL, claimed_until = NULL ' +
        'WHERE id = {2} AND claimed_by = {3}',
      [d.toTime(nextAt), id, owner],
    );
  }

  async finishTry(
    id: string,
    owner: string,
    update: DeliveryUpdate,
    attempt: WebhookAttemptRecord,
  ): Promise<boolean> {
    const { db, d } = this._ready();
    return db.transaction(async (tx) => {
      const { affected } = await this._run(
        'UPDATE webhook_deliveries SET status = {1}, attempt = {2}, next_at = {3}, last_status = {4}, ' +
          'last_error = {5}, done_at = {6}, claimed_by = NULL, claimed_until = NULL ' +
          'WHERE id = {7} AND claimed_by = {8}',
        [
          update.status,
          update.attempt,
          d.toTime(update.nextAt),
          d.toNullableInt(update.lastStatus),
          update.lastError ?? null,
          d.toTime(update.doneAt),
          id,
          owner,
        ],
        tx,
      );
      if (affected === 0) {
        return false;
      }
      await this._run(
        `INSERT INTO webhook_attempts (${ATTEMPT_COLUMNS.join(', ')}) VALUES (${listOf(1, ATTEMPT_COLUMNS.length)})`,
        [
          attempt.deliveryId,
          attempt.attempt,
          d.toTime(attempt.at),
          attempt.endpointId,
          attempt.durationMs,
          d.toNullableInt(attempt.status),
          attempt.error ?? null,
          attempt.responseHead ?? null,
        ],
        tx,
      );
      return true;
    });
  }

  async listDeliveries(
    filter: DeliveryFilter,
    page: PageRequest,
  ): Promise<StorePage<WebhookDeliveryRecord>> {
    const d = this._ready().d;
    const parts: string[] = [];
    const values: unknown[] = [];
    for (const [column, value] of [
      ['owner', filter.owner],
      ['endpoint_id', filter.endpointId],
      ['message_id', filter.messageId],
      ['status', filter.status],
    ] as const) {
      if (value !== undefined) {
        values.push(value);
        parts.push(`${column} = {${String(values.length)}}`);
      }
    }
    const where = parts.length === 0 ? '1 = 1' : parts.join(' AND ');
    const { rows } = await this._run(
      `SELECT ${DELIVERY_COLUMNS.join(', ')} FROM webhook_deliveries WHERE ${where} ` +
        `ORDER BY created_at DESC, id ${d.page(values.length + 1)}`,
      [...values, page.limit, page.offset],
    );
    return {
      items: rows.map((r) => this._delivery(r)),
      total: await this._count('webhook_deliveries', where, values),
    };
  }

  async listAttempts(deliveryId: string): Promise<readonly WebhookAttemptRecord[]> {
    const d = this._ready().d;
    const { rows } = await this._run(
      `SELECT ${ATTEMPT_COLUMNS.join(', ')} FROM webhook_attempts WHERE delivery_id = {1} ` +
        'ORDER BY attempt, attempted_at',
      [deliveryId],
    );
    const attempts: WebhookAttemptRecord[] = [];
    for (const row of rows) {
      const head = row['response_head'];
      attempts.push({
        deliveryId: row['delivery_id'] as string,
        endpointId: row['endpoint_id'] as string,
        attempt: Number(row['attempt']),
        at: d.fromTime(row['attempted_at']) ?? '',
        durationMs: Number(row['duration_ms']),
        ...optional('status', row['status'] === null ? null : Number(row['status'])),
        ...optional('error', row['error'] as string | null),
        ...optional('responseHead', head === null ? null : await this._textOf(head)),
      });
    }
    return attempts;
  }

  async pruneAttempts(before: Date): Promise<number> {
    const d = this._ready().d;
    const { affected } = await this._run('DELETE FROM webhook_attempts WHERE attempted_at < {1}', [
      d.toTime(before),
    ]);
    return affected;
  }

  /**
   * The claim of a database without one statement that marks and returns rows: the due ids, a
   * conditional mark of them (one another pod took in between is not due any more), and the rows
   * this round marked.
   */
  private async _claimInSteps(
    now: unknown,
    until: unknown,
    limit: number,
    owner: string,
  ): Promise<Row[]> {
    const d = this._ready().d;
    const due = await this._run(d.dueIds, [now, limit]);
    const ids = due.rows.map((r) => r['id']);
    if (ids.length === 0) {
      return [];
    }
    await this._run(
      'UPDATE webhook_deliveries SET claimed_by = {2}, claimed_until = {3} ' +
        `WHERE status IN ('pending', 'failed') AND next_at <= {1} AND ${isIdle(1)} ` +
        `AND id IN (${listOf(4, ids.length)})`,
      [now, owner, until, ...ids],
    );
    const { rows } = await this._run(
      `SELECT ${DELIVERY_COLUMNS.join(', ')} FROM webhook_deliveries ` +
        `WHERE claimed_by = {1} AND claimed_until = {2} AND id IN (${listOf(3, ids.length)})`,
      [owner, until, ...ids],
    );
    return rows;
  }

  /** How many rows of a table match. */
  private async _count(table: string, where: string, values: readonly unknown[]): Promise<number> {
    const { rows } = await this._run(
      `SELECT COUNT(*) AS total FROM ${table} WHERE ${where}`,
      values,
    );
    return Number(rows[0]?.['total'] ?? 0);
  }

  /**
   * The text of a long column: a string, or a LOB of the driver (Oracle's CLOB) read whole.
   */
  private async _textOf(value: unknown): Promise<string> {
    if (typeof value === 'string') {
      return value;
    }
    const lob = value as { getData?: () => Promise<unknown> } | null;
    if (typeof lob?.getData === 'function') {
      return String(await lob.getData());
    }
    return typeof value === 'number' || typeof value === 'bigint' ? String(value) : '';
  }

  private _endpoint(row: Row): WebhookEndpointRecord {
    const d = this._ready().d;
    return {
      id: row['id'] as string,
      owner: row['owner'] as string,
      url: row['url'] as string,
      types: JSON.parse(row['types'] as string) as string[],
      status: row['status'] as WebhookEndpointRecord['status'],
      ...optional('pausedUntil', d.fromTime(row['paused_until'])),
      ...optional('disabledReason', row['disabled_reason'] as string | null),
      failureStreak: Number(row['failure_streak']),
      ...optional('failingSince', d.fromTime(row['failing_since'])),
      ...optional('description', row['description'] as string | null),
      secret: row['secret'] as string,
      ...optional('previousSecret', row['previous_secret'] as string | null),
      ...optional('previousUntil', d.fromTime(row['previous_until'])),
      createdAt: d.fromTime(row['created_at']) ?? '',
      updatedAt: d.fromTime(row['updated_at']) ?? '',
    };
  }

  private _delivery(row: Row): WebhookDeliveryRecord {
    const d = this._ready().d;
    return {
      id: row['id'] as string,
      messageId: row['message_id'] as string,
      endpointId: row['endpoint_id'] as string,
      owner: row['owner'] as string,
      status: row['status'] as WebhookDeliveryRecord['status'],
      attempt: Number(row['attempt']),
      ...optional('nextAt', d.fromTime(row['next_at'])),
      ...optional('claimedBy', row['claimed_by'] as string | null),
      ...optional('claimedUntil', d.fromTime(row['claimed_until'])),
      ...optional(
        'lastStatus',
        row['last_status'] === null || row['last_status'] === undefined
          ? null
          : Number(row['last_status']),
      ),
      ...optional('lastError', row['last_error'] as string | null),
      ...optional('doneAt', d.fromTime(row['done_at'])),
      createdAt: d.fromTime(row['created_at']) ?? '',
    };
  }

  /**
   * Runs a statement written with `{n}` markers, in the database's placeholders; the rows come
   * with lower-case keys (Oracle gives them in upper case).
   */
  private async _run(
    sql: string,
    values: readonly unknown[],
    tx?: SqlExecutor,
  ): Promise<{ readonly affected: number; readonly rows: Row[] }> {
    const { db, d } = this._ready();
    const rendered = d.render(sql, values);
    const result = await (tx ?? db).execute(rendered.sql, rendered.params);
    return {
      affected: result.affected,
      rows: result.rows.map((r) =>
        Object.fromEntries(Object.entries(r as Row).map(([k, v]) => [k.toLowerCase(), v])),
      ),
    };
  }

  /**
   * The connection of the reference and the dialect of its database, resolved once.
   * @throws {DeveloperError} `leyyo.webhook.sql.unsupported-database` and those of `_resolve`.
   */
  private _connect(): { readonly db: SqlBase; readonly d: Dialect } {
    if (this._db !== undefined && this._dialect !== undefined) {
      return { db: this._db, d: this._dialect };
    }
    const db = this._resolve();
    const dialect = DIALECTS[db.tech];
    if (dialect === undefined) {
      const supported = Object.keys(DIALECTS).join(', ');
      throw new DeveloperError(
        'leyyo.webhook.sql.unsupported-database',
        `The SQL store of webhooks supports ${supported}, not ${db.tech}`,
        {
          database: db.name,
          tech: db.tech,
          hint: `The store writes SQL of its own per database; it has it for ${supported} only.`,
          fix: 'Give a connection of a supported database, or use @leyyo/webhook-document.',
        },
      );
    }
    this._db = db;
    this._dialect = dialect;
    return { db, d: dialect };
  }

  private _ready(): { readonly db: SqlBase; readonly d: Dialect } {
    if (this._db === undefined || this._dialect === undefined) {
      throw new DeveloperError(
        'leyyo.webhook.sql.not-open',
        'The SQL store is used before open()',
        {
          store: this.name,
          hint: 'webhooks opens its store before the first use; a store used directly must be opened first.',
          fix: 'await store.open() before using it, or give it to webhooks.use(store).',
        },
      );
    }
    return { db: this._db, d: this._dialect };
  }

  /** The connection of the reference (`prv.6.3`). */
  private _resolve(): SqlBase {
    const ref = this._ref;
    if (typeof ref === 'string') {
      const found = sqls.find(ref);
      if (found === undefined) {
        throw new DeveloperError(
          'leyyo.webhook.sql.not-found',
          `No SQL connection is named "${ref}"; attach it before the application starts`,
          {
            name: ref,
            hint: 'A name is looked up in the pool of SQL connections (sqls) when the store opens.',
            fix: `Create the connection with the name "${ref}" (e.g. SqlPostgres.named('${ref}').configure(...)), or pass the connection itself.`,
          },
        );
      }
      return found;
    }
    const value: unknown = ref instanceof Token ? container.get(ref) : ref;
    if (!isSql(value)) {
      throw new DeveloperError('leyyo.webhook.sql.wrong-kind', 'The store takes a SQL connection', {
        given: typeof value,
        hint: 'sqlWebhookStore takes a connection of @leyyo/sql: its name in sqls, its token or the object.',
        fix: "sqlWebhookStore('main'), or the connection .attach() returned.",
      });
    }
    return value;
  }

  /** Checks that the tables have every column the store uses. */
  private async _checkTables(db: SqlBase): Promise<void> {
    try {
      for (const [table, columns] of [
        ['webhook_endpoints', ENDPOINT_COLUMNS],
        ['webhook_messages', MESSAGE_COLUMNS],
        ['webhook_deliveries', DELIVERY_COLUMNS],
        ['webhook_attempts', ATTEMPT_COLUMNS],
      ] as const) {
        await this._run(`SELECT ${columns.join(', ')} FROM ${table} WHERE 1 = 0`, []);
      }
    } catch (e) {
      if (e instanceof SqlQueryError) {
        const error = new DeveloperError(
          'leyyo.webhook.sql.missing-table',
          'The tables of webhooks are missing or lack columns; make them with the schema step webhook (README) or set shouldCreateTables',
          {
            database: db.name,
            hint: 'The store reads and writes webhook_endpoints, webhook_messages, webhook_deliveries and webhook_attempts; it does not create them unless asked.',
            fix: "Run the schema step webhook (leyyo run core.schema), or let the store create them: sqlWebhookStore('main', { shouldCreateTables: true }).",
          },
        );
        error.$causes.push(e);
        throw error;
      }
      throw e;
    }
  }
}

/**
 * The store of webhooks on a SQL connection, given by name, token or object (`prv.6.3`):
 * `webhooks.use(sqlWebhookStore('main', { shouldCreateTables: true }))`.
 */
export function sqlWebhookStore(ref: SqlRef, options: SqlWebhookStoreOptions = {}): WebhookStore {
  return new SqlWebhookStore(ref, options);
}
