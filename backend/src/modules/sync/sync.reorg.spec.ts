/**
 * @test-kind integration
 * Real:   two bitcoind nodes that part and meet again, cat21-ord, the Esplora server, MariaDB, SyncService with its clients, CacheService
 * Faked:  ConfigService -> a stub answering the stack's URLs
 * Proves: after the node replaced blocks, one sync leaves the table with exactly the cats cat21-ord lists now: a cat
 *         whose mint is back in the mempool is gone, the cat after it took its number, and once mined again it returns
 *         under its new number
 */
import { execFileSync } from 'node:child_process';

import type { ConfigService } from '@nestjs/config';
import { asc, gte } from 'drizzle-orm';
import { chainStack, stackUrl } from 'ordpool-sdk/e2e/stack';

import { bcli, broadcastMint, dropDatabase, onServer, SERVER_URL, wallet } from '../shared/__fixtures__/regtest-orderbook';
import { CacheService } from '../shared/cache/cache.service';
import { DrizzleService } from '../shared/drizzle/drizzle.service';
import { cats } from '../shared/drizzle/schema/cats';
import { ElectrsClientService } from './electrs-client.service';
import { OrdClientService } from './ord-client.service';
import { SyncService } from './sync.service';

const DATABASE = 'cat21_reorg_spec';
const FIRST_SATS = 2_500;
const SECOND_SATS = 3_500;

const config = (value: string) => ({ getOrThrow: () => value, get: () => undefined }) as unknown as ConfigService;

/**
 * A second node beside the stack's own, in the same container. Cut off, it mines a longer chain; connected again, the
 * stack's node moves to that chain in one step, as it does on mainnet. (`invalidateblock` would leave a shorter chain in
 * between, a state mainnet does not show.)
 */
const otherNode = (...args: string[]) => bcli('-rpcport=18643', ...args);
function startOtherNode(): void {
  const container = String(process.env.REGTEST_BITCOIND_CONTAINER);
  execFileSync('docker', ['exec', container, 'mkdir', '-p', '/tmp/other-node']);
  execFileSync('docker', ['exec', '-d', container, 'bitcoind', '-regtest', '-datadir=/tmp/other-node', '-rpcuser=ordpool', '-rpcpassword=ordpool',
    '-rpcport=18643', '-listen=0', '-connect=127.0.0.1:18444']);
  bcli('-rpcport=18643', '-rpcwait', 'getblockcount');
}

/** Mines one block that holds exactly `txids` on `node` and returns its hash. */
const mineBlockOf = (node: typeof bcli, ...txids: string[]) =>
  (JSON.parse(node('generateblock', wallet('getnewaddress'), JSON.stringify(txids))) as { hash: string }).hash;

async function until(done: () => boolean | Promise<boolean>): Promise<void> {
  while (!(await done())) await new Promise((resolve) => setTimeout(resolve, 500));
}

describe('SyncService when the node replaces blocks, against real servers', () => {
  const drizzle = new DrizzleService(config(`${SERVER_URL}/${DATABASE}`));
  const ord = new OrdClientService(config(stackUrl('ord')));
  const electrs = new ElectrsClientService(config(chainStack().urls.esplora));
  const cache = new CacheService();
  const sync = new SyncService(drizzle, ord, electrs, cache);

  /** Waits until both servers follow the node to its best block, then syncs once. */
  async function syncAtTip(): Promise<void> {
    const height = Number(bcli('getblockcount'));
    const hash = bcli('getbestblockhash');
    await until(async () => await ord.getBlockHeight() === height && await ord.getBlockHash(height) === hash && await electrs.getTipHeight() === height);
    await sync.sync();
    expect(sync.getSyncHealth().lastError).toBeNull();
  }

  const stored = (from: number) => drizzle.db
    .select({ cat: cats.catNumber, txid: cats.txHash, block: cats.blockHash, height: cats.blockHeight, value: cats.value })
    .from(cats).where(gte(cats.catNumber, from)).orderBy(asc(cats.catNumber));

  beforeAll(async () => {
    await onServer(`DROP DATABASE IF EXISTS ${DATABASE}`, `CREATE DATABASE ${DATABASE}`);
    await drizzle.onModuleInit();
    startOtherNode();
  });

  afterAll(async () => {
    await drizzle.onModuleDestroy();
    await dropDatabase(DATABASE);
    otherNode('stop');
  });

  it('stores the cats of the chain as it is, before and after each replacement', async () => {
    // Both are broadcast before a block is mined, so neither spends the other's change.
    const first = broadcastMint([{ address: wallet('getnewaddress'), sats: FIRST_SATS }]);
    const second = broadcastMint([{ address: wallet('getnewaddress'), sats: SECOND_SATS }]);
    const height = Number(bcli('getblockcount'));
    await until(() => otherNode('getbestblockhash') === bcli('getbestblockhash'));
    otherNode('setnetworkactive', 'false');
    const firstBlock = mineBlockOf(bcli, first);
    const secondBlock = mineBlockOf(bcli, second);
    await syncAtTip();
    const firstCat = (await ord.getCat(`${first}i0`))?.number ?? -1;
    expect(await stored(firstCat)).toEqual([
      { cat: firstCat, txid: first, block: firstBlock, height: height + 1, value: FIRST_SATS },
      { cat: firstCat + 1, txid: second, block: secondBlock, height: height + 2, value: SECOND_SATS },
    ]);
    const before = await stored(0);

    // The other node's longer chain replaces the two blocks. It has only the second mint.
    otherNode('sendrawtransaction', bcli('getrawtransaction', second));
    const secondAgain = mineBlockOf(otherNode, second);
    mineBlockOf(otherNode);
    const otherTip = mineBlockOf(otherNode);
    otherNode('setnetworkactive', 'true');
    await until(() => bcli('getbestblockhash') === otherTip);
    await syncAtTip();
    const secondRow = { cat: firstCat, txid: second, block: secondAgain, height: height + 1, value: SECOND_SATS };
    expect(await stored(firstCat)).toEqual([secondRow]);
    expect(cache.getTotalCatCount()).toBe(firstCat + 1);

    const firstAgain = mineBlockOf(bcli, first);
    await syncAtTip();
    expect(await stored(firstCat)).toEqual([
      secondRow,
      { cat: firstCat + 1, txid: first, block: firstAgain, height: height + 4, value: FIRST_SATS },
    ]);
    // The cats below the replaced blocks are the ones stored before.
    expect((await stored(0)).slice(0, firstCat)).toEqual(before.slice(0, firstCat));
  });
});
