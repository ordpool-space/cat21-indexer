/**
 * @test-kind integration
 * Real:   AsksController over HTTP (Nest + Fastify, the ValidationPipe and NoStoreOnErrorFilter of main.ts), Cat21SessionGuard,
 *         the throttler, AsksService, OrdClientService, ElectrsClientService, DrizzleService; bitcoind, rbitcoin, cat21-ord and
 *         MariaDB of the regtest stack, with a cat this spec mints to a key it holds
 * Faked:  ConfigService -> a stub answering the stack's URLs
 * Proves: the holder of a cat can list it, list it again at another price and withdraw it; nobody else can list or withdraw it,
 *         a coin that does not exist is refused, and so is a payTo of another network; what the site reads for a listed, an unlisted and an invalid cat number
 */
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Network } from 'ordpool-sdk/network';
import { testTaprootAddress } from 'ordpool-sdk/testing';

import { CAT_SATS, dropDatabase, mintCat, session, startOrderbookApp } from '../shared/__fixtures__/regtest-orderbook';
import { DrizzleService } from '../shared/drizzle/drizzle.service';
import { asksArchive } from '../shared/drizzle/schema/orderbook-archive';
import { AsksController } from './asks.controller';
import { AsksService } from './asks.service';

// A database of its own: the feed counts every ask, and the other specs list some.
const DATABASE = 'cat21_asks_http_spec';
const SELLER_KEY = new Uint8Array(32).fill(0x21);
const STRANGER_KEY = new Uint8Array(32).fill(0x22);
const SELLER = testTaprootAddress(SELLER_KEY, Network.Regtest);

describe('the ask endpoints over HTTP against a REAL chain, index and database (no mock)', () => {
  let app: NestFastifyApplication;
  let txid: string;
  let cat: number;

  const get = (url: string) => app.inject({ method: 'GET', url });
  const listed = async () => (await get(`/api/v1/asks/cat/${cat}`)).json() as { askSats: number; ordinalsAddress: string } | null;
  const post = (privateKey: Uint8Array, body: Record<string, unknown> = {}) => app.inject({
    method: 'POST',
    url: '/api/v1/asks',
    headers: session(privateKey),
    payload: { catNumber: cat, cats: [cat], network: 'regtest', askSats: 21_000, payTo: SELLER, catTxid: txid, catVout: 0, ordinalsAddress: testTaprootAddress(privateKey, Network.Regtest), ...body },
  });
  const withdraw = (privateKey: Uint8Array) => app.inject({ method: 'DELETE', url: `/api/v1/asks/cat/${cat}`, headers: session(privateKey) });

  beforeAll(async () => {
    app = await startOrderbookApp(DATABASE, AsksController, AsksService);
    ({ txid, cat } = await mintCat(app, [{ address: SELLER, sats: CAT_SATS }]));
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    await dropDatabase(DATABASE);
  });

  it('GET an ask: a cat that is not listed and one that does not exist are 200 with null, no number is 400', async () => {
    for (const number of [cat, 99_999_999]) {
      const res = await get(`/api/v1/asks/cat/${number}`);
      expect({ status: res.statusCode, body: res.json(), cache: res.headers['cache-control'] }).toEqual({ status: 200, body: null, cache: 'no-store' });
    }
    expect((await get('/api/v1/asks/cat/none')).statusCode).toBe(400);
  });

  it('GET the feed: empty without asks, and a page that is no number is 400', async () => {
    const res = await get('/api/v1/asks/25/1');
    expect({ status: res.statusCode, body: res.json() }).toEqual({ status: 200, body: { total: 0, currentPage: 1, itemsPerPage: 25, items: [] } });
    expect((await get('/api/v1/asks/25/none')).statusCode).toBe(400);
  });

  it('POST: a stranger cannot list the cat, a coin that does not exist and an address of another network are refused; nothing is listed', async () => {
    const stranger = await post(STRANGER_KEY);
    expect({ status: stranger.statusCode, code: stranger.json().code }).toEqual({ status: 400, code: 'not-current-owner' });
    const phantom = await post(SELLER_KEY, { catTxid: 'ff'.repeat(32) });
    expect({ status: phantom.statusCode, code: phantom.json().code }).toEqual({ status: 400, code: 'cat-not-found' });
    const otherNetwork = await post(SELLER_KEY, { payTo: testTaprootAddress(SELLER_KEY, Network.Mainnet) });
    expect({ status: otherNetwork.statusCode, code: otherNetwork.json().code }).toEqual({ status: 400, code: 'invalid-pay-to' });
    expect(await listed()).toBeNull();
  });

  it('POST, POST again and DELETE: the holder lists, changes the price and withdraws; a stranger withdraws nothing', async () => {
    expect((await post(SELLER_KEY)).statusCode).toBe(201);
    expect(await listed()).toMatchObject({ askSats: 21_000, ordinalsAddress: SELLER, catTxid: txid, catVout: 0, cats: [cat] });
    expect((await post(SELLER_KEY, { askSats: 42_000 })).statusCode).toBe(201);
    expect((await get('/api/v1/asks/25/1')).json()).toMatchObject({ total: 1, items: [{ catNumber: cat, askSats: 42_000 }] });

    // The answer does not say whether the row was there; the row does.
    expect((await withdraw(STRANGER_KEY)).statusCode).toBe(204);
    expect(await listed()).toMatchObject({ askSats: 42_000 });

    expect((await withdraw(SELLER_KEY)).statusCode).toBe(204);
    expect(await listed()).toBeNull();
    const archived = await app.get(DrizzleService).db.select().from(asksArchive);
    expect(archived.map((r) => [r.askSats, r.closeReason]).sort()).toEqual([[21_000, 'superseded'], [42_000, 'cancelled']]);
  });
});
