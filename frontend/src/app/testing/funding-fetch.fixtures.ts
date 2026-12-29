import { hex } from '@scure/base';
import * as btc from '@scure/btc-signer';
import { CAT21_POSTAGE_SATS, Cat21SdkConfig, CatId, Network, TxnOutput, cat21OrdKeyOfCat } from 'ordpool-sdk';
import { CapturedCoinAnswers, OUTSPEND_ANSWERS, OutputFixture, builtCoinAnswers, preciseFeesFixture, routesForCoinAnswers } from 'ordpool-sdk/testing';

/**
 * The network boundary of the SDK's `Cat21Service` and `UtxoContentScanner`,
 * faked at `fetch`, so a spec runs both classes for real: electrs' UTXO list
 * (`GET <mempool>/api/address/<a>/utxo`, `TxnOutput[]`, rows built from the
 * SDK's captured `electrsConfirmedUtxoFixture` / `electrsUnconfirmedUtxoFixture`,
 * as `fundingCoin` does), the fee tiers (`GET <mempool>/api/v1/fees/precise`,
 * the SDK's `preciseFeesFixture`), the per-outpoint `/output` answers of ord
 * and cat21-ord (the SDK's `OutputFixture` builders: `cleanOutputFixture`,
 * `inscribedOutputFixture`, `notIndexedOutputFixture`, ...), cat21-ord's
 * `GET /inscription/<id>` (where the scanner reads a cat's number; the
 * `catInscription` a `catOutputFixture` carries), electrs' outspend
 * (`GET <mempool>/api/tx/<txid>/outspend/<vout>`, the SDK's captured
 * `OUTSPEND_ANSWERS`, unspent unless `setOutspend` says otherwise) and the broadcast
 * (`POST <mempool>/api/tx` with the raw tx hex as the body, answered with the
 * txid as plain text, as esplora's `POST /tx` does). A URL nothing here answers
 * is recorded in `unexpected` and fails with 404, so a spec can assert the page
 * asked for nothing else.
 */
export const FUNDING_TEST_CONFIG: Cat21SdkConfig = {
  mempoolApiUrl: 'http://electrs.test',
  cat21ApiUrl: 'http://cat21-api.test',
  ordApiUrl: 'http://ord.test',
  cat21OrdApiUrl: 'http://cat21-ord.test',
  // The ord answers the specs serve are the SDK's captured regtest outputs
  // (bcrt1 addresses), and the SDK refuses to scan an output of another
  // network, so the scan names regtest; palindromes stay off, as in the
  // SDK's own specs.
  contentScan: { network: Network.Regtest, rarePalindromes: 'off' },
};

/**
 * The config for a spec's `Cat21Service`, which runs on the spec's mainnet
 * test wallet: Cat21Service refuses a content-scan network other than its own.
 * It reads UTXOs and fees and broadcasts; it scans nothing.
 */
export const FUNDING_TEST_SERVICE_CONFIG: Cat21SdkConfig = { ...FUNDING_TEST_CONFIG, contentScan: { network: Network.Mainnet } };

export interface FundingFetch {
  /** Set what electrs lists at `address`. */
  setUtxos(address: string, utxos: TxnOutput[]): void;
  /**
   * Set what ord and cat21-ord answer for `outpoint` (`txid:vout`). A cat
   * fixture's `catInscription` (`catOutputFixture`) is also served at
   * cat21-ord's `/inscription/<id>`, where the scan reads the cat's number.
   */
  setOutput(outpoint: string, fixture: OutputFixture & { catInscription?: { id: string } }): void;
  /**
   * Set what cat21-ord answers for `GET /inscription/<id>`, overriding what
   * `setOutput` registered: a body (200) or `'not-found'` (404, the scanner then
   * shows the cat without a number).
   */
  setInscription(id: string, answer: unknown): void;
  /**
   * Set what electrs answers for the outspend of `outpoint` (`txid:vout`),
   * one of the SDK's captured `OUTSPEND_ANSWERS`; it wins over a coin's route
   * table. Every other output is unspent.
   */
  setOutspend(outpoint: string, answer: Record<string, unknown> | 'not-found'): void;
  /**
   * Answer each URL of `table` with its body, ahead of every other answer
   * here: the SDK's `routesForCoinAnswers` table for a whole coin (both
   * `/output`s and every `/inscription` the coin read makes).
   */
  setRoutes(table: Record<string, unknown>): void;
  /**
   * Serve a whole coin's answers (`coinAnswers`): both `/output`s and every
   * `/inscription` the SDK's coin read makes, under this fake's base URLs.
   */
  setCoinAnswers(answers: CapturedCoinAnswers): void;
  /** Every URL fetched, in order. */
  readonly calls: string[];
  /** URLs nothing here answers. */
  readonly unexpected: string[];
  /** Raw tx hex of every `POST <mempool>/api/tx`, in order. */
  readonly broadcasts: string[];
  /**
   * Answer every later `POST <mempool>/api/tx` with `body` and HTTP `status`,
   * by default 400, as electrs passes on a node's reject reason; a 5xx says
   * nothing about whether the node took it (the tx is still recorded in
   * `broadcasts`).
   */
  refuseBroadcast(body: string, status?: number): void;
  /** Answer every later `POST <mempool>/api/tx` with the txid again. */
  acceptBroadcasts(): void;
  /**
   * From now on ord and cat21-ord take every request and never answer: it ends
   * only when the caller aborts it, with the caller's reason, as a browser's
   * `fetch` does.
   */
  silenceOrds(): void;
  /** From now on every request whose URL starts with `prefix` fails as in a browser that gets no connection (`TypeError: Failed to fetch`), until the returned function is called. */
  breakOff(prefix: string): () => void;
  restore(): void;
}

