import { afterAll, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { recordStores, type RecordStore } from '@leyyo/record';
import { MysqlRecordStore } from '@leyyo/record-mysql';
import { PostgresRecordStore } from '@leyyo/record-postgres';
import type { SqlServerOptions } from '@leyyo/sql';
import { SqlMysql } from '@leyyo/sql-mysql';
import { SqlPostgres } from '@leyyo/sql-postgres';
import { vitestKit } from '@leyyo/test/vitest';
import { recordsWebhookIdStore } from '../src/records-webhook-id-store.ts';

// The store of webhook ids inside a transaction of the caller, on real servers, each when its keys
// are set (the keys of the drivers' configs); skipped otherwise. Each run makes a schema of its
// own and removes it at the end.
const SERVER_MS = 240_000;

/** The record store of a run, the database under it and how to remove its place. */
interface ServerTarget {
  readonly store: RecordStore;
  readonly database: { transaction(work: () => Promise<void>): Promise<void> };
  readonly dispose: () => Promise<void>;
}

const sql = (prefix: string): SqlServerOptions => {
  const env = testTool.envOf(prefix);
  return {
    host: env['host'] ?? '',
    port: env['port'] === undefined ? undefined : Number(env['port']),
    database: env['database'] ?? '',
    user: env['user'] ?? '',
    password: env['password'],
  };
};

/** The rollback test on the record store `create` makes, under `name`. */
function serverSuite(name: string, create: (place: string) => Promise<ServerTarget>): void {
  let target: ServerTarget | undefined;

  beforeAll(async () => {
    if (!config.isLoaded) {
      config.load({ sources: [testTool.source({})] });
    }
    target = await create(`receiver_${String(process.pid)}_${String(Date.now() % 1_000_000)}`);
  }, SERVER_MS);

  afterAll(async () => {
    try {
      await target?.dispose();
    } finally {
      await target?.store.close();
      recordStores.$testReset();
    }
  }, SERVER_MS);

  test(`[webhook-t198] records on ${name}: a rollback of the caller's transaction keeps the id claimed in it`, async () => {
    assert.ok(target !== undefined);
    const store = recordsWebhookIdStore({ store: target.store.name });
    await store.open();
    const undone = new Error('the caller rolls back');
    const rejection = await testTool.rejectionOf(
      target.database.transaction(async () => {
        assert.equal(await store.claim('kept', 60_000), 'claimed');
        throw undone;
      }),
    );
    assert.equal(rejection, undone);
    assert.equal(await store.claim('kept', 60_000), 'running');
    await store.stop();
  });
}

describe.skipIf(testTool.envOf('SQL_POSTGRES')['host'] === undefined)(
  'postgres',
  () => {
    vitestKit.useRealRun({
      package: '@leyyo/webhook-receiver-records',
      target: 'PostgreSQL 16 (postgres:16-alpine)',
      kind: 'container',
    });
    serverSuite('postgres', async (place) => {
      const prefix = place.replaceAll('_', '-');
      const database = SqlPostgres.create(`${prefix}-db`).configure(sql('SQL_POSTGRES')).attach();
      await database.connect();
      await database.execute(`CREATE SCHEMA ${place}`);
      const store = PostgresRecordStore.create(prefix).database(database).schema(place).attach();
      await store.connect();
      return {
        store,
        database,
        dispose: async () => {
          await database.execute(`DROP SCHEMA IF EXISTS ${place} CASCADE`);
          await database.close();
        },
      };
    });
  },
  SERVER_MS,
);

describe.skipIf(testTool.envOf('SQL_MYSQL')['host'] === undefined)(
  'mysql',
  () => {
    vitestKit.useRealRun({
      package: '@leyyo/webhook-receiver-records',
      target: 'MySQL 8.4 (mysql:8.4)',
      kind: 'container',
    });
    serverSuite('mysql', async (place) => {
      const prefix = place.replaceAll('_', '-');
      const database = SqlMysql.create(`${prefix}-db`).configure(sql('SQL_MYSQL')).attach();
      await database.connect();
      await database.execute(`CREATE SCHEMA ${place}`);
      const store = MysqlRecordStore.create(prefix).database(database).schema(place).attach();
      await store.connect();
      return {
        store,
        database,
        dispose: async () => {
          await database.execute(`DROP DATABASE IF EXISTS ${place}`);
          await database.close();
        },
      };
    });
  },
  SERVER_MS,
);
