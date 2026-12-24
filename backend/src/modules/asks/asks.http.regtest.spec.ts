/**
 * @test-kind integration
 * Real:   AsksController over HTTP (Nest + Fastify, the ValidationPipe and NoStoreOnErrorFilter of main.ts), Cat21SessionGuard,
 *         the throttler, AsksService, OrdClientService, ElectrsClientService, DrizzleService; bitcoind, electrs, cat21-ord and
 *         MariaDB of the regtest stack, with a cat this spec mints to a key it holds
 * Faked:  ConfigService -> a stub answering the stack's URLs
 * Proves: the holder of a cat can list it, list it again at another price and withdraw it; nobody else can list or withdraw it,
 *         and a coin that does not exist is refused; what the site reads for a listed, an unlisted and an invalid cat number
 */
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpAdapterHost } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { createConnection } from 'mysql2/promise';
import { execFileSync } from 'node:child_process';
import { Network } from 'ordpool-sdk/network';
import { buildCat21SessionMessage } from 'ordpool-sdk/cat21-session';
import { stackPort, stackUrl } from 'ordpool-sdk/e2e/stack';
import { signTestBip322Message, testTaprootAddress } from 'ordpool-sdk/testing';

import { DrizzleService } from '../shared/drizzle/drizzle.service';
import { asksArchive } from '../shared/drizzle/schema/orderbook-archive';
import { NoStoreOnErrorFilter } from '../shared/no-store-on-error.filter';
import { THROTTLER_OPTIONS } from '../shared/throttle-tracker';
import { ElectrsClientService } from '../sync/electrs-client.service';
import { OrdClientService } from '../sync/ord-client.service';
import { AsksController } from './asks.controller';
import { AsksService } from './asks.service';

// A database of its own: the feed counts every ask, and the other specs list some.
const DATABASE = 'cat21_asks_http_spec';
const SERVER_URL = `mysql://root:ordpool@127.0.0.1:${stackPort('mariadb')}`;
const CONFIG: Record<string, string> = { DATABASE_URL: `${SERVER_URL}/${DATABASE}`, ORD_API_URL: stackUrl('ord'), ELECTRS_API_URL: stackUrl('electrs') };
const WALLET = process.env.REGTEST_WALLET || 'ordpool-e2e';
const CAT_SATS = 2_500;
const FEE_SATS = 5_000;

const SELLER_KEY = new Uint8Array(32).fill(0x21);
const STRANGER_KEY = new Uint8Array(32).fill(0x22);
const SELLER = testTaprootAddress(SELLER_KEY, Network.Regtest);

function bcli(...args: string[]): string {
  const container = process.env.REGTEST_BITCOIND_CONTAINER;
  if (!container) throw new Error('REGTEST_BITCOIND_CONTAINER is not set; run inside the regtest lane');
  return execFileSync('docker', ['exec', container, 'bitcoin-cli', '-regtest', '-rpcuser=ordpool', '-rpcpassword=ordpool', ...args], { encoding: 'utf8' }).trim();
}
const wallet = (...args: string[]) => bcli(`-rpcwallet=${WALLET}`, ...args);
const btc = (sats: number) => (sats / 1e8).toFixed(8);

async function onServer(...statements: string[]): Promise<void> {
  const connection = await createConnection(SERVER_URL);
  try {
    for (const statement of statements) await connection.query(statement);
  } finally {
    await connection.end();
  }
}

/** The headers a signed-in wallet sends. */
function session(privateKey: Uint8Array): Record<string, string> {
  const address = testTaprootAddress(privateKey, Network.Regtest);
  const validUntilIso = new Date(Date.now() + 3_600_000).toISOString();
  return {
    'x-cat21-session-address': address,
    'x-cat21-session-valid-until': validUntilIso,
    'x-cat21-session-signature': signTestBip322Message({ privateKey, message: buildCat21SessionMessage({ address, validUntilIso }), network: Network.Regtest }),
  };
}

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
    process.env.BACKEND_NETWORK = 'regtest';
    await onServer(`DROP DATABASE IF EXISTS ${DATABASE}`, `CREATE DATABASE ${DATABASE}`);
    const module = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot(THROTTLER_OPTIONS)],
      controllers: [AsksController],
      providers: [
        AsksService,
        DrizzleService,
        OrdClientService,
        ElectrsClientService,
        { provide: ConfigService, useValue: { getOrThrow: (key: string) => CONFIG[key], get: () => undefined } },
      ],
    }).compile();
    app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter({ logger: false }));
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new NoStoreOnErrorFilter(app.get(HttpAdapterHost)));
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    // A mint (nLockTime 21) whose cat goes to the seller's own key.
    const coin = (JSON.parse(wallet('listunspent', '1')) as { txid: string; vout: number; amount: number }[]).find((u) => u.amount >= 0.01);
    if (!coin) throw new Error(`no coin of 0.01 BTC or more in wallet ${WALLET}`);
    const change = Math.round(coin.amount * 1e8) - CAT_SATS - FEE_SATS;
    const raw = bcli('createrawtransaction', JSON.stringify([{ txid: coin.txid, vout: coin.vout }]), `[{"${SELLER}":${btc(CAT_SATS)}},{"${wallet('getnewaddress')}":${btc(change)}}]`, '21');
    txid = bcli('sendrawtransaction', (JSON.parse(wallet('signrawtransactionwithwallet', raw)) as { hex: string }).hex);
    bcli('generatetoaddress', '1', wallet('getnewaddress'));

    const ord = app.get(OrdClientService);
    const electrs = app.get(ElectrsClientService);
    for (;;) {
      const [found, tx] = [await ord.getCat(`${txid}i0`), await electrs.getTxIo(txid)];
      if (found && typeof tx === 'object' && tx.confirmation) { cat = found.number; break; }
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    await onServer(`DROP DATABASE IF EXISTS ${DATABASE}`);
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

  it('POST: a stranger cannot list the cat, and a coin that does not exist is refused; nothing is listed', async () => {
    const stranger = await post(STRANGER_KEY);
    expect({ status: stranger.statusCode, code: stranger.json().code }).toEqual({ status: 400, code: 'not-current-owner' });
    const phantom = await post(SELLER_KEY, { catTxid: 'ff'.repeat(32) });
    expect({ status: phantom.statusCode, code: phantom.json().code }).toEqual({ status: 400, code: 'cat-not-found' });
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