/** The parts of a fetch `Response` that the SDK's `fetchJson` reads. */
function reply(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  } as unknown as Response;
}

/** Whether `text` is a mainnet address; Esplora refuses anything else with 400. */
function isAddress(text: string): boolean {
  try {
    btc.Address().decode(text);
    return true;
  } catch {
    return false;
  }
}

export function installFundingFetch(config: Cat21SdkConfig = FUNDING_TEST_CONFIG): FundingFetch {
  const utxos = new Map<string, TxnOutput[]>();
  const outputs = new Map<string, OutputFixture>();
  const inscriptions = new Map<string, unknown>();
  const routes = new Map<string, unknown>();
  const outspends = new Map<string, Record<string, unknown> | 'not-found'>();
  const calls: string[] = [];
  const unexpected: string[] = [];
  const broadcasts: string[] = [];
  let refusal: { status: number; body: string } | null = null;
  let areOrdsSilent = false;
  const broken = new Set<string>();

  /** Whether a spec set up a coin of this transaction. rbitcoin, the production Esplora, answers the outspend of any other one with 404. */
  const knowsTx = (txid: string): boolean =>
    [...utxos.values()].some((list) => list.some((u) => u.txid === txid))
    || [...outputs.keys(), ...outspends.keys(), ...routes.keys()].some((key) => key.includes(txid));

  function answer(url: string): unknown {
    // An explicit setInscription answer wins over a coin's route table, so a
    // spec can make one cat number lookup fail on an otherwise built coin.
    const catKey = url.startsWith(`${config.cat21OrdApiUrl}/inscription/`) ? url.slice(`${config.cat21OrdApiUrl}/inscription/`.length) : null;
    if (catKey !== null && inscriptions.has(catKey)) return inscriptions.get(catKey);
    const outspend = url.startsWith(`${config.mempoolApiUrl}/api/tx/`) ? url.match(/\/api\/tx\/([0-9a-f]{64})\/outspend\/(\d+)$/) : null;
    if (outspend) return outspends.get(`${outspend[1]}:${outspend[2]}`) ?? (knowsTx(outspend[1]) ? OUTSPEND_ANSWERS.unspent : 'not-found');
    if (routes.has(url)) return routes.get(url);
    if (url === `${config.mempoolApiUrl}/api/v1/fees/precise`) {
      return preciseFeesFixture();
    }
    const utxoMatch = url.match(/\/api\/address\/([^/]+)\/utxo$/);
    if (utxoMatch && url.startsWith(config.mempoolApiUrl)) {
      return utxos.get(utxoMatch[1]) ?? (isAddress(utxoMatch[1]) ? [] : 'invalid-address');
    }
    const ordPrefix = `${config.ordApiUrl}/output/`;
    if (url.startsWith(ordPrefix)) {
      return outputs.get(url.slice(ordPrefix.length))?.ord;
    }
    const inscriptionPrefix = `${config.cat21OrdApiUrl}/inscription/`;
    if (url.startsWith(inscriptionPrefix)) {
      return inscriptions.get(url.slice(inscriptionPrefix.length));
    }
    const cat21OrdPrefix = `${config.cat21OrdApiUrl}/output/`;
    if (url.startsWith(cat21OrdPrefix)) {
      return outputs.get(url.slice(cat21OrdPrefix.length))?.cat21Ord;
    }
    return undefined;
  }

  const g = globalThis as { fetch?: typeof fetch };
  const original = g.fetch;
  g.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    calls.push(url);
    if (init?.method === 'POST' && url === `${config.mempoolApiUrl}/api/tx`) {
      const txHex = String(init.body);
      broadcasts.push(txHex);
      if (refusal !== null) return reply(refusal.status, refusal.body);
      return reply(200, btc.Transaction.fromRaw(hex.decode(txHex), { allowUnknownOutputs: true }).id);
    }
    if (areOrdsSilent && (url.startsWith(config.ordApiUrl) || url.startsWith(config.cat21OrdApiUrl))) {
      return new Promise((_, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) reject(signal.reason);
        signal?.addEventListener('abort', () => reject(signal.reason));
      });
    }
    if ([...broken].some((prefix) => url.startsWith(prefix))) throw new TypeError('Failed to fetch');
    const body = answer(url);
    if (body === 'not-found') {
      return reply(404, `not found: ${url}`);
    }
    if (body === 'invalid-address') {
      return reply(400, 'Invalid Bitcoin address');
    }
    if (body === undefined) {
      unexpected.push(url);
      return reply(404, `not faked: ${url}`);
    }
    return reply(200, body);
  }) as typeof fetch;

  return {
    setUtxos: (address, list) => utxos.set(address, list),
    setOutput: (outpoint, fixture) => {
      outputs.set(outpoint, fixture);
      if (fixture.catInscription) inscriptions.set(fixture.catInscription.id, fixture.catInscription);
    },
    setInscription: (id, answer) => inscriptions.set(id, answer),
    setOutspend: (outpoint, answer) => outspends.set(outpoint, answer),
    setRoutes: (table) => {
      for (const [url, body] of Object.entries(table)) routes.set(url, body);
    },
    setCoinAnswers: (answers) => {
      for (const [url, body] of Object.entries(routesForCoinAnswers(answers, { ...config, esploraApiUrl: `${config.mempoolApiUrl}/api` }))) routes.set(url, body);
    },
    calls,
    unexpected,
    broadcasts,
    refuseBroadcast: (body, status = 400) => {
      refusal = { status, body };
    },
    acceptBroadcasts: () => {
      refusal = null;
    },
    silenceOrds: () => {
      areOrdsSilent = true;
    },
    breakOff: (prefix) => {
      broken.add(prefix);
      return () => broken.delete(prefix);
    },
    restore: () => {
      g.fetch = original;
    },
  };
}

