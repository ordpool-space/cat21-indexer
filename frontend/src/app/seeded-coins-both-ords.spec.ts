/**
 * A browser test seeds its coins through `e2e/regtest/lib/seed-coins.ts`,
 * which waits for both ords. Seeded with the SDK's helper alone, a coin may
 * not be in one index yet, and the page says "could not be checked".
 */
import { describe, it, expect } from '@jest/globals';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const E2E = join(process.cwd(), 'e2e');
const HELPER = join('regtest', 'lib', 'seed-coins.ts');
/** Its lane answers the scan with a stub, so the page never waits for an index; the SDK's helpers wait for both ords themselves. */
const WITH_STUBBED_SCAN = join('regtest', 'cat21wallet-mint-regtest.e2e.spec.ts');

describe('browser tests seed coins that both ords know', () => {
  const files = readdirSync(E2E, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'));
  const seedsFromSdk = (text: string): string[] =>
    [...text.matchAll(/import \{([^}]*)\} from 'ordpool-sdk\/e2e'/g)].flatMap((m) => m[1]!.match(/\bseed\w+/g) ?? []);

  it('no file imports a seeding helper straight from the SDK', () => {
    expect(files).toContain(HELPER);
    expect(files.filter((f) => f !== WITH_STUBBED_SCAN).flatMap((f) => seedsFromSdk(readFileSync(join(E2E, f), 'utf8')).map((s) => `${f}: ${s}`))).toEqual([]);
  });

  it('the one exception runs in a lane with a stubbed scan and both ords', () => {
    const lane = readFileSync(join(process.cwd(), '..', '.github', 'workflows', 'e2e-regtest-mint-cat21wallet.yml'), 'utf8');
    expect(lane).toMatch(/--scan stub -- \\\n\s+e2e\/regtest\/cat21wallet-mint-regtest\.e2e\.spec\.ts/);
    expect(lane).toContain('--with-cat21-ord --with-ord-stock --scan stub');
  });

  it('the helper waits for both ords', () => {
    const helper = readFileSync(join(E2E, HELPER), 'utf8');
    expect(helper).toContain('Promise.all([sdk.waitForOrdSync(tip), sdk.waitForOrdStockSync(tip)])');
    expect(helper).toContain("toEqual({ cat21Ord: 'indexed', stockOrd: 'indexed' })");
    const wrapped = helper.match(/^export const .*$/gm) ?? [];
    expect(wrapped.length).toBeGreaterThan(0);
    expect(wrapped.filter((l) => !/^export const (seed\w+) = thenBothOrds\(sdk\.\1\);$/.test(l))).toEqual([]);
  });
});
