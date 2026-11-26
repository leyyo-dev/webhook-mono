import type { SqlParams } from '@leyyo/sql';

/**
 * What differs between the databases. Statements are written once with `{n}` for the n-th value
 * (from 1, any number of times); `render` turns them into the database's own placeholders.
 */
export interface Dialect {
  /** The statement with the database's placeholders, and its parameters. */
  readonly render: (sql: string, values: readonly unknown[]) => { sql: string; params: SqlParams };
  /** A value to write into a time column. */
  readonly toTime: (value: Date | string | undefined) => unknown;
  /** The ISO 8601 text of a time column's value. */
  readonly fromTime: (value: unknown) => string | undefined;
  /**
   * A value of an integer column that may be null (an HTTP status). Spanner sends a null as a
   * STRING, which an INT64 column refuses, so there the column is text and the value its digits.
   */
  readonly toNullableInt: (value: number | undefined) => unknown;
  /** The ids of at most `{2}` deliveries due at `{1}`, the oldest first. */
  readonly dueIds: string;
  /**
   * An insert that skips a taken id and says so by touching no row; without it the store lets
   * the database refuse the duplicate key. Spanner answers a failing statement slowly and its
   * client tries it again, so it never takes the error path.
   */
  readonly insertIgnore?: string;
  /** The end of an ordered select that gives `{n}` rows after skipping `{n+1}` (`page(n)`). */
  readonly page: (n: number) => string;
  /**
   * The claim in one statement that marks and returns the due deliveries (`{1}` now, `{2}` the
   * limit, `{3}` the owner, `{4}` until); without it the store claims in three steps.
   */
  readonly claimDue?: string;
  /** The statements that create the tables and their indexes when they are missing. */
  readonly ddl: readonly string[];
}

const MARKER = /\{(\d+)\}/g;

/** The values of the markers in the order they stand, for `?` placeholders. */
const inOrder = (sql: string, values: readonly unknown[]): unknown[] =>
  [...sql.matchAll(MARKER)].map((m) => values[Number(m[1]) - 1]);

/** The ISO 8601 text of a time a driver gives back as a `Date` or as text. */
const isoOf = (value: unknown): string | undefined =>
  value === null || value === undefined
    ? undefined
    : new Date(value as string | Date).toISOString();

/** Times as epoch milliseconds: the same moment whatever the zone of the server or the session. */
const epochOf = (value: Date | string | undefined): number | null =>
  value === undefined ? null : new Date(value).getTime();

/** The ISO 8601 text of epoch milliseconds. */
const fromEpoch = (value: unknown): string | undefined =>
  value === null || value === undefined ? undefined : new Date(Number(value)).toISOString();

/** A nullable integer as it is. */
const intOrNull = (value: number | undefined): unknown => value ?? null;

/** Due and not claimed at `{1}`. */
const DUE =
  "status IN ('pending', 'failed') AND next_at <= {1} AND (claimed_until IS NULL OR claimed_until <= {1})";
const DUE_ORDER = 'ORDER BY next_at, id';

/** The tables in the types of a database: text, long text, a time, an integer. */
interface Types {
  readonly id: string;
  readonly text: string;
  readonly long: string;
  readonly time: string;
  readonly int: string;
  /** An integer that may be null. */
  readonly nint?: string;
}

/** `CREATE TABLE` of the four tables, in the types given. */
const tables = (t: Types, ifMissing: (table: string, body: string) => string): string[] => [
  ifMissing(
    'webhook_endpoints',
    `id ${t.id} NOT NULL PRIMARY KEY, owner ${t.id} NOT NULL, url ${t.text} NOT NULL, ` +
      `types ${t.text} NOT NULL, status ${t.id} NOT NULL, paused_until ${t.time}, ` +
      `disabled_reason ${t.id}, failure_streak ${t.int} NOT NULL, failing_since ${t.time}, ` +
      `description ${t.text}, secret ${t.text} NOT NULL, previous_secret ${t.text}, ` +
      `previous_until ${t.time}, created_at ${t.time} NOT NULL, updated_at ${t.time} NOT NULL`,
  ),
  ifMissing(
    'webhook_messages',
    `id ${t.id} NOT NULL PRIMARY KEY, owner ${t.id} NOT NULL, event_type ${t.id} NOT NULL, ` +
      `body ${t.long} NOT NULL, msg_key ${t.text}, created_at ${t.time} NOT NULL`,
  ),
  ifMissing(
    'webhook_deliveries',
    `id ${t.id} NOT NULL PRIMARY KEY, message_id ${t.id} NOT NULL, endpoint_id ${t.id} NOT NULL, ` +
      `owner ${t.id} NOT NULL, status ${t.id} NOT NULL, attempt ${t.int} NOT NULL, ` +
      `next_at ${t.time}, claimed_by ${t.id}, claimed_until ${t.time}, last_status ${t.nint ?? t.int}, ` +
      `last_error ${t.text}, done_at ${t.time}, created_at ${t.time} NOT NULL`,
  ),
  ifMissing(
    'webhook_attempts',
    `delivery_id ${t.id} NOT NULL, attempt ${t.int} NOT NULL, attempted_at ${t.time} NOT NULL, ` +
      `endpoint_id ${t.id} NOT NULL, duration_ms ${t.int} NOT NULL, status ${t.nint ?? t.int}, ` +
      `error ${t.text}, response_head ${t.long}, PRIMARY KEY (delivery_id, attempt, attempted_at)`,
  ),
];

