import { stackUrl } from 'ordpool-sdk/e2e/stack';

import { OrdClientService } from './ord-client.service';

/**
 * REAL integration test — NO MOCK. Runs the ord client against a live regtest
 * cat21-ord (the SDK's consumer-environment stack, on the stack slot's
 * `E2E_ORD_HOST_PORT`). Runs only in the regtest lane
 * (`npm run test:regtest`), never the pure-unit `npm test`.
 *
 * Why this exists: `getCatsAtOutput` shipped broken and green because its only
 * coverage mocked cat21-ord returning cat NUMBERS (`[42]`), while real
 * cat21-ord returns inscription-id STRINGS (`<txid>i<n>`). The mock encoded the
 * same wrong assumption as the code, so every unit test agreed with the bug.
 * A mock can never catch a wrong-contract bug; only a call to the real
 * dependency can. This is that call.
 */
const ORD_API_URL = process.env.ORD_API_URL ?? stackUrl('ord');

function realService(): OrdClientService {
  // Minimal ConfigService stub: the ONLY thing mocked is config lookup; the
  // ord HTTP calls are 100% real against the live regtest index.
  return new OrdClientService({ getOrThrow: () => ORD_API_URL } as never);
}

describe('OrdClientService against a REAL regtest cat21-ord (no mock)', () => {
  it('getCatsAtOutput maps a real cat UTXO to its real cat number', async () => {
    const svc = realService();

    // Discover a real cat straight from the live index — no fixture, no mock.
    const latest = await svc.getLatestCatNumber();
    expect(latest).toBeGreaterThanOrEqual(0);

    const cat = await svc.getCat(latest);
    if (!cat) throw new Error(`cat21-ord has no cat #${latest}`);

    // Its live on-chain location gives the exact outpoint the cat rides.
    const loc = await svc.getCatCurrentLocation(latest);
    if (!loc) throw new Error(`cat #${latest} has no current location on cat21-ord`);

    // The regression: this returned [] against real ord because /output `cats`
    // are inscription-id strings, not numbers. Proven now against real ord.
    const cats = await svc.getCatsAtOutput(loc.txid, loc.vout);
    expect(cats).toContain(latest);
  });

  const UNKNOWN_TXID = 'ff'.repeat(32);

  it.each([['a number nobody minted', 99_999_999], ['a number below zero', -1]])('getCat and the location: %s is null, not an error', async (_what, cat) => {
    const svc = realService();
    expect(await svc.getCat(cat)).toBeNull();
    expect(await svc.getCatCurrentLocation(cat)).toBeNull();
  });

  it('getCat and the location: no number fails the lookup, it is not told as a cat that does not exist', async () => {
    const svc = realService();
    await expect(svc.getCat(NaN)).rejects.toThrow('ord API error: 400');
    await expect(svc.getCatCurrentLocation(NaN)).rejects.toThrow('ord API error: 400');
  });

  it('getCatsAtOutput: an unknown output is null, a text that is no txid fails before cat21-ord is asked, neither is an empty list', async () => {
    const svc = realService();
    expect(await svc.getCatsAtOutput(UNKNOWN_TXID, 0)).toBeNull();
    await expect(svc.getCatsAtOutput('not-a-txid', 0)).rejects.toThrow('not-a-txid is not a txid');
  });

  it('getBlockHeight and getBlockHash: the indexed height, the hash of a cat\'s own block, and unknown above the tip', async () => {
    const svc = realService();
    const height = await svc.getBlockHeight();
    expect(height).toEqual(expect.any(Number));
    const cat = await svc.getCat(await svc.getLatestCatNumber());
    expect(await svc.getBlockHash(cat!.height)).toBe(cat!.block_hash);
    expect(await svc.getBlockHash((height as number) + 1_000)).toBe('unknown');
  });
});
