import { afterAll, afterEach, beforeAll, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { sqls, type SqlBase, type SqlServerOptions } from '@leyyo/sql';
import { NewsqlCockroachdb } from '@leyyo/newsql-cockroachdb';
import { NewsqlSpanner } from '@leyyo/newsql-spanner';
import { spanner } from '@leyyo/newsql-spanner/sdk';
import { NewsqlTidb } from '@leyyo/newsql-tidb';
import { NewsqlYugabytedb } from '@leyyo/newsql-yugabytedb';
import { SqlMssql } from '@leyyo/sql-mssql';
import { SqlMysql } from '@leyyo/sql-mysql';
import { SqlOracle } from '@leyyo/sql-oracle';
import { SqlPostgres } from '@leyyo/sql-postgres';
import { SqlSqlite } from '@leyyo/sql-sqlite';
import { webhookStoreSuite } from '@leyyo/webhook/testing/suite';
import { sqlWebhookStore } from '@leyyo/webhook-sql';
import { testMatch, testTool } from '@leyyo/core/testing';

afterEach(async () => {
  // The Spanner connection is the file's own (its block below closes it).
  for (const db of sqls.list().filter((i) => i.name !== 'webhook-spanner')) {
    await db.close();
  }
  sqls.$testReset();
});

let count = 0;
const sqlite = async (): Promise<SqlSqlite> => {
  count++;
  const db = SqlSqlite.create(`webhook-${String(count)}`)
    .configure({ file: ':memory:' })
    .attach();
  await db.connect();
  return db;
};

// SQLite runs in memory, so the shared suite always runs.
webhookStoreSuite('sqlite', async () => {
  const store = sqlWebhookStore(await sqlite(), { shouldCreateTables: true });
  await store.open();
  return store;
});

/** A database of the leyyo catalog: its driver, its env prefix and its default port. */
interface ServerCase {
  readonly name: string;
  readonly prefix: string;
  readonly port: number;
  readonly database: string;
  readonly attach: (name: string, options: SqlServerOptions) => SqlBase;
}

// Each database runs when its `{PREFIX}_HOST` is set, with the other keys of its driver (dsr.7.1);
// the table is dropped before each test.
const SERVERS: readonly ServerCase[] = [
  {
    name: 'postgres',
    prefix: 'SQL_POSTGRES',
    port: 35432,
    database: 'leyyo_test',
    attach: (n, o) => SqlPostgres.create(n).configure(o).attach(),
  },
  {
    name: 'mysql',
    prefix: 'SQL_MYSQL',
    port: 33306,
    database: 'leyyo_test',
    attach: (n, o) => SqlMysql.create(n).configure(o).attach(),
  },
  {
    name: 'mssql',
    prefix: 'SQL_MSSQL',
    port: 31433,
    database: 'master', // The container's certificate is self-signed.
    attach: (n, o) =>
      SqlMssql.create(n)
        .configure(o)
        .native({ options: { trustServerCertificate: true } })
        .attach(),
  },
  {
    name: 'oracle',
    prefix: 'SQL_ORACLE',
    port: 31521,
    database: 'FREEPDB1',
    attach: (n, o) => SqlOracle.create(n).configure(o).attach(),
  },
  {
    name: 'cockroachdb',
    prefix: 'NEWSQL_COCKROACHDB',
    port: 56257,
    database: 'defaultdb',
    attach: (n, o) => NewsqlCockroachdb.create(n).configure(o).attach(),
  },
  {
    name: 'yugabytedb',
    prefix: 'NEWSQL_YUGABYTEDB',
    port: 35433,
    database: 'yugabyte',
    attach: (n, o) => NewsqlYugabytedb.create(n).configure(o).attach(),
  },
  {
    name: 'tidb',
    prefix: 'NEWSQL_TIDB',
    port: 34000,
    database: 'test',
    attach: (n, o) => NewsqlTidb.create(n).configure(o).attach(),
  },
];

for (const server of SERVERS) {
  const env = testTool.envOf(server.prefix);
  const host = env['host'];
  if (host === undefined) {
    continue;
  }
  webhookStoreSuite(server.name, async () => {
    count++;
    const db = server.attach(`webhook-${server.name}-${String(count)}`, {
      host,
      port: Number(env['port'] ?? server.port),
      database: env['database'] ?? server.database,
      user: env['user'] ?? '',
      ...(env['password'] === undefined ? {} : { password: env['password'] }),
    });
    await db.connect();
    for (const table of [
      'webhook_endpoints',
      'webhook_messages',
      'webhook_deliveries',
      'webhook_attempts',
    ]) {
      try {
        await db.execute(`DROP TABLE ${table}`);
      } catch {
        // Not there yet.
      }
    }
    const store = sqlWebhookStore(db, { shouldCreateTables: true });
    await store.open();
    return store;
  });
}

// Spanner runs on its emulator when SPANNER_EMULATOR_HOST is set (ly-spanner-emulator; read by
// the library itself): one table for the file, emptied before each test. The emulator keeps
// nothing on restart.
const spannerHost = testTool.envOf('SPANNER_EMULATOR')['host'];
// The emulator answers a transaction after seconds, so its tests get a long time limit.
describe.skipIf(spannerHost === undefined)('spanner', { timeout: 120_000 }, () => {
  const project = 'leyyo';
  const instanceId = 'webhook';
  // A database of its own per run: the emulator keeps a transaction a stopped run left open.
  const databaseId = `webhook-${Date.now().toString(36)}`;
  let db: NewsqlSpanner | undefined;

  beforeAll(async () => {
    // Off Google Cloud the auth library looks for its metadata server on every call.
    vi.stubEnv('METADATA_SERVER_DETECTION', 'none');
    const client = new spanner.Spanner({ projectId: project });
    try {
      const instance = client.instance(instanceId);
      const [hasInstance] = await instance.exists();
      if (!hasInstance) {
        const [, operation] = await client.createInstance(instanceId, {
          config: 'emulator-config',
          nodes: 1,
          displayName: instanceId,
        });
        await operation.promise();
      }
      const [hasDatabase] = await instance.database(databaseId).exists();
      if (!hasDatabase) {
        const [, operation] = await instance.createDatabase(databaseId);
        await operation.promise();
      }
    } finally {
      await client.close();
    }
    db = NewsqlSpanner.create('webhook-spanner')
      .configure({ projectId: project, instance: instanceId, database: databaseId })
      .attach();
    await db.connect();
    await sqlWebhookStore(db, { shouldCreateTables: true }).open();
  }, 300_000);

  afterAll(async () => {
    await db?.close();
    sqls.$testReset();
  });

  webhookStoreSuite('spanner', async () => {
    if (db === undefined) {
      throw new TypeError('the Spanner connection did not open');
    }
    for (const table of [
      'webhook_endpoints',
      'webhook_messages',
      'webhook_deliveries',
      'webhook_attempts',
    ]) {
      await db.execute(`DELETE FROM ${table} WHERE true`, {});
    }
    const store = sqlWebhookStore(db);
    await store.open();
    return store;
  });
});

describe('opening', () => {
  test('[webhook-t65] finds the connection by its name', async () => {
    await sqlite();
    const store = sqlWebhookStore(`webhook-${String(count)}`, { shouldCreateTables: true });
    await store.open();
    assert.equal(store.name, `sql:webhook-${String(count)}`);
  });

  test('[webhook-t66] a missing table stops the start unless it may be created; the schema step makes it', async () => {
    const db = await sqlite();
    const store = sqlWebhookStore(db);
    assert.ok(
      (await store.planSchema?.())?.[0]?.startsWith('CREATE TABLE IF NOT EXISTS webhook_endpoints'),
    );
    await assert.rejects(
      store.open(),
      testMatch.error({ code: 'leyyo.webhook.sql.missing-table' }),
    );
    await store.applySchema?.();
    await store.applySchema?.();
    await store.open();
  });

  test('[webhook-t67] an unknown connection, another kind of object, or a use before open is a developer error', async () => {
    await assert.rejects(
      sqlWebhookStore('nope').open(),
      testMatch.error({ code: 'leyyo.webhook.sql.not-found' }),
    );
    await assert.rejects(
      sqlWebhookStore({} as never).open(),
      testMatch.error({ code: 'leyyo.webhook.sql.wrong-kind' }),
    );
    assert.equal(
      await testTool.rejectionCodeOf(() =>
        sqlWebhookStore(`webhook-${String(count)}`).findEndpoint('ep'),
      ),
      'leyyo.webhook.sql.not-open',
    );
  });
});
