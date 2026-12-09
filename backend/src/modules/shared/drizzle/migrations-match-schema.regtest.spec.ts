/**
 * @test-kind integration
 * Real:   MariaDB of the regtest stack, DrizzleService.onModuleInit (applies every file in migrations/), the latest
 *         drizzle-kit snapshot in migrations/meta
 * Faked:  ConfigService -> a stub answering DATABASE_URL
 * Proves: the database the migrations build has exactly the tables, columns (type, nullability), primary keys,
 *         indexes and unique constraints the schema code declares, as drizzle-kit's latest snapshot records them. A migration that drifts
 *         from the schema, or a schema change shipped without its migration, reds here.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ConfigService } from '@nestjs/config';
import { sql } from 'drizzle-orm';
import { stackPort } from 'ordpool-sdk/e2e/stack';

import { DrizzleService } from './drizzle.service';

const DATABASE_URL = process.env.DATABASE_URL ?? `mysql://cat21:cat21@127.0.0.1:${stackPort('mariadb')}/cat21`;
const MIGRATIONS = join(__dirname, '../../../../migrations');

interface SnapshotColumn { name: string; type: string; notNull: boolean }
interface SnapshotTable {
  columns: Record<string, SnapshotColumn>;
  indexes: Record<string, { name: string; columns: string[]; isUnique: boolean }>;
  compositePrimaryKeys: Record<string, { columns: string[] }>;
  /** Column-level `.unique()`; MariaDB builds each as a unique index of that name. */
  uniqueConstraints: Record<string, { name: string; columns: string[] }>;
}

/** The snapshot drizzle-kit wrote with the newest migration. */
function latestSnapshot(): Record<string, SnapshotTable> {
  const files = readdirSync(join(MIGRATIONS, 'meta')).filter((f) => /^\d{4}_snapshot\.json$/.test(f)).sort();
  const latest = files[files.length - 1];
  return (JSON.parse(readFileSync(join(MIGRATIONS, 'meta', latest), 'utf8')) as { tables: Record<string, SnapshotTable> }).tables;
}

/**
 * A snapshot column type as MariaDB's `information_schema.columns.COLUMN_TYPE`
 * spells it: MariaDB stores `json` as `longtext` and `boolean` as `tinyint(1)`,
 * and the integer display widths (`int(11)`) carry no meaning, so they are
 * dropped on the database side.
 */
function asMariaDbType(type: string): string {
  if (type === 'json') return 'longtext';
  if (type === 'boolean') return 'tinyint(1)';
  return type;
}
const withoutIntWidth = (columnType: string) => columnType.replace(/^(int|bigint|smallint|mediumint)\(\d+\)/, '$1');

function configStub(value: string): ConfigService {
  return { getOrThrow: () => value, get: () => undefined } as unknown as ConfigService;
}

describe('the migrations build the schema the code declares (regtest MariaDB)', () => {
  let drizzle: DrizzleService;

  beforeAll(async () => {
    drizzle = new DrizzleService(configStub(DATABASE_URL));
    await drizzle.onModuleInit();
  });

  afterAll(async () => {
    await drizzle?.onModuleDestroy();
  });

  async function rows<T>(query: ReturnType<typeof sql>): Promise<T[]> {
    const [result] = (await drizzle.db.execute(query)) as unknown as [T[]];
    return result;
  }

  it('has every table, column, primary key and index of the latest snapshot, and nothing else', async () => {
    const snapshot = latestSnapshot();

    const columns = await rows<{ t: string; c: string; type: string; nullable: string }>(sql`
      SELECT TABLE_NAME AS t, COLUMN_NAME AS c, COLUMN_TYPE AS type, IS_NULLABLE AS nullable
      FROM information_schema.columns
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME <> '__drizzle_migrations'`);
    const indexes = await rows<{ t: string; i: string; c: string; seq: number; nonUnique: number }>(sql`
      SELECT TABLE_NAME AS t, INDEX_NAME AS i, COLUMN_NAME AS c, SEQ_IN_INDEX AS seq, NON_UNIQUE AS nonUnique
      FROM information_schema.statistics
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME <> '__drizzle_migrations'
      ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`);

    const actual = (t: string) => ({
      columns: Object.fromEntries(
        columns.filter((r) => r.t === t).map((r) => [r.c, { type: withoutIntWidth(r.type), notNull: r.nullable === 'NO' }]),
      ),
      primaryKey: indexes.filter((r) => r.t === t && r.i === 'PRIMARY').map((r) => r.c),
      indexes: Object.fromEntries(
        [...new Set(indexes.filter((r) => r.t === t && r.i !== 'PRIMARY').map((r) => r.i))].map((i) => {
          const parts = indexes.filter((r) => r.t === t && r.i === i);
          return [i, { columns: parts.map((r) => r.c), isUnique: Number(parts[0].nonUnique) === 0 }];
        }),
      ),
    });
    const declared = (table: SnapshotTable) => ({
      columns: Object.fromEntries(
        Object.values(table.columns).map((c) => [c.name, { type: asMariaDbType(c.type), notNull: c.notNull }]),
      ),
      primaryKey: Object.values(table.compositePrimaryKeys)[0]?.columns ?? [],
      indexes: Object.fromEntries([
        ...Object.values(table.indexes).map((i) => [i.name, { columns: i.columns, isUnique: i.isUnique }]),
        ...Object.values(table.uniqueConstraints).map((u) => [u.name, { columns: u.columns, isUnique: true }]),
      ]),
    });

    const tables = [...new Set(columns.map((r) => r.t))].sort();
    expect(tables).toEqual(Object.keys(snapshot).sort());
    for (const t of tables) {
      expect({ table: t, ...actual(t) }).toEqual({ table: t, ...declared(snapshot[t]) });
    }
  });
});
