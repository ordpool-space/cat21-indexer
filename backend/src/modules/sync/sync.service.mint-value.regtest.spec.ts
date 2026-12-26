import { execFileSync } from 'node:child_process';

import type { ConfigService } from '@nestjs/config';
import { eq, sql } from 'drizzle-orm';
import { chainStack, stackPort, stackUrl } from 'ordpool-sdk/e2e/stack';

import type { CacheService } from '../shared/cache/cache.service';
import { DrizzleService } from '../shared/drizzle/drizzle.service';
import { cats } from '../shared/drizzle/schema/cats';
import { ElectrsClientService } from './electrs-client.service';
import { OrdClientService } from './ord-client.service';
import { SyncService } from './sync.service';

/**
 * REAL integration test, NO MOCK: the sync against a live regtest cat21-ord,
 * rbitcoin and MariaDB (the consumer-environment stack this lane boots).
 *
 * ## What it proves (cat21 mapping IDX-03 and MISS-02)
 *
 * The stored `value` is the value of the mint tx's first output, not ord's
 * `value`, which is the value of the output the cat sits on NOW. A cat is
 * minted on a 2 500-sat output and then moved onto a 100 000-sat output (the
 * cat's sat leads input 0, so FIFO puts it at the start of output 0). cat21-ord
 * then reports 100 000; the indexer row must keep 2 500, both from the sync
 * and from the boot-time backfill. The migrated `cats` table accepts NULL in
 * `sat` (an unbound cat has none) and in `value` (not yet backfilled).
 *
 * Mutation check: store `detail.value` instead of `mintValue` in
 * `SyncService.sync`; the first test reads 100 000 and turns red.
 */

const MINT_SATS = 2_500;
const GROWN_SATS = 100_000;
const FEE_SATS = 5_000;
const WALLET = process.env.REGTEST_WALLET || 'ordpool-e2e';
const BITCOIND = process.env.REGTEST_BITCOIND_CONTAINER;

/** `bitcoin-cli` inside the stack's bitcoind container, as the lane's bash does. */
function bcli(...args: string[]): string {
  if (!BITCOIND) throw new Error('REGTEST_BITCOIND_CONTAINER is not set; run inside the regtest lane');
  return execFileSync(
    'docker',
    ['exec', BITCOIND, 'bitcoin-cli', '-regtest', '-rpcuser=ordpool', '-rpcpassword=ordpool', ...args],
    { encoding: 'utf8' },
  ).trim();
}
const bcliJson = <T>(...args: string[]): T => JSON.parse(bcli(...args)) as T;
const wcli = (...args: string[]): string => bcli(`-rpcwallet=${WALLET}`, ...args);
const wcliJson = <T>(...args: string[]): T => bcliJson<T>(`-rpcwallet=${WALLET}`, ...args);

/** Exact sats → BTC decimal string, no float round-trip (546 → "0.00000546"). */
function satsToBtc(sats: number): string {
  const s = String(sats).padStart(9, '0');
  return `${s.slice(0, -8)}.${s.slice(-8)}`;
}

interface Unspent { txid: string; vout: number; amount: number }

/** A confirmed wallet UTXO worth at least `minSats`, excluding `exclude` outpoints. */
function pickFundingUtxo(minSats: number, exclude: Set<string> = new Set()): Unspent {
  const pick = wcliJson<Unspent[]>('listunspent', '1').find(
    (u) => Math.round(u.amount * 1e8) >= minSats && !exclude.has(`${u.txid}:${u.vout}`),
  );
  if (!pick) throw new Error(`no confirmed UTXO >= ${minSats} sats in wallet ${WALLET}`);
  return pick;
}

/** Sign with the wallet, broadcast, return the txid. */
function signAndSend(inputs: object[], outputs: string, locktime: number): string {
  const raw = bcli('createrawtransaction', JSON.stringify(inputs), outputs, String(locktime));
  const signed = wcliJson<{ hex: string; complete: boolean }>('signrawtransactionwithwallet', raw);
  if (!signed.complete) throw new Error('signrawtransactionwithwallet left the tx incomplete');
  return bcli('sendrawtransaction', signed.hex);
}

function mine(blocks = 1): void {
  bcli('generatetoaddress', String(blocks), wcli('getnewaddress'));
}

async function poll<T>(fn: () => Promise<T | null>, label: string, tries = 90, delayMs = 2_000): Promise<T> {
  for (let i = 0; i < tries; i++) {
    const v = await fn();
    if (v !== null && v !== undefined) return v;
    await new Promise((r) => setTimeout(r, delayMs));
  }
  throw new Error(`timed out waiting for: ${label}`);
}

