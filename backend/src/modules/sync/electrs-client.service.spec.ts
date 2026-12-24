/**
 * @test-kind unit
 * Real:   ElectrsClientService
 * Faked:  globalThis.fetch -> jest.fn() answering esplora /tx/:txid/outspend/:vout bodies (shape written in the spec)
 *         and captured /tx + /outspend answers (test/fixtures/esplora, our electrs 2026-11-28)
 *         ConfigService -> hand-written
 * Proves: outpoint status maps electrs' outspend answer to unspent / spent / unknown, reports a phantom outpoint, and turns a 404 or a failure into unknown;
 *         getSpendingTx names the spending tx, getTxIo reduces a real /tx body to the fields settlement matching reads
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ConfigService } from '@nestjs/config';

import { ElectrsClientService } from './electrs-client.service';

/**
 * These specs pin the client's contract with electrs.
 *
 * `getOutpointStatus` returns a tri-state — callers distinguish
 * 'spent' (destructive → archive / reject), 'unspent' (all good), and
 * 'unknown' (fail-safe, don't mutate).
 *
 * Phantom detection: an outpoint whose txid electrs never saw is
 * unspendable and collapses into `'spent'`. Our electrs answers
 * `{ spent: false }` (NOT a 404) on `/outspend` for an unknown txid
 * (verified against live electrs), so a `{ spent: false }` result is
 * confirmed against a `/tx` existence probe: `/tx` 404 → 'spent'
 * (phantom), `/tx` 200 → 'unspent' (real UTXO), `/tx` 5xx → 'unknown'
 * (fail-safe). A `/outspend` 404 still collapses straight to 'spent'
 * for electrs builds that signal a phantom that way. This is the fix
 * for the 2026-07-25 phantom-input finding, corrected to the real
 * `{ spent: false }` behavior the backend regtest lane surfaced.
 *
 * `isOutpointSpent` is a thin boolean wrapper (`status === 'spent'`)
 * kept for backward compat; new callers use the tri-state directly.
 */
