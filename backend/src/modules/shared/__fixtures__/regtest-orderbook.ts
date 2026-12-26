/**
 * What the orderbook's HTTP specs share on the regtest stack: a database of their own, the app as main.ts builds it, a
 * signed-in wallet's headers, coins sent to a key the spec holds and a cat minted to one. Nothing here is faked but
 * ConfigService, which answers the stack's URLs.
 */
import { Type, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpAdapterHost } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { createConnection } from 'mysql2/promise';
import { execFileSync } from 'node:child_process';
import { buildCat21SessionMessage } from 'ordpool-sdk/cat21-session';
import { chainStack, stackPort, stackUrl } from 'ordpool-sdk/e2e/stack';
import { Network } from 'ordpool-sdk/network';
import { signTestBip322Message, testTaprootAddress } from 'ordpool-sdk/testing';

import { ElectrsClientService } from '../../sync/electrs-client.service';
import { OrdClientService } from '../../sync/ord-client.service';
import { DrizzleService } from '../drizzle/drizzle.service';
import { limitBodyEntries } from '../body-entry-limit';
import { NoStoreOnErrorFilter } from '../no-store-on-error.filter';
import { THROTTLER_OPTIONS } from '../throttle-tracker';

export const SERVER_URL = `mysql://root:ordpool@127.0.0.1:${stackPort('mariadb')}`;
const WALLET = process.env.REGTEST_WALLET || 'ordpool-e2e';
const FEE_SATS = 5_000;

export const CAT_SATS = 2_500;

/** `bitcoin-cli` of the stack's node. */
export function bcli(...args: string[]): string {
  const container = process.env.REGTEST_BITCOIND_CONTAINER;
  if (!container) throw new Error('REGTEST_BITCOIND_CONTAINER is not set; run inside the regtest lane');
  return execFileSync('docker', ['exec', container, 'bitcoin-cli', '-regtest', '-rpcuser=ordpool', '-rpcpassword=ordpool', ...args], { encoding: 'utf8' }).trim();
}
export const wallet = (...args: string[]) => bcli(`-rpcwallet=${WALLET}`, ...args);
const btc = (sats: number) => (sats / 1e8).toFixed(8);

export async function onServer(...statements: string[]): Promise<void> {
  const connection = await createConnection(SERVER_URL);
  try {
    for (const statement of statements) await connection.query(statement);
  } finally {
    await connection.end();
  }
}

export const dropDatabase = (database: string) => onServer(`DROP DATABASE IF EXISTS ${database}`);

/** The app as main.ts builds it, on an empty database named `database`. */
export async function startOrderbookApp(database: string, controller: Type, service: Type): Promise<NestFastifyApplication> {
  process.env.BACKEND_NETWORK = 'regtest';
  await onServer(`DROP DATABASE IF EXISTS ${database}`, `CREATE DATABASE ${database}`);
  const config: Record<string, string> = { DATABASE_URL: `${SERVER_URL}/${database}`, ORD_API_URL: stackUrl('ord'), ELECTRS_API_URL: chainStack().urls.esplora };
  const module = await Test.createTestingModule({
    imports: [ThrottlerModule.forRoot(THROTTLER_OPTIONS)],
    controllers: [controller],
    providers: [
      service,
      DrizzleService,
      OrdClientService,
      ElectrsClientService,
      { provide: ConfigService, useValue: { getOrThrow: (key: string) => config[key], get: () => undefined } },
    ],
  }).compile();
  const app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter({ logger: false }));
  limitBodyEntries(app);
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.useGlobalFilters(new NoStoreOnErrorFilter(app.get(HttpAdapterHost)));
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return app;
}

/** The headers a wallet signed in with `privateKey` sends. */
export function session(privateKey: Uint8Array): Record<string, string> {
  const address = testTaprootAddress(privateKey, Network.Regtest);
  const validUntilIso = new Date(Date.now() + 3_600_000).toISOString();
  return {
    'x-cat21-session-address': address,
    'x-cat21-session-valid-until': validUntilIso,
    'x-cat21-session-signature': signTestBip322Message({ privateKey, message: buildCat21SessionMessage({ address, validUntilIso }), network: Network.Regtest }),
  };
}

/** Broadcasts one transaction with nLockTime 21 that pays `outputs`, a cat mint, from a confirmed coin of the wallet. */
export function broadcastMint(outputs: { address: string; sats: number }[]): string {
  const spent = outputs.reduce((sum, o) => sum + o.sats, FEE_SATS);
  const coin = (JSON.parse(wallet('listunspent', '1')) as { txid: string; vout: number; amount: number }[])
    .find((u) => Math.round(u.amount * 1e8) >= spent + 100_000);
  if (!coin) throw new Error(`no coin of ${spent + 100_000} sats or more in wallet ${WALLET}`);
  const change = { address: wallet('getnewaddress'), sats: Math.round(coin.amount * 1e8) - spent };
  const raw = bcli(
    'createrawtransaction',
    JSON.stringify([{ txid: coin.txid, vout: coin.vout }]),
    `[${[...outputs, change].map((o) => `{"${o.address}":${btc(o.sats)}}`).join(',')}]`,
    '21',
  );
  return bcli('sendrawtransaction', (JSON.parse(wallet('signrawtransactionwithwallet', raw)) as { hex: string }).hex);
}

/**
 * Pays `outputs` in one confirmed transaction with nLockTime 21, so a cat sits on output 0, and waits until cat21-ord and
 * rbitcoin both know it. Fails naming the one that does not.
 */
export async function mintCat(app: NestFastifyApplication, outputs: { address: string; sats: number }[]): Promise<{ txid: string; cat: number }> {
  const txid = broadcastMint(outputs);
  bcli('generatetoaddress', '1', wallet('getnewaddress'));
  // Ends well before the 180 s a spec gives its beforeAll, so the message below is what the log shows.
  const deadline = Date.now() + 120_000;
  let missing: string[];
  do {
    const found = await app.get(OrdClientService).getCat(`${txid}i0`);
    const tx = await app.get(ElectrsClientService).getTxIo(txid);
    const confirmed = typeof tx === 'object' && tx.confirmation !== null;
    if (found && confirmed) return { txid, cat: found.number };
    missing = [...(found ? [] : ['cat21-ord has no cat for it']), ...(confirmed ? [] : ['rbitcoin does not report it confirmed'])];
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  } while (Date.now() < deadline);
  throw new Error(`mint ${txid} not indexed after 120 s: ${missing.join(', ')}`);
}
