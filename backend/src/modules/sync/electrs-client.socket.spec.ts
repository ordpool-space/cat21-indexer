/**
 * @test-kind unit
 * Real:   ElectrsClientService over ELECTRS_SOCKET_PATH (node:http on a Unix socket), parseTxIo
 * Faked:  the Esplora server: a node:http server on a temp Unix socket that replays rbitcoin's own
 *         answers, captured from the production socket (test/fixtures/rbitcoin-esplora, README there)
 * Proves: the socket transport reaches rbitcoin's routes at the root, and each rbitcoin answer is read
 *         as the client's callers need it: an unknown txid's 404 on /outspend is a phantom ('spent'),
 *         an out-of-range vout is no error on /outspend but 'not-found' for getPrevout, a mempool spend
 *         is 'spent', a confirmed status without block_time is 'unknown', and the tip height is read from
 *         plain text.
 */
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ElectrsClientService } from './electrs-client.service';

const FIXTURES = join(__dirname, '../../../test/fixtures/rbitcoin-esplora');
const MINT_68 = '0000473ab92938e77126c968807e81e393b094de7cdb04035f24fafc932f183c';
const COIN = '484b0fee5a450f29e0fb2f38115624a0952b6341a4498bd02718ec17dfd1e2a2';
const UNKNOWN = 'f'.repeat(64);
const MEMPOOL = '6b339967c1253b2f73bed58e9b202358706448fa6c4ce0694b14855ada176c00';

interface Capture { status: number; contentType: string; body: string }

/** path -> the captured answer, read from each file's request line, status line and body. */
function loadCaptures(): Map<string, Capture> {
  const byPath = new Map<string, Capture>();
  for (const file of readdirSync(FIXTURES).filter((f) => f.endsWith('.txt'))) {
    const raw = readFileSync(join(FIXTURES, file), 'utf8');
    const [meta, ...rest] = raw.split('\n');
    const path = meta.slice(meta.indexOf('GET ') + 4).trim();
    const text = rest.join('\n');
    const split = text.search(/\r?\n\r?\n/);
    const head = text.slice(0, split).split(/\r?\n/);
    const body = text.slice(split).replace(/^\r?\n\r?\n/, '');
    const status = Number(head[0].split(' ')[1]);
    const contentType = head.find((h) => /^content-type:/i.test(h))?.split(':')[1].trim() ?? 'text/plain';
    byPath.set(path, { status, contentType, body });
  }
  return byPath;
}

describe('ElectrsClientService over the rbitcoin Esplora socket (captured answers)', () => {
  const socketPath = join(tmpdir(), `esplora-${process.pid}-${Date.now()}.sock`);
  const captures = loadCaptures();
  const served: string[] = [];
  let server: Server;
  let client: ElectrsClientService;
  let override: Map<string, Capture>;

  beforeAll(async () => {
    server = createServer((req, res) => {
      served.push(req.url ?? '');
      const answer = override.get(req.url ?? '') ?? captures.get(req.url ?? '');
      if (!answer) {
        res.writeHead(500).end(`no capture for ${req.url}`);
        return;
      }
      res.writeHead(answer.status, { 'content-type': answer.contentType }).end(answer.body);
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    client = new ElectrsClientService({
      // The env of a socket-only deployment: ELECTRS_API_URL is not set, so
      // getOrThrow would fail the boot if the client still asked for it.
      getOrThrow: (key: string) => { throw new Error(`${key} is not set`); },
      get: (key: string) => (key === 'ELECTRS_SOCKET_PATH' ? socketPath : undefined),
    } as never);
  });

  beforeEach(() => {
    override = new Map();
    served.length = 0;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(socketPath, { force: true });
  });

  it('reads a mint tx over the socket: vout[0] of cat #68 is 2312 sats, confirmed', async () => {
    const io = await client.getTxIo(MINT_68);
    expect(served).toEqual([`/tx/${MINT_68}`]);
    expect(io).toMatchObject({ txid: MINT_68, confirmation: { blockHeight: 837970, blockTime: 1712407039 } });
    expect(typeof io === 'object' && io.vout[0].value).toBe(2312);
  });

  it('an unspent output is unspent (outspend false, the tx exists)', async () => {
    await expect(client.getOutpointStatus(COIN, 0)).resolves.toBe('unspent');
    expect(served).toEqual([`/tx/${COIN}/outspend/0`, `/tx/${COIN}`]);
  });

  it('a spent output is spent, and getSpendingTx names the spending tx', async () => {
    await expect(client.getOutpointStatus(COIN, 1)).resolves.toBe('spent');
    await expect(client.getSpendingTx(COIN, 1)).resolves.toEqual({
      spent: true,
      txid: '2b2a24a9cd1892c9a0ae3dbfa8b01017c3ff6a9cb9083e34ff7061777d8658a7',
    });
  });

  it("an unknown txid's 404 on /outspend is a phantom: spent for the bid check, unknown for the archive", async () => {
    await expect(client.getOutpointStatus(UNKNOWN, 0)).resolves.toBe('spent');
    await expect(client.getSpendingTx(UNKNOWN, 0)).resolves.toBe('unknown');
    await expect(client.getTxIo(UNKNOWN)).resolves.toBe('not-found');
  });

  it('an out-of-range vout of a known tx is no error on /outspend, and getPrevout refuses it', async () => {
    // rbitcoin answers 200 {"spent":false}, so the outspend check alone reads
    // it as unspent; a bid never stores such an input because the POST-time
    // prevout read (getPrevout) answers not-found and the bid is rejected.
    await expect(client.getOutpointStatus(COIN, 99)).resolves.toBe('unspent');
    await expect(client.getPrevout(COIN, 99)).resolves.toBe('not-found');
  });

  it('a mempool tx is unconfirmed, and an output it spends in the mempool is spent', async () => {
    const io = await client.getTxIo(MEMPOOL);
    expect(typeof io === 'object' && io.confirmation).toBeNull();
    await expect(client.getOutpointStatus(MEMPOOL, 0)).resolves.toBe('spent');
    await expect(client.getSpendingTx(MEMPOOL, 0)).resolves.toEqual({
      spent: true,
      txid: 'f46e4c04ac5bae8de0118a814afb27e669eb40998003aa7d79f5a287d18d212b',
    });
  });

  it('reads the height of the best block, a plain number', async () => {
    await expect(client.getTipHeight()).resolves.toBe(981472);
    expect(served).toEqual(['/blocks/tip/height']);
  });

  it('a confirmed status without block_time (header not on the view yet) is unknown', async () => {
    // Derived from the captured cat #68 mint by dropping status.block_time,
    // the shape rbitcoin's confirmed_status_json_in builds when the block
    // header is not on the chain view yet (rbitcoin-esplora tx_json.rs).
    const mint = captures.get(`/tx/${MINT_68}`)!; // why: the capture is loaded from the fixture set the README lists
    const body = JSON.parse(mint.body) as { status: Record<string, unknown> };
    delete body.status.block_time;
    delete body.status.block_hash;
    override.set(`/tx/${MINT_68}`, { ...mint, body: JSON.stringify(body) });

    await expect(client.getTxIo(MINT_68)).resolves.toBe('unknown');
  });
});
