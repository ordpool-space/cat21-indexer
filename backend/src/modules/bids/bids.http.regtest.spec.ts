/**
 * @test-kind integration
 * Real:   BidsController over HTTP (Nest + Fastify, the ValidationPipe and NoStoreOnErrorFilter of main.ts), Cat21SessionGuard,
 *         the throttler, BidsService, OrdClientService, ElectrsClientService, DrizzleService; bitcoind, rbitcoin, cat21-ord and
 *         MariaDB of the regtest stack, with a cat and a buyer's coin this spec creates; bids signed with the buyer's key
 * Faked:  ConfigService -> a stub answering the stack's URLs
 * Proves: a buyer can bid on a cat with a coin that exists, raise the bid and withdraw it; a bid funded by a coin that does not
 *         exist or that is larger on paper than on chain is refused, and nobody else can withdraw a bid; what the site reads
 *         for a coin with bids, without bids and for an output index that is no number
 */
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { base64 } from '@scure/base';
import * as btc from '@scure/btc-signer';
import { Network } from 'ordpool-sdk/network';
import { testTaprootAddress } from 'ordpool-sdk/testing';

import { CAT_SATS, dropDatabase, mintCat, session, startOrderbookApp } from '../shared/__fixtures__/regtest-orderbook';
import { DrizzleService } from '../shared/drizzle/drizzle.service';
import { bidsArchive } from '../shared/drizzle/schema/orderbook-archive';
import { BidsController } from './bids.controller';
import { BidsService } from './bids.service';

// A database of its own: the feed counts every bid, and the other specs place some.
const DATABASE = 'cat21_bids_http_spec';
const REGTEST = { bech32: 'bcrt', pubKeyHash: 0x6f, scriptHash: 0xc4, wif: 0xef };
const FUNDING_SATS = 200_000;
const FEE_SATS = 5_000;

const SELLER_KEY = new Uint8Array(32).fill(0x23);
const BUYER_KEY = new Uint8Array(32).fill(0x24);
const STRANGER_KEY = new Uint8Array(32).fill(0x25);
const PAYMENT_KEY = new Uint8Array(32).fill(0x26);
const SELLER = testTaprootAddress(SELLER_KEY, Network.Regtest);
const BUYER = testTaprootAddress(BUYER_KEY, Network.Regtest);
const PAYMENT = btc.getAddress('wpkh', PAYMENT_KEY, REGTEST) as string;

const scriptOf = (address: string) => btc.OutScript.encode(btc.Address(REGTEST).decode(address));

describe('the bid endpoints over HTTP against a REAL chain, index and database (no mock)', () => {
  let app: NestFastifyApplication;
  let txid: string;
  let cat: number;

  const get = (url: string) => app.inject({ method: 'GET', url });
  const bidsOnCat = async () => (await get(`/api/v1/bids/outpoint/${txid}/0`)).json() as { bidSats: number }[];

  /** ord's offer layout: the seller's cat unsigned at input 0, the buyer's coin signed and finalised at input 1. */
  function signedBid(bidSats: number, coin: { txid: string; sats: number }): string {
    const tx = new btc.Transaction({ lockTime: 21 });
    tx.addInput({ txid, index: 0, sequence: 0xfffffffd, witnessUtxo: { script: scriptOf(SELLER), amount: BigInt(CAT_SATS) } });
    tx.addInput({ txid: coin.txid, index: 1, sequence: 0xfffffffd, witnessUtxo: { script: scriptOf(PAYMENT), amount: BigInt(coin.sats) } });
    tx.addOutput({ script: scriptOf(BUYER), amount: BigInt(CAT_SATS) });
    tx.addOutput({ script: scriptOf(SELLER), amount: BigInt(bidSats + CAT_SATS) });
    tx.addOutput({ script: scriptOf(PAYMENT), amount: BigInt(coin.sats - bidSats - CAT_SATS - FEE_SATS) });
    tx.signIdx(PAYMENT_KEY, 1);
    tx.finalizeIdx(1);
    return base64.encode(tx.toPSBT());
  }
  const post = (bidSats: number, coin = { txid, sats: FUNDING_SATS }) => app.inject({
    method: 'POST',
    url: '/api/v1/bids',
    headers: session(BUYER_KEY),
    payload: {
      network: 'regtest', catTxid: txid, catVout: 0, cats: [cat], headlineCatNumber: cat, bidSats,
      buyerOrdinalsAddress: BUYER, buyerPaymentAddress: PAYMENT, sellerPaymentAddress: SELLER, psbtBase64: signedBid(bidSats, coin),
    },
  });
  const withdraw = (privateKey: Uint8Array) => app.inject({ method: 'DELETE', url: `/api/v1/bids/outpoint/${txid}/0?buyer=${BUYER}`, headers: session(privateKey) });

  beforeAll(async () => {
    app = await startOrderbookApp(DATABASE, BidsController, BidsService);
    // Output 0 is the seller's cat, output 1 the coin the buyer bids with.
    ({ txid, cat } = await mintCat(app, [{ address: SELLER, sats: CAT_SATS }, { address: PAYMENT, sats: FUNDING_SATS }]));
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    await dropDatabase(DATABASE);
  });

  it('GET the bids on a coin: none for a cat without bids and for a coin nobody knows, 400 for an index that is no number', async () => {
    for (const coin of [`${txid}/0`, `${'ff'.repeat(32)}/0`]) {
      const res = await get(`/api/v1/bids/outpoint/${coin}`);
      expect({ status: res.statusCode, body: res.json() }).toEqual({ status: 200, body: [] });
    }
    expect((await get(`/api/v1/bids/outpoint/${txid}/none`)).statusCode).toBe(400);
  });

  it('POST: a bid with a coin that does not exist, or that claims more sats than it holds, is refused; no bid is listed', async () => {
    const phantom = await post(21_000, { txid: 'ff'.repeat(32), sats: FUNDING_SATS });
    expect({ status: phantom.statusCode, code: phantom.json().code }).toEqual({ status: 400, code: 'psbt-buyer-input-unspendable' });
    const inflated = await post(21_000, { txid, sats: FUNDING_SATS * 2 });
    expect({ status: inflated.statusCode, code: inflated.json().code }).toEqual({ status: 400, code: 'psbt-prevout-amount-mismatch' });
    expect(await bidsOnCat()).toEqual([]);
  });

  it('POST, POST again and DELETE: the buyer bids, raises the bid and withdraws it; a stranger cannot withdraw it', async () => {
    expect((await post(21_000)).statusCode).toBe(201);
    expect(await bidsOnCat()).toMatchObject([{ bidSats: 21_000, buyerOrdinalsAddress: BUYER, sellerPaymentAddress: SELLER, cats: [cat] }]);
    expect((await post(42_000)).statusCode).toBe(201);
    expect((await get('/api/v1/bids/25/1')).json()).toMatchObject({ total: 1, items: [{ catTxid: txid, bidSats: 42_000 }] });

    const stranger = await withdraw(STRANGER_KEY);
    expect({ status: stranger.statusCode, code: stranger.json().code }).toEqual({ status: 401, code: 'session-address-mismatch' });
    expect(await bidsOnCat()).toMatchObject([{ bidSats: 42_000 }]);

    expect((await withdraw(BUYER_KEY)).statusCode).toBe(204);
    expect(await bidsOnCat()).toEqual([]);
    const archived = await app.get(DrizzleService).db.select().from(bidsArchive);
    expect(archived.map((r) => [r.bidSats, r.closeReason]).sort()).toEqual([[21_000, 'superseded'], [42_000, 'cancelled']]);
  });
});
