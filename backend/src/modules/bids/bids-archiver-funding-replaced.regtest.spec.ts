import { execFileSync } from 'node:child_process';

import type { ConfigService } from '@nestjs/config';
import { base64, hex } from '@scure/base';
import * as btc from '@scure/btc-signer';
import { and, eq } from 'drizzle-orm';
import { chainStack, stackPort, stackUrl } from 'ordpool-sdk/e2e/stack';

import { DrizzleService } from '../shared/drizzle/drizzle.service';
import { bids } from '../shared/drizzle/schema/bids';
import { bidsArchive } from '../shared/drizzle/schema/orderbook-archive';
import { ElectrsClientService } from '../sync/electrs-client.service';
import { OrdClientService } from '../sync/ord-client.service';
import { BidsArchiver } from './bids.archiver';
import { BidsService } from './bids.service';

/**
 * REAL integration test, no mock: a bid whose buyer funding tx was unconfirmed
 * when the bid was posted, and that funding tx is then replaced by RBF.
 *
 * The replaced tx is gone from rbitcoin, so the bid's funding outpoint never
 * appears. The archiver reads the parent outpoint recorded in
 * `unconfirmedFunding` and finds it spent by the replacement. It keeps the bid
 * while the replacement is one block deep and archives it as
 * `funding-replaced` at two confirmations (`ORDERBOOK_CLOSE_CONFIRMATIONS`).
 *
 * The PSBT is a parseable placeholder: input 0 is the real cat outpoint, input
 * 1 the replaced funding outpoint. The archiver reads only its outpoints.
 *
 * Mutation check: make `replacedFundingTxid` return null and the final
 * archive assertion reds.
 */

const CAT_SATS = 2_500; // a non-546 size, so size handling is exercised too
const MINT_FEE_SATS = 5_000;
const FUNDING_SATS = 50_000;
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
function bcliJson<T>(...args: string[]): T {
  return JSON.parse(bcli(...args)) as T;
}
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
  const unspent = wcliJson<Unspent[]>('listunspent', '1');
  const pick = unspent.find(
    (u) => Math.round(u.amount * 1e8) >= minSats && !exclude.has(`${u.txid}:${u.vout}`),
  );
  if (!pick) throw new Error(`no confirmed UTXO >= ${minSats} sats in wallet ${WALLET}`);
  return pick;
}

function mine(blocks = 1): void {
  const addr = wcli('getnewaddress');
  bcli('generatetoaddress', String(blocks), addr);
}

/** Mine one more block and wait until rbitcoin reports it as its tip, so a spend one block deep reaches `ORDERBOOK_CLOSE_CONFIRMATIONS`. */
async function mineSecondConfirmation(electrs: { getTipHeight(): Promise<number | 'unknown'> }): Promise<void> {
  mine(1);
  const height = Number(bcli('getblockcount'));
  await poll(async () => ((await electrs.getTipHeight()) === height ? height : null), `rbitcoin to reach tip ${height}`);
}

