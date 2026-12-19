/**
 * @test-kind unit
 * Real:   the app's source under src/ (specs and the generated client excluded)
 * Proves: the addresses the SDK counts as the wallet's own come only from the wallet connection. The SDK's
 *         `ownAddresses` turns a confirmation into information (an asset that goes there is not lost), so an
 *         address from a form, a link or an ask would let a page skip a checkbox. The orchestrators set it
 *         themselves from `setWallet` (`ownAddresses: [wallet.ordinalsAddress]`); this page code never names
 *         it, and every `setWallet` call hands over the ordinals address of `connectedWallet()`, nothing else.
 *
 * Ref: ordpool-sdk 9feb5ec consumer note, point 1 ("ownAddresses only ever from the wallet connection").
 */
import { describe, it, expect } from '@jest/globals';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC_DIR = join(process.cwd(), 'src');
const GENERATED_CLIENT = join(SRC_DIR, 'app', 'shared', 'cat21-api');

function codeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (path === GENERATED_CLIENT) return [];
    if (statSync(path).isDirectory()) return codeFiles(path);
    return name.endsWith('.ts') && !name.endsWith('.spec.ts') ? [path] : [];
  });
}

/** Each `setWallet(` call with the 600 characters before it (the effect that reads the wallet). */
function setWalletCalls(): Array<{ file: string; before: string; call: string }> {
  return codeFiles(SRC_DIR).flatMap((file) => {
    const text = readFileSync(file, 'utf8');
    const calls: Array<{ file: string; before: string; call: string }> = [];
    for (const m of text.matchAll(/\.setWallet\(/g)) {
      const at = m.index ?? 0;
      const end = text.indexOf(');', at);
      calls.push({ file: relative(SRC_DIR, file), before: text.slice(Math.max(0, at - 600), at), call: text.slice(at, end) });
    }
    return calls;
  });
}

describe('the own addresses come only from the wallet connection (SDK 9feb5ec, point 1)', () => {
  it('no page code names ownAddresses: the orchestrators set it from setWallet', () => {
    const files = codeFiles(SRC_DIR);
    expect(files.some((f) => f.endsWith('mint.ts'))).toBe(true);
    const naming = files.filter((f) => readFileSync(f, 'utf8').includes('ownAddresses')).map((f) => relative(SRC_DIR, f));
    expect(naming).toEqual([]);
  });

  it('every setWallet call hands over the ordinals address of connectedWallet()', () => {
    const calls = setWalletCalls();
    // mint, transfer, place-bid and accept-bid each push the wallet.
    expect(calls.map((c) => c.file).sort()).toEqual([
      'app/dashboard/mint/mint.ts',
      'app/dashboard/trade/accept-bid/accept-bid.ts',
      'app/dashboard/trade/place-bid/place-bid.ts',
      'app/dashboard/transfer/transfer.ts',
    ]);
    for (const c of calls) {
      expect({ file: c.file, wallet: /const w = this\.connectedWallet\(\);\s*$/.test(c.before.replace(/\s*(void\s+)?this\.orch$/, '')) }).toEqual({ file: c.file, wallet: true });
      const ordinals = [...c.call.matchAll(/ordinalsAddress:\s*([^,\n}]+)/g)].map((m) => m[1].trim());
      expect({ file: c.file, ordinals }).toEqual({ file: c.file, ordinals: ['w.ordinalsAddress'] });
    }
  });
});