/** The indexes, `CREATE INDEX ... name ON table (columns)` with the database's guard. */
const INDEXES: readonly (readonly [string, string, string])[] = [
  ['ix_webhook_endpoints_owner', 'webhook_endpoints', 'owner, created_at, id'],
  ['ix_webhook_deliveries_due', 'webhook_deliveries', 'next_at, id'],
  ['ix_webhook_deliveries_owner', 'webhook_deliveries', 'owner, created_at'],
  ['ix_webhook_deliveries_endpoint', 'webhook_deliveries', 'endpoint_id, created_at'],
  ['ix_webhook_deliveries_message', 'webhook_deliveries', 'message_id'],
  ['ix_webhook_attempts_at', 'webhook_attempts', 'attempted_at'],
];

const ifNotExists = (table: string, body: string): string =>
  `CREATE TABLE IF NOT EXISTS ${table} (${body})`;
const indexesIfNotExists = (): string[] =>
  INDEXES.map(
    ([name, table, columns]) => `CREATE INDEX IF NOT EXISTS ${name} ON ${table} (${columns})`,
  );

/** PostgreSQL and the databases that speak it (CockroachDB, YugabyteDB). */
const postgres: Dialect = {
  /** The end of a page of rows. */
  page: (n) => `LIMIT {${String(n)}} OFFSET {${String(n + 1)}}`,
  /** The statement in the database's placeholders. */
  render: (sql, values) => ({ sql: sql.replace(MARKER, '$$$1'), params: [...values] }),
  /** A time as the column keeps it. */
  toTime: (value) => (value === undefined ? null : new Date(value)),
  fromTime: isoOf,
  toNullableInt: intOrNull,
  dueIds: `SELECT id FROM webhook_deliveries WHERE ${DUE} ${DUE_ORDER} LIMIT {2}`,
  // SKIP LOCKED: pods that claim at the same time take different deliveries instead of waiting.
  claimDue:
    'UPDATE webhook_deliveries SET claimed_by = {3}, claimed_until = {4} WHERE id IN (' +
    `SELECT id FROM webhook_deliveries WHERE ${DUE} ${DUE_ORDER} LIMIT {2} FOR UPDATE SKIP LOCKED) RETURNING *`,
  ddl: [
    ...tables(
      { id: 'TEXT', text: 'TEXT', long: 'TEXT', time: 'TIMESTAMPTZ', int: 'INTEGER' },
      ifNotExists,
    ),
    ...indexesIfNotExists(),
  ],
};

const sqlite: Dialect = {
  /** The end of a page of rows. */
  page: (n) => `LIMIT {${String(n)}} OFFSET {${String(n + 1)}}`,
  // Numbered (`?N`): statements refer to some values twice.
  /** The statement in the database's placeholders. */
  render: (sql, values) => ({ sql: sql.replace(MARKER, '?$1'), params: [...values] }),
  // ISO 8601 text, the form of toISOString, so times compare as text.
  /** A time as the column keeps it. */
  toTime: (value) => (value === undefined ? null : new Date(value).toISOString()),
  fromTime: isoOf,
  toNullableInt: intOrNull,
  dueIds: `SELECT id FROM webhook_deliveries WHERE ${DUE} ${DUE_ORDER} LIMIT {2}`,
  // SQLite has one writer at a time, so the statement is atomic as it is.
  claimDue:
    'UPDATE webhook_deliveries SET claimed_by = {3}, claimed_until = {4} WHERE id IN (' +
    `SELECT id FROM webhook_deliveries WHERE ${DUE} ${DUE_ORDER} LIMIT {2}) RETURNING *`,
  ddl: [
    ...tables(
      { id: 'TEXT', text: 'TEXT', long: 'TEXT', time: 'TEXT', int: 'INTEGER' },
      ifNotExists,
    ),
    ...indexesIfNotExists(),
  ],
};

/** MySQL and TiDB: `?` placeholders, a value per place; indexes inside the table. */
const mysql: Dialect = {
  /** The end of a page of rows. */
  page: (n) => `LIMIT {${String(n)}} OFFSET {${String(n + 1)}}`,
  /** The statement in the database's placeholders. */
  render: (sql, values) => ({ sql: sql.replace(MARKER, '?'), params: inOrder(sql, values) }),
  toTime: epochOf,
  fromTime: fromEpoch,
  toNullableInt: intOrNull,
  dueIds: `SELECT id FROM webhook_deliveries WHERE ${DUE} ${DUE_ORDER} LIMIT {2}`,
  ddl: tables(
    { id: 'VARCHAR(191)', text: 'TEXT', long: 'MEDIUMTEXT', time: 'BIGINT', int: 'INT' },
    (table, body) => {
      const indexes = INDEXES.filter(([, t]) => t === table)
        .map(([name, , columns]) => `, INDEX ${name} (${columns})`)
        .join('');
      return `CREATE TABLE IF NOT EXISTS ${table} (${body}${indexes})`;
    },
  ),
};