describe('ElectrsClientService', () => {

  const TXID = 'ab49227cce490e2137872f7d08924187ee4f4bc7e8b3bda7ac63d7bba1d897df';
  const BASE_URL = 'https://api.example.test/api';

  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function makeClient(): ElectrsClientService {
    // No ELECTRS_SOCKET_PATH: the client uses HTTP (fetch), which this spec fakes.
    const cfg = { getOrThrow: jest.fn().mockReturnValue(BASE_URL), get: jest.fn().mockReturnValue(undefined) } as unknown as ConfigService;
    return new ElectrsClientService(cfg);
  }

  // electrs `/tx/{txid}/outspend/{vout}` returns `{ spent: boolean }` on an
  // unspent output (`{ spent: true, txid, vin, status: {...} }` on a spent one),
  // and `getOutpointStatus` reads ONLY the top-level boolean `spent`. So the
  // `{ spent: … }` bodies these tests feed are electrs's REAL wire contract
  // (verified against a live electrs /outspend response), not a shape invented
  // to match the code. The real-infra backstop is `getCatsAtOutput`'s sibling
  // pattern; here the boundary contract is a single boolean, captured above.
  function stubFetch(status: number, body: unknown, opts: { throw?: Error; badJson?: boolean } = {}) {
    globalThis.fetch = jest.fn().mockImplementation((url: string) => {
      if (opts.throw) return Promise.reject(opts.throw);
      const response = {
        status,
        ok: status >= 200 && status < 300,
        json: () => opts.badJson ? Promise.reject(new SyntaxError('bad json')) : Promise.resolve(body),
      };
      return Promise.resolve(response);
    }) as never;
  }

  // URL-aware stub for the two-call phantom path: the `/outspend` call and
  // the `/tx/{txid}` existence probe get distinct responses. The existence
  // probe URL ends in `/tx/{txid}`; `/outspend` ends in `/outspend/{vout}`.
  function stubFetchRoutes(routes: {
    outspend: { status: number; body?: unknown };
    tx: { status: number };
  }) {
    globalThis.fetch = jest.fn().mockImplementation((url: string) => {
      const isExistenceProbe = /\/tx\/[0-9a-f]+$/i.test(url);
      const r = isExistenceProbe ? routes.tx : routes.outspend;
      return Promise.resolve({
        status: r.status,
        ok: r.status >= 200 && r.status < 300,
        json: () => Promise.resolve((r as { body?: unknown }).body ?? null),
      });
    }) as never;
  }

  it('returns `spent` when electrs responds {spent: true}', async () => {
    stubFetch(200, { spent: true });
    const client = makeClient();
    expect(await client.getOutpointStatus(TXID, 0)).toBe('spent');
    expect(await client.isOutpointSpent(TXID, 0)).toBe(true);
  });

  it('returns `unspent` when electrs responds {spent: false}', async () => {
    stubFetch(200, { spent: false });
    const client = makeClient();
    expect(await client.getOutpointStatus(TXID, 0)).toBe('unspent');
    expect(await client.isOutpointSpent(TXID, 0)).toBe(false);
  });

  it('reports a phantom outpoint `spent`: /outspend says {spent:false} but /tx 404s', async () => {
    // Real electrs answers {spent:false} for a txid it never saw; only the
    // /tx existence probe reveals the phantom. Pins the real bug the backend
    // regtest lane caught: the pre-fix code returned 'unspent' here, so an
    // attacker's fabricated funding input slipped past phantom-input checks.
    stubFetchRoutes({ outspend: { status: 200, body: { spent: false } }, tx: { status: 404 } });
    const client = makeClient();
    expect(await client.getOutpointStatus(TXID, 0)).toBe('spent');
    expect(await client.isOutpointSpent(TXID, 0)).toBe(true);
  });

  it('reports a real unspent UTXO `unspent`: /outspend {spent:false} + /tx 200', async () => {
    stubFetchRoutes({ outspend: { status: 200, body: { spent: false } }, tx: { status: 200 } });
    const client = makeClient();
    expect(await client.getOutpointStatus(TXID, 0)).toBe('unspent');
  });

  it('returns `unknown` when /outspend {spent:false} but the /tx probe 5xxs (fail-safe)', async () => {
    stubFetchRoutes({ outspend: { status: 200, body: { spent: false } }, tx: { status: 503 } });
    const client = makeClient();
    expect(await client.getOutpointStatus(TXID, 0)).toBe('unknown');
  });

  it('collapses a 404 into `spent` (phantom txid → unbroadcastable → archive)', async () => {
    stubFetch(404, null);
    const client = makeClient();
    expect(await client.getOutpointStatus(TXID, 0)).toBe('spent');
    expect(await client.isOutpointSpent(TXID, 0)).toBe(true);
  });

  it('returns `unknown` on a 500 (fail-safe: transient error must not cascade)', async () => {
    stubFetch(500, null);
    const client = makeClient();
    expect(await client.getOutpointStatus(TXID, 0)).toBe('unknown');
    expect(await client.isOutpointSpent(TXID, 0)).toBe(false);
  });

  it('returns `unknown` on a network error (fetch rejects)', async () => {
    stubFetch(0, null, { throw: new Error('ENOTFOUND') });
    const client = makeClient();
    expect(await client.getOutpointStatus(TXID, 0)).toBe('unknown');
    expect(await client.isOutpointSpent(TXID, 0)).toBe(false);
  });

  it('returns `unknown` on malformed JSON', async () => {
    stubFetch(200, null, { badJson: true });
    const client = makeClient();
    expect(await client.getOutpointStatus(TXID, 0)).toBe('unknown');
    expect(await client.isOutpointSpent(TXID, 0)).toBe(false);
  });

  it('returns `unknown` when the response body is missing the `spent` field', async () => {
    stubFetch(200, { status: 'confirmed' });
    const client = makeClient();
    expect(await client.getOutpointStatus(TXID, 0)).toBe('unknown');
    expect(await client.isOutpointSpent(TXID, 0)).toBe(false);
  });

  it('returns `unknown` when the response body\'s `spent` is not a boolean', async () => {
    stubFetch(200, { spent: 'yes' });
    const client = makeClient();
    expect(await client.getOutpointStatus(TXID, 0)).toBe('unknown');
    expect(await client.isOutpointSpent(TXID, 0)).toBe(false);
  });

  it('builds the correct URL (/tx/{txid}/outspend/{vout})', async () => {
    const fetchSpy = jest.fn().mockResolvedValue({
      status: 200,
      ok: true,
      json: () => Promise.resolve({ spent: false }),
    });
    globalThis.fetch = fetchSpy as never;
    const client = makeClient();
    await client.isOutpointSpent(TXID, 3);
    expect(fetchSpy).toHaveBeenCalledWith(
      `${BASE_URL}/tx/${TXID}/outspend/3`,
      expect.objectContaining({ headers: expect.objectContaining({ Accept: 'application/json' }) }),
    );
  });

  // getPrevout feeds the bid crypto gate: it reads a prevout's
  // scriptPubKey + value from /tx so the sighash can be recomputed against the
  // chain, never the PSBT's own (attacker-controlled) witnessUtxo.
  describe('getPrevout', () => {
    // A real P2WPKH scriptPubKey: OP_0 PUSH20 <20 bytes>.
    const SCRIPT_HEX = '0014751e76e8199196d454941c45d1b3a323f1433bd6';

    it('returns the vout script + value from /tx', async () => {
      stubFetch(200, {
        vout: [
          { scriptpubkey: 'ffff', value: 111 },
          { scriptpubkey: SCRIPT_HEX, value: 60_000 },
        ],
      });
      const prevout = await makeClient().getPrevout(TXID, 1);
      expect(prevout).toEqual({
        script: Uint8Array.from([
          0x00, 0x14, 0x75, 0x1e, 0x76, 0xe8, 0x19, 0x91, 0x96, 0xd4, 0x54, 0x94,
          0x1c, 0x45, 0xd1, 0xb3, 0xa3, 0x23, 0xf1, 0x43, 0x3b, 0xd6,
        ]),
        amountSats: 60_000,
      });
    });

    it('returns `not-found` on a 404 (phantom txid)', async () => {
      stubFetch(404, null);
      expect(await makeClient().getPrevout(TXID, 0)).toBe('not-found');
    });

    it('returns `not-found` when the vout index is out of range', async () => {
      stubFetch(200, { vout: [{ scriptpubkey: SCRIPT_HEX, value: 60_000 }] });
      expect(await makeClient().getPrevout(TXID, 5)).toBe('not-found');
    });

    it('returns `unknown` on a 5xx (fail-safe: the crypto gate then fails closed)', async () => {
      stubFetch(503, null);
      expect(await makeClient().getPrevout(TXID, 0)).toBe('unknown');
    });

    it('returns `unknown` when a vout lacks a numeric value', async () => {
      stubFetch(200, { vout: [{ scriptpubkey: SCRIPT_HEX }] });
      expect(await makeClient().getPrevout(TXID, 0)).toBe('unknown');
    });
  });

  // Real captures from our electrs, see test/fixtures/esplora/README.md.
  const CAPTURED_TXID = '484b0fee5a450f29e0fb2f38115624a0952b6341a4498bd02718ec17dfd1e2a2';
  const captured = (name: string): unknown =>
    JSON.parse(readFileSync(join(__dirname, '../../../test/fixtures/esplora', name), 'utf8'));

  describe('readingEachTxOnce', () => {
    const TX = { txid: TXID, vin: [], vout: [{ scriptpubkey: '0014', value: 1 }, { scriptpubkey: '0014', value: 2 }], status: { confirmed: false } };
    const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

    it('answers amounts, existence and inputs of one tx from one request, and asks every outspend', async () => {
      const fetchMock = jest.fn((url: string) => Promise.resolve(answer(url.includes('/outspend/') ? { spent: false } : TX)));
      globalThis.fetch = fetchMock as never;
      const view = makeClient().readingEachTxOnce();
      expect(await view.getPrevout(TXID, 0)).toMatchObject({ amountSats: 1 });
      expect(await view.getPrevout(TXID, 1)).toMatchObject({ amountSats: 2 });
      expect([await view.getOutpointStatus(TXID, 0), await view.getOutpointStatus(TXID, 1)]).toEqual(['unspent', 'unspent']);
      expect(await view.getTxIo(TXID)).toMatchObject({ txid: TXID, confirmation: null });
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        `${BASE_URL}/tx/${TXID}`, `${BASE_URL}/tx/${TXID}/outspend/0`, `${BASE_URL}/tx/${TXID}/outspend/1`,
      ]);
    });

    it('asks again after a failed read, and a second view starts empty', async () => {
      const fetchMock = jest.fn().mockResolvedValueOnce(answer({}, 500)).mockImplementation(() => Promise.resolve(answer(TX)));
      globalThis.fetch = fetchMock as never;
      const client = makeClient();
      const view = client.readingEachTxOnce();
      expect([await view.getPrevout(TXID, 0), await view.getPrevout(TXID, 5)]).toEqual(['unknown', 'not-found']);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await client.readingEachTxOnce().getPrevout(TXID, 0);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });
  });

  describe('getSpendingTx', () => {
    it('names the spending tx from a captured spent answer', async () => {
      stubFetch(200, captured(`outspend-${CAPTURED_TXID}-1.json`));
      expect(await makeClient().getSpendingTx(CAPTURED_TXID, 1)).toEqual({
        spent: true,
        txid: '2b2a24a9cd1892c9a0ae3dbfa8b01017c3ff6a9cb9083e34ff7061777d8658a7',
      });
    });

    it('reads a captured unspent answer as unspent', async () => {
      stubFetch(200, captured(`outspend-${CAPTURED_TXID}-0.json`));
      expect(await makeClient().getSpendingTx(CAPTURED_TXID, 0)).toEqual({ spent: false });
    });

    it('returns `unknown` on a 5xx, a network error and a spent answer without a txid', async () => {
      stubFetch(503, null);
      expect(await makeClient().getSpendingTx(TXID, 0)).toBe('unknown');
      stubFetch(200, null, { throw: new Error('ECONNRESET') });
      expect(await makeClient().getSpendingTx(TXID, 0)).toBe('unknown');
      stubFetch(200, { spent: true });
      expect(await makeClient().getSpendingTx(TXID, 0)).toBe('unknown');
    });
  });

  describe('getTxIo', () => {
    it('reduces a captured /tx answer to inputs with prevout value and outputs with address', async () => {
      stubFetch(200, captured(`tx-${CAPTURED_TXID}.json`));
      expect(await makeClient().getTxIo(CAPTURED_TXID)).toEqual({
        txid: CAPTURED_TXID,
        vin: [{ txid: '8d1b996a2cd77bf105a7ed970d186514fa448e7f761386a0dfe83531b5b76079', vout: 1, prevoutValue: 57_522 }],
        vout: [
          {
            scriptpubkey: '5120e98eb40e0da410a1b74f5b2626208b2fa0a59b9b723edfb4afffe368a3191723',
            address: 'bc1pax8tgrsd5sg2rd60tvnzvgyt97s2txumwgldld90ll3k3gcezu3ss6wd4x',
            value: 546,
          },
          {
            scriptpubkey: 'a9140bb02c6c1c044b49c48bcfce489529871b2970c587',
            address: '32kpQQSats8JNBtD931rZYmQKE3NiDCsdb',
            value: 44_940,
          },
        ],
        confirmation: { blockHeight: 838_625, blockTime: 1_712_765_327 },
      });
    });

    it('reports no confirmation for a captured unconfirmed tx', async () => {
      const unconfirmed = '3f1cbd16654507570519b395abc6e9b43100dd13d8f90c1a69a6bbf0d02c1721';
      stubFetch(200, captured(`tx-${unconfirmed}-unconfirmed.json`));
      const io = await makeClient().getTxIo(unconfirmed);
      expect(io).toMatchObject({ txid: unconfirmed, confirmation: null });
    });

    it('returns `unknown` for a confirmed status without a block time', async () => {
      const body = captured(`tx-${CAPTURED_TXID}.json`) as { status: Record<string, unknown> };
      delete body.status.block_time;
      stubFetch(200, body);
      expect(await makeClient().getTxIo(CAPTURED_TXID)).toBe('unknown');
    });

    it('returns `not-found` on a 404 and `unknown` on a body missing a prevout value', async () => {
      stubFetch(404, null);
      expect(await makeClient().getTxIo(TXID)).toBe('not-found');
      const body = captured(`tx-${CAPTURED_TXID}.json`) as { vin: { prevout: unknown }[] };
      body.vin[0].prevout = null;
      stubFetch(200, body);
      expect(await makeClient().getTxIo(TXID)).toBe('unknown');
    });
  });
});