const ORD_API_URL = process.env.ORD_API_URL ?? stackUrl('ord');
const ELECTRS_API_URL = process.env.ELECTRS_API_URL ?? chainStack().urls.esplora;
const DATABASE_URL = process.env.DATABASE_URL ?? `mysql://cat21:cat21@127.0.0.1:${stackPort('mariadb')}/cat21`;

function configStub(value: string): ConfigService {
  // `get` answers nothing: no ELECTRS_SOCKET_PATH, so the electrs client uses HTTP.
  return { getOrThrow: () => value, get: () => undefined } as unknown as ConfigService;
}

/** The two CacheService hooks the sync calls; the cache itself is not under test. */
const cacheStub = { onNewCatsSynced: () => undefined, setProofOfCatWork: () => undefined } as unknown as CacheService;

describe('SyncService mint value against a REAL regtest cat21-ord + rbitcoin + MariaDB (no mock)', () => {
  let drizzle: DrizzleService;
  let ordClient: OrdClientService;
  let electrsClient: ElectrsClientService;
  let sync: SyncService;
  let mintTxid: string;
  let catNumber: number;

  beforeAll(async () => {
    drizzle = new DrizzleService(configStub(DATABASE_URL));
    await drizzle.onModuleInit(); // applies migrations, incl. 0015
    ordClient = new OrdClientService(configStub(ORD_API_URL));
    electrsClient = new ElectrsClientService(configStub(ELECTRS_API_URL));
    sync = new SyncService(drizzle, ordClient, electrsClient, cacheStub);

    // Mint: locktime 21, output 0 = a 2 500-sat wallet output (the cat).
    const funding = pickFundingUtxo(1_000_000);
    const catAddr = wcli('getnewaddress', '', 'bech32');
    const change = Math.round(funding.amount * 1e8) - MINT_SATS - FEE_SATS;
    mintTxid = signAndSend(
      [{ txid: funding.txid, vout: funding.vout }],
      `[{"${catAddr}":${satsToBtc(MINT_SATS)}},{"${wcli('getnewaddress')}":${satsToBtc(change)}}]`,
      21,
    );
    mine(1);
    catNumber = (await poll(() => ordClient.getCat(`${mintTxid}i0`), `cat21-ord to index mint ${mintTxid}`)).number;

    // Grow: input 0 = the cat, input 1 = funding, output 0 = 100 000 sats.
    const growFunding = pickFundingUtxo(1_000_000, new Set([`${mintTxid}:0`]));
    const growChange = Math.round(growFunding.amount * 1e8) + MINT_SATS - GROWN_SATS - FEE_SATS;
    const growTxid = signAndSend(
      [{ txid: mintTxid, vout: 0 }, { txid: growFunding.txid, vout: growFunding.vout }],
      `[{"${wcli('getnewaddress', '', 'bech32')}":${satsToBtc(GROWN_SATS)}},{"${wcli('getnewaddress')}":${satsToBtc(growChange)}}]`,
      0,
    );
    mine(1);
    await poll(async () => {
      const cat = await ordClient.getCat(catNumber);
      return cat && cat.value === GROWN_SATS ? cat : null;
    }, `cat21-ord to track cat #${catNumber} onto the ${GROWN_SATS}-sat output of ${growTxid}`);
  }, 300_000);

  afterAll(async () => {
    await drizzle?.onModuleDestroy();
  });

  /** The indexer row of the seeded cat, once the sync has inserted it. */
  async function syncedRow() {
    return poll(async () => {
      await sync.sync();
      const [row] = await drizzle.db.select().from(cats).where(eq(cats.catNumber, catNumber));
      return row ?? null;
    }, `the sync to insert cat #${catNumber}`);
  }

  it('stores the mint output value while ord reports the grown output', async () => {
    const row = await syncedRow();
    expect((await ordClient.getCat(catNumber))?.value).toBe(GROWN_SATS);
    expect(row.txHash).toBe(mintTxid);
    expect(row.value).toBe(MINT_SATS);
  }, 300_000);

  it('the boot-time backfill refills a NULL value from the mint tx', async () => {
    await syncedRow();
    await drizzle.db.update(cats).set({ value: null }).where(eq(cats.catNumber, catNumber));

    await sync.backfillMintValue();

    const [row] = await drizzle.db.select().from(cats).where(eq(cats.catNumber, catNumber));
    expect(row.value).toBe(MINT_SATS);
  }, 300_000);

  it('the migrated cats table accepts NULL in sat and value', async () => {
    const [rows] = (await drizzle.db.execute(sql`
      SELECT COLUMN_NAME AS name, IS_NULLABLE AS nullable FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'cats' AND COLUMN_NAME IN ('sat', 'value')
      ORDER BY COLUMN_NAME`)) as unknown as [{ name: string; nullable: string }[]];
    expect(rows).toEqual([
      { name: 'sat', nullable: 'YES' },
      { name: 'value', nullable: 'YES' },
    ]);
  });
});