/** SQL Server: an array binds `@p0`, `@p1`, ... */
const mssql: Dialect = {
  /** The end of a page of rows. */
  page: (n) => `OFFSET {${String(n + 1)}} ROWS FETCH NEXT {${String(n)}} ROWS ONLY`,
  /** The statement in the database's placeholders. */
  render: (sql, values) => ({
    sql: sql.replace(MARKER, (_, n: string) => `@p${String(Number(n) - 1)}`),
    params: [...values],
  }),
  toTime: epochOf,
  fromTime: fromEpoch,
  toNullableInt: intOrNull,
  dueIds: `SELECT TOP ({2}) id FROM webhook_deliveries WHERE ${DUE} ${DUE_ORDER}`,
  ddl: [
    ...tables(
      {
        id: 'NVARCHAR(191)',
        text: 'NVARCHAR(MAX)',
        long: 'NVARCHAR(MAX)',
        time: 'BIGINT',
        int: 'INT',
      },
      (table, body) => `IF OBJECT_ID(N'${table}', N'U') IS NULL CREATE TABLE ${table} (${body})`,
    ),
    ...INDEXES.map(
      ([name, table, columns]) =>
        `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'${name}') CREATE INDEX ${name} ON ${table} (${columns})`,
    ),
  ],
};

/** Oracle Database 23ai: named binds `:p1`, ...; the long texts are CLOBs. */
const oracle: Dialect = {
  /** The end of a page of rows. */
  page: (n) => `OFFSET {${String(n + 1)}} ROWS FETCH NEXT {${String(n)}} ROWS ONLY`,
  /** The statement in the database's placeholders. */
  render: (sql, values) => ({
    sql: sql.replace(MARKER, ':p$1'),
    params: Object.fromEntries(values.map((v, index) => [`p${String(index + 1)}`, v])),
  }),
  toTime: epochOf,
  fromTime: fromEpoch,
  toNullableInt: intOrNull,
  dueIds: `SELECT id FROM webhook_deliveries WHERE ${DUE} ${DUE_ORDER} FETCH FIRST {2} ROWS ONLY`,
  ddl: [
    ...tables(
      {
        id: 'VARCHAR2(191)',
        text: 'VARCHAR2(4000)',
        long: 'CLOB',
        time: 'NUMBER(19)',
        int: 'NUMBER(10)',
      },
      ifNotExists,
    ),
    ...indexesIfNotExists(),
  ],
};

/**
 * Spanner (GoogleSQL): named parameters `@p1`, ... given as an object; times are `TIMESTAMP`. No
 * `SKIP LOCKED`, so it claims in steps; the primary key stands after the columns.
 */
const spanner: Dialect = {
  insertIgnore: 'INSERT OR IGNORE INTO',
  /** The end of a page of rows. */
  page: (n) => `LIMIT {${String(n)}} OFFSET {${String(n + 1)}}`,
  /** The statement in the database's placeholders. */
  render: (sql, values) => ({
    sql: sql.replace(MARKER, '@p$1'),
    params: Object.fromEntries(values.map((v, index) => [`p${String(index + 1)}`, v])),
  }),
  /** A time as the column keeps it. */
  toTime: (value) => (value === undefined ? null : new Date(value)),
  fromTime: isoOf,
  /**
   *
   */
  toNullableInt: (value) => (value === undefined ? null : String(value)),
  dueIds: `SELECT id FROM webhook_deliveries WHERE ${DUE} ${DUE_ORDER} LIMIT {2}`,
  ddl: [
    ...tables(
      {
        id: 'STRING(MAX)',
        text: 'STRING(MAX)',
        long: 'STRING(MAX)',
        time: 'TIMESTAMP',
        int: 'INT64',
        nint: 'STRING(MAX)',
      },
      (table, body) => {
        // Spanner takes the primary key after the closing parenthesis.
        const key = /, PRIMARY KEY \(([^)]+)\)$/.exec(body);
        const columns = body
          .replace(/, PRIMARY KEY \([^)]+\)$/, '')
          .replace(' NOT NULL PRIMARY KEY', ' NOT NULL');
        return `CREATE TABLE IF NOT EXISTS ${table} (${columns}) PRIMARY KEY (${key?.[1] ?? 'id'})`;
      },
    ),
    ...indexesIfNotExists(),
  ],
};

/** The dialects by the `tech` of a connection. */
export const DIALECTS: Readonly<Record<string, Dialect>> = {
  postgres,
  cockroachdb: postgres,
  yugabytedb: postgres,
  sqlite,
  mysql,
  tidb: mysql,
  mssql,
  oracle,
  spanner,
};