/**
 * The answers stock ord and cat21-ord give for one funding coin of a spec
 * (`fundingCoin`), built by the SDK from captured answers
 * (`builtCoinAnswers`): the coin's own outpoint and value, its inscriptions
 * and cats each with an `/inscription` answer that places it on this coin.
 * Every asset sits at `offset`, by default the first sat after the new cat's
 * output (`CAT21_POSTAGE_SATS`): the first sat of the change output, so on a
 * mint with change it returns home and the notice names it. A spec about
 * where the new cat lands passes `offset: 0`; one about an asset that goes to
 * the miner passes the coin's last sat (`value - 1`), which the fee takes.
 * `firstSat` sets the coin's first sat (default the SDK's common
 * `BUILT_COIN_FIRST_SAT`); a block's first sat (regtest block 9: 45 000 000 000)
 * makes the landing sat an uncommon one. The one module that imports the
 * SDK's test fixtures for whole coins.
 */
export function coinAnswers(
  coin: Pick<TxnOutput, 'txid' | 'vout' | 'value'>,
  assets: { inscriptions?: readonly string[]; cats?: ReadonlyArray<{ catId: CatId; number: number }>; offset?: number; firstSat?: number } = {},
): CapturedCoinAnswers {
  const offset = assets.offset ?? CAT21_POSTAGE_SATS;
  return builtCoinAnswers({
    outpoint: `${coin.txid}:${coin.vout}`,
    value: coin.value,
    inscriptions: (assets.inscriptions ?? []).map((id) => ({ id, offset })),
    cats: (assets.cats ?? []).map((c) => ({ key: cat21OrdKeyOfCat(c.catId), number: c.number, offset })),
    ...(assets.firstSat === undefined ? {} : { firstSat: assets.firstSat }),
  });
}

/** The same answers with `amount` of UNCOMMON•GOODS in ord's `/output`, in the shape ord gives a rune balance. */
export function withGoods(answers: CapturedCoinAnswers, amount: number): CapturedCoinAnswers {
  return { ...answers, ord: { ...answers.ord, runes: { 'UNCOMMON•GOODS': { amount, divisibility: 0, symbol: '⧉' } } } };
}

/** Each read of a cat's coin, by the URL prefix it goes to: one at a time gives no answer in the specs about a coin read in part. */
export const readsOfCatCoin = (coin: { txid: string; vout: number }, catId: CatId) => ({
  ord: `${FUNDING_TEST_CONFIG.ordApiUrl}/output/${coin.txid}:${coin.vout}`,
  'cat21-ord': `${FUNDING_TEST_CONFIG.cat21OrdApiUrl}/output/${coin.txid}:${coin.vout}`,
  "the cat's own record": `${FUNDING_TEST_CONFIG.cat21OrdApiUrl}/inscription/${cat21OrdKeyOfCat(catId)}`,
  'the Esplora server': `${FUNDING_TEST_CONFIG.mempoolApiUrl}/api/tx/${coin.txid}/outspend/${coin.vout}`,
});
export type ReadOfCatCoin = keyof ReturnType<typeof readsOfCatCoin>;
