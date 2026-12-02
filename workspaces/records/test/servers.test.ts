import { afterAll, beforeAll, describe } from 'vitest';
import { config } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { DocumentCouchbase } from '@leyyo/document-couchbase';
import { DocumentMongodb } from '@leyyo/document-mongodb';
import { entityStores, type EntityStore } from '@leyyo/entity';
import { CouchbaseEntityStore } from '@leyyo/entity-couchbase';
import { MongoEntityStore } from '@leyyo/entity-mongodb';
import { MssqlEntityStore } from '@leyyo/entity-mssql';
import { MysqlEntityStore } from '@leyyo/entity-mysql';
import { OracleEntityStore } from '@leyyo/entity-oracle';
import { PostgresEntityStore } from '@leyyo/entity-postgres';
import type { SqlServerOptions } from '@leyyo/sql';
import { SqlMssql } from '@leyyo/sql-mssql';
import { SqlMysql } from '@leyyo/sql-mysql';
import { SqlOracle } from '@leyyo/sql-oracle';
import { SqlPostgres } from '@leyyo/sql-postgres';
import { webhookStoreSuite } from '@leyyo/webhook-testing';
import { recordsWebhookStore, type RecordsWebhookStore } from '@leyyo/webhook-records';

// The records store on real servers, each when its keys are set (the keys of the drivers'
// configs); skipped otherwise. Each run makes a place of its own (a schema, a database, a scope)
// and removes it at the end; each test starts on emptied collections.
const SERVER_MS = 240_000;

/** The entity store of a run and how to remove its place. */
interface ServerTarget {
  readonly store: EntityStore;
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

/** Removes every record of the four collections, so a test starts on an empty store. */
async function empty(store: RecordsWebhookStore): Promise<void> {
  for (const records of [store.endpoints, store.messages, store.deliveries, store.attempts]) {
    for (const found of await records.collection.find({ isConsistent: true })) {
      await records.collection.remove(found.key);
    }
  }
}

/** The shared suite on the entity store `create` makes, under `name`. */
function serverSuite(name: string, create: (place: string) => Promise<ServerTarget>): void {
  let target: ServerTarget | undefined;

  beforeAll(async () => {
    if (!config.isLoaded) {
      config.load({ sources: [testTool.source({})] });
    }
    target = await create(`webhook_${String(process.pid)}_${String(Date.now() % 1_000_000)}`);
    await recordsWebhookStore({ store: target.store.name }).applySchema();
  }, SERVER_MS);

  afterAll(async () => {
    try {
      await target?.dispose();
    } finally {
      await target?.store.close();
      entityStores.$testReset();
    }
  }, SERVER_MS);

  webhookStoreSuite(`records on ${name}`, async () => {
    const store = recordsWebhookStore({ store: target?.store.name ?? '' });
    await store.open();
    await empty(store);
    return store;
  });
}

describe.skipIf(testTool.envOf('SQL_POSTGRES')['host'] === undefined)(
  'postgres',
  () => {
    serverSuite('postgres', async (place) => {
      const prefix = place.replaceAll('_', '-');
      const database = SqlPostgres.create(`${prefix}-db`).configure(sql('SQL_POSTGRES')).attach();
      await database.connect();
      await database.execute(`CREATE SCHEMA ${place}`);
      const store = PostgresEntityStore.create(prefix).database(database).schema(place).attach();
      await store.connect();
      return {
        store,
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
    serverSuite('mysql', async (place) => {
      const prefix = place.replaceAll('_', '-');
      const database = SqlMysql.create(`${prefix}-db`).configure(sql('SQL_MYSQL')).attach();
      await database.connect();
      await database.execute(`CREATE SCHEMA ${place}`);
      const store = MysqlEntityStore.create(prefix).database(database).schema(place).attach();
      await store.connect();
      return {
        store,
        dispose: async () => {
          await database.execute(`DROP DATABASE IF EXISTS ${place}`);
          await database.close();
        },
      };
    });
  },
  SERVER_MS,
);

describe.skipIf(testTool.envOf('SQL_MSSQL')['host'] === undefined)(
  'mssql',
  () => {
    serverSuite('mssql', async (place) => {
      const prefix = place.replaceAll('_', '-');
      const database = SqlMssql.create(`${prefix}-db`)
        .configure(sql('SQL_MSSQL'))
        .native({ options: { trustServerCertificate: true } })
        .attach();
      await database.connect();
      await database.execute(`CREATE SCHEMA ${place}`);
      const store = MssqlEntityStore.create(prefix).database(database).schema(place).attach();
      await store.connect();
      return {
        store,
        dispose: async () => {
          const { rows } = await database.execute<{ name: string }>(
            `SELECT name FROM sys.tables WHERE schema_id = SCHEMA_ID('${place}')`,
          );
          for (const row of rows) {
            await database.execute(`DROP TABLE [${place}].[${row.name}]`);
          }
          await database.execute(`DROP SCHEMA [${place}]`);
          await database.close();
        },
      };
    });
  },
  SERVER_MS,
);

// SQL_ORACLE_USER may create and drop users (system): each run is a user of its own.
describe.skipIf(testTool.envOf('SQL_ORACLE')['host'] === undefined)(
  'oracle',
  () => {
    serverSuite('oracle', async (place) => {
      const prefix = place.replaceAll('_', '-');
      const database = SqlOracle.create(`${prefix}-db`).configure(sql('SQL_ORACLE')).attach();
      await database.connect();
      await database.execute(`CREATE USER "${place}" NO AUTHENTICATION`);
      await database.execute(`ALTER USER "${place}" QUOTA UNLIMITED ON USERS`);
      const store = OracleEntityStore.create(prefix).database(database).schema(place).attach();
      await store.connect();
      return {
        store,
        dispose: async () => {
          await database.execute(`DROP USER "${place}" CASCADE`);
          await database.close();
        },
      };
    });
  },
  SERVER_MS,
);

const mongo = testTool.envOf('DOCUMENT_MONGODB');
describe.skipIf(mongo['url'] === undefined)(
  'mongodb',
  () => {
    serverSuite('mongodb', async (place) => {
      const prefix = place.replaceAll('_', '-');
      const document = DocumentMongodb.create(`${prefix}-doc`)
        .configure({
          url: mongo['url'] ?? '',
          database: `${mongo['database'] ?? 'leyyo_test'}_${place}`,
        })
        .attach();
      await document.connect();
      const store = MongoEntityStore.create(prefix).store(document).attach();
      await store.connect();
      return {
        store,
        dispose: async () => {
          await document.connected.db.dropDatabase();
          await document.close();
        },
      };
    });
  },
  SERVER_MS,
);

const couchbase = testTool.envOf('DOCUMENT_COUCHBASE');
describe.skipIf(couchbase['url'] === undefined)(
  'couchbase',
  () => {
    serverSuite('couchbase', async (place) => {
      const prefix = place.replaceAll('_', '-');
      const document = DocumentCouchbase.create(`${prefix}-doc`)
        .configure({
          url: couchbase['url'] ?? '',
          username: couchbase['username'] ?? '',
          password: couchbase['password'] ?? '',
          bucket: couchbase['bucket'] ?? 'leyyo_test',
          scope: place,
        })
        .attach();
      await document.connect();
      const manager = document.connected.bucket.collections();
      await manager.createScope(place);
      const store = CouchbaseEntityStore.create(prefix).store(document).attach();
      await store.connect();
      return {
        store,
        dispose: async () => {
          await manager.dropScope(place);
          await document.close();
        },
      };
    });
  },
  SERVER_MS,
);
