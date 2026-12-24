/**
 * @test-kind integration
 * Real:   AsksService, DrizzleService with every migration, MariaDB of the regtest stack
 * Faked:  ElectrsClientService and OrdClientService are never asked: the rows are written directly, as earlier posts left them
 * Proves: with several open asks for one cat, a lookup answers the newest one whatever the row order, and a withdrawal closes
 *         every ask of the caller, on each coin, and none of another holder
 */
import type { ConfigService } from '@nestjs/config';
import { createConnection } from 'mysql2/promise';
import { stackPort } from 'ordpool-sdk/e2e/stack';

import { DrizzleService } from '../shared/drizzle/drizzle.service';
import { asks } from '../shared/drizzle/schema/asks';
import { asksArchive } from '../shared/drizzle/schema/orderbook-archive';
import { AsksService } from './asks.service';

// A database of its own: the specs next to this one post asks too.
const DATABASE = 'cat21_asks_by_cat_spec';
const SERVER_URL = process.env.MARIADB_ROOT_URL ?? `mysql://root:ordpool@127.0.0.1:${stackPort('mariadb')}`;

const ANNA = 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxq7pkrz9';
const BEN = 'bc1p85ra9kv6a48yvk4mq4hx08wxk6t32tdjw9ylahergexkymsc3uwsdrx6sh';

async function onServer(...statements: string[]): Promise<void> {
  const connection = await createConnection(SERVER_URL);
  try {
    for (const statement of statements) await connection.query(statement);
  } finally {
    await connection.end();
  }
}

describe('several open asks for one cat (real MariaDB)', () => {
  let drizzle: DrizzleService;
  let service: AsksService;

  /** An open ask of `owner` for cat 42; `id` fixes the place in the primary key, `coin` the UTXO. */
  const insert = (id: string, owner: string, coin: string, signedAt: number, catNumber = 42) =>
    drizzle.db.insert(asks).values({
      id, network: 'mainnet', catNumber, catsOnUtxo: [catNumber], headlineCatNumber: catNumber, askSats: 21_000, payTo: owner,
      catTxid: coin.repeat(32), catVout: 0, ordinalsAddress: owner, signedAt, signature: '',
    });
  const openIds = async () => (await drizzle.db.select().from(asks)).map((a) => a.id).sort();

  beforeAll(async () => {
    await onServer(`DROP DATABASE IF EXISTS ${DATABASE}`, `CREATE DATABASE ${DATABASE}`);
    drizzle = new DrizzleService({ getOrThrow: () => `${SERVER_URL}/${DATABASE}`, get: () => undefined } as unknown as ConfigService);
    await drizzle.onModuleInit();
    service = new AsksService(drizzle, {} as never, {} as never);
  });

  beforeEach(async () => {
    await drizzle.db.delete(asks);
    await drizzle.db.delete(asksArchive);
  });

  afterAll(async () => {
    await drizzle.onModuleDestroy();
    await onServer(`DROP DATABASE IF EXISTS ${DATABASE}`);
  });

  it.each([
    ['before', 'a', 'b'],
    ['after', 'b', 'a'],
  ])('answers the newest ask, and each holder withdraws only their own, with the older row %s the newer', async (_, older, newer) => {
    await insert(older, ANNA, 'c1', 1_000);
    await insert(newer, BEN, 'c2', 2_000);

    expect((await service.findByCatNumber(42))?.ordinalsAddress).toBe(BEN);
    expect(await service.cancelByCatNumberIfOwnedBy(42, BEN)).toBe(true);
    expect(await openIds()).toEqual([older]);
    expect(await service.cancelByCatNumberIfOwnedBy(42, BEN)).toBe(false);
    expect(await service.cancelByCatNumberIfOwnedBy(42, ANNA)).toBe(true);
    expect(await openIds()).toEqual([]);
  });

  it('withdraws every ask of the caller for the cat, whichever coin it names, and no ask for another cat', async () => {
    await insert('a', ANNA, 'c1', 1_000);
    await insert('b', ANNA, 'c2', 2_000);
    await insert('c', ANNA, 'c3', 3_000, 43);

    expect(await service.cancelByCatNumberIfOwnedBy(42, ANNA)).toBe(true);
    expect(await openIds()).toEqual(['c']);
    expect((await drizzle.db.select().from(asksArchive)).map((a) => [a.askId, a.closeReason]).sort()).toEqual([
      ['a', 'cancelled'],
      ['b', 'cancelled'],
    ]);
  });
});