async function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function poll<T>(fn: () => Promise<T | null>, label: string, tries = 90, delayMs = 2_000): Promise<T> {
  for (let i = 0; i < tries; i++) {
    const v = await fn();
    if (v !== null && v !== undefined) return v;
    await sleep(delayMs);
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

describe('BidsArchiver archives a bid whose unconfirmed funding tx was replaced (regtest, no mock)', () => {
  let drizzle: DrizzleService;
  let electrsClient: ElectrsClientService;
  let archiver: BidsArchiver;
  let mintTxid: string;
  let catNumber: number;
  const bidNetwork = 'regtest';
  const BUYER = 'bcrt1pfundingreplaced0000000000000000000000000000000000000000000';

  beforeAll(async () => {
    process.env.BACKEND_NETWORK = bidNetwork;
    drizzle = new DrizzleService(configStub(DATABASE_URL));
    await drizzle.onModuleInit();
    const ordClient = new OrdClientService(configStub(ORD_API_URL));
    electrsClient = new ElectrsClientService(configStub(ELECTRS_API_URL));
    archiver = new BidsArchiver(drizzle, ordClient, electrsClient, new BidsService(drizzle, ordClient, electrsClient));

    // A cat the bid can stand on: a locktime=21 mint, confirmed.
    const funding = pickFundingUtxo(1_000_000);
    const catAddr = wcli('getnewaddress', '', 'bech32');
    const changeSats = Math.round(funding.amount * 1e8) - CAT_SATS - MINT_FEE_SATS;
    const mintRaw = bcli(
      'createrawtransaction',
      JSON.stringify([{ txid: funding.txid, vout: funding.vout }]),
      `[{"${catAddr}":${satsToBtc(CAT_SATS)}},{"${wcli('getnewaddress')}":${satsToBtc(changeSats)}}]`,
      '21',
    );
    mintTxid = bcli('sendrawtransaction', wcliJson<{ hex: string }>('signrawtransactionwithwallet', mintRaw).hex);
    mine(1);
    catNumber = (await poll(() => ordClient.getCat(`${mintTxid}i0`), `cat21-ord to index mint ${mintTxid}`)).number;
  }, 300_000);

  afterAll(async () => {
    if (drizzle?.db && mintTxid) {
      await drizzle.db.delete(bids).where(and(eq(bids.catTxid, mintTxid), eq(bids.catVout, 0)));
      await drizzle.db.delete(bidsArchive).where(and(eq(bidsArchive.catTxid, mintTxid), eq(bidsArchive.catVout, 0)));
    }
    await drizzle?.onModuleDestroy();
  });

  it('keeps the bid while the replacement is one block deep and archives it as `funding-replaced` at two', async () => {
    // --- The buyer's funding tx A: unconfirmed, RBF-signalling, output 0 funds the bid ---
    const parent = pickFundingUtxo(1_000_000, new Set([`${mintTxid}:1`]));
    const parentSats = Math.round(parent.amount * 1e8);
    const fundingRaw = bcli(
      'createrawtransaction',
      JSON.stringify([{ txid: parent.txid, vout: parent.vout, sequence: 0xfffffffd }]),
      `[{"${wcli('getnewaddress', '', 'bech32')}":${satsToBtc(FUNDING_SATS)}},` +
        `{"${wcli('getrawchangeaddress', 'bech32')}":${satsToBtc(parentSats - FUNDING_SATS - MINT_FEE_SATS)}}]`,
    );
    const fundingTxid = bcli('sendrawtransaction', wcliJson<{ hex: string }>('signrawtransactionwithwallet', fundingRaw).hex);

    // What BidsService.create records for it: the tx is unconfirmed, and it spends `parent`.
    const fundingIo = await poll(async () => {
      const io = await electrsClient.getTxIo(fundingTxid);
      return typeof io === 'object' ? io : null;
    }, `rbitcoin to see funding tx ${fundingTxid}`);
    expect(fundingIo.confirmation).toBeNull();
    const unconfirmedFunding = [{ txid: fundingTxid, parents: fundingIo.vin.map((v) => ({ txid: v.txid, vout: v.vout })) }];
    expect(unconfirmedFunding[0].parents).toEqual([{ txid: parent.txid, vout: parent.vout }]);

    const placeholder = new btc.Transaction({ allowUnknownInputs: true, allowUnknownOutputs: true });
    // Any 20 bytes form a valid P2WPKH script; the archiver never reads it.
    const p2wpkh = hex.decode('0014' + '11'.repeat(20));
    placeholder.addInput({ txid: mintTxid, index: 0, witnessUtxo: { script: p2wpkh, amount: BigInt(CAT_SATS) } });
    placeholder.addInput({ txid: fundingTxid, index: 0, witnessUtxo: { script: p2wpkh, amount: BigInt(FUNDING_SATS) } });
    placeholder.addOutput({ script: p2wpkh, amount: BigInt(CAT_SATS) });
    await drizzle.db.insert(bids).values({
      network: bidNetwork,
      catTxid: mintTxid,
      catVout: 0,
      catsOnUtxo: [catNumber],
      headlineCatNumber: catNumber,
      bidSats: 40_000,
      buyerOrdinalsAddress: BUYER,
      buyerPaymentAddress: anyWalletAddress(),
      sellerPaymentAddress: anyWalletAddress(),
      psbtBase64: base64.encode(placeholder.toPSBT()),
      unconfirmedFunding,
    });

    // --- RBF: the wallet replaces A with B, which spends the same parent ---
    const replacementTxid = wcliJson<{ txid: string }>('bumpfee', fundingTxid).txid;
    expect(replacementTxid).not.toBe(fundingTxid);
    mine(1);
    await poll(async () => {
      const io = await electrsClient.getTxIo(replacementTxid);
      return typeof io === 'object' && io.confirmation ? io : null;
    }, `rbitcoin to report replacement ${replacementTxid} confirmed`);

    const openBid = () => drizzle.db.select().from(bids).where(and(eq(bids.catTxid, mintTxid), eq(bids.catVout, 0)));

    // One confirmation: a one-block reorg could still bring A back.
    await archiver.runArchive();
    expect(await openBid()).toHaveLength(1);

    await mineSecondConfirmation(electrsClient);
    await archiver.runArchive();

    expect(await openBid()).toHaveLength(0);
    const archived = await drizzle.db
      .select()
      .from(bidsArchive)
      .where(and(eq(bidsArchive.catTxid, mintTxid), eq(bidsArchive.catVout, 0)));
    expect(archived).toHaveLength(1);
    expect(archived[0]).toMatchObject({ closeReason: 'funding-replaced', bidSats: 40_000, unconfirmedFunding, settleTxid: null });
  }, 300_000);
});

/** A fresh wallet address for the bid's address fields, which the archiver never reads. */
function anyWalletAddress(): string {
  return wcli('getnewaddress', '', 'bech32');
}
