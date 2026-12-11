/**
 * @test-kind integration
 * Real:   MariaDB of the regtest stack, DrizzleService's pool (mysql2) and drizzle, NoStoreOnErrorFilter.isDatabaseBusy
 * Faked:  ConfigService -> a stub answering DATABASE_URL
 * Proves: every pooled connection runs with max_statement_time = DB_MAX_STATEMENT_TIME_SECONDS; the pool opens at most
 *         DB_CONNECTION_LIMIT connections and queues at most DB_QUEUE_LIMIT queries, rejecting the next one at once;
 *         both refusals as drizzle hands them to a caller (full queue, a statement over its time) are recognised as
 *         "database busy", while an ordinary SQL error is not
 */
import { ConfigService } from '@nestjs/config';
import { sql } from 'drizzle-orm';
import { stackPort } from 'ordpool-sdk/e2e/stack';

import { isDatabaseBusy } from '../no-store-on-error.filter';
import { DB_CONNECTION_LIMIT, DB_MAX_STATEMENT_TIME_SECONDS, DB_QUEUE_LIMIT, DrizzleService } from './drizzle.service';

const DATABASE_URL = process.env.DATABASE_URL ?? `mysql://cat21:cat21@127.0.0.1:${stackPort('mariadb')}/cat21`;

function configStub(value: string): ConfigService {
  return { getOrThrow: () => value, get: () => undefined } as unknown as ConfigService;
}

/** The first row of a raw `execute` result (mysql2 answers `[rows, fields]`). */
async function firstRow(drizzle: DrizzleService, query: ReturnType<typeof sql>): Promise<Record<string, unknown>> {
  const [rows] = (await drizzle.db.execute(query)) as unknown as [Record<string, unknown>[]];
  return rows[0];
}

describe('DrizzleService pool limits against a REAL MariaDB (no mock)', () => {
  let drizzle: DrizzleService;

  beforeEach(() => { drizzle = new DrizzleService(configStub(DATABASE_URL)); });
  afterEach(async () => { await drizzle.onModuleDestroy(); });

  it(`a pooled connection runs with max_statement_time = ${DB_MAX_STATEMENT_TIME_SECONDS}`, async () => {
    const row = await firstRow(drizzle, sql`SELECT @@SESSION.max_statement_time AS t`);
    expect(Number(row.t)).toBe(DB_MAX_STATEMENT_TIME_SECONDS);
  });

  it(`${DB_CONNECTION_LIMIT} connections plus ${DB_QUEUE_LIMIT} waiting queries are served; the next one is refused at once as busy`, async () => {
    const results = await Promise.allSettled(
      Array.from({ length: DB_CONNECTION_LIMIT + DB_QUEUE_LIMIT + 1 }, () => drizzle.db.execute(sql`SELECT SLEEP(0.3) AS s, CONNECTION_ID() AS id`)),
    );
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect(isDatabaseBusy(rejected[0].reason)).toBe(true);
    const ids = new Set(
      results.flatMap((r) => (r.status === 'fulfilled' ? [(r.value as unknown as [{ id: number }[]])[0][0].id] : [])),
    );
    expect(ids.size).toBe(DB_CONNECTION_LIMIT);
  }, 60_000);

  it('a statement aborted at its time limit is busy; an SQL error is not', async () => {
    const timeout = await drizzle.db.execute(sql`SET STATEMENT max_statement_time = 0.1 FOR SELECT SLEEP(2)`).catch((e: unknown) => e);
    expect(isDatabaseBusy(timeout)).toBe(true);
    const syntax = await drizzle.db.execute(sql`SELECT FROM nowhere`).catch((e: unknown) => e);
    expect(syntax).toBeInstanceOf(Error);
    expect(isDatabaseBusy(syntax)).toBe(false);
  });
});
