/**
 * @test-kind unit
 * Real:   every template and code file under src/app
 * Proves: an amount a person reads shows its dollar value too (HQ
 *         FAMILY_UX.md "Money is ..."): sats alone are written only at the
 *         places listed here, each with its reason, and a field for sats has
 *         its dollar value under it
 */
import { describe, it, expect } from '@jest/globals';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const APP = join(process.cwd(), 'src', 'app');
const files = readdirSync(APP, { recursive: true, encoding: 'utf8' })
  .filter((f) => /\.(ts|html)$/.test(f) && !f.endsWith('.spec.ts') && !f.startsWith(join('shared', 'cat21-api')) && !f.startsWith('testing'));

const TRADE = join('dashboard', 'trade');
const ON_THE_BUTTON = 'on the button, directly under a line with the dollars';
/** File, the amount, and why its dollars are not beside it. */
const SATS_ALONE: [string, string, string][] = [
  [join(TRADE, 'accept-bid', 'accept-bid.html'), 'proceeds.totalSats', ON_THE_BUTTON],
  [join(TRADE, 'place-bid', 'place-bid.html'), 'cost.totalSats', ON_THE_BUTTON],
  [join(TRADE, 'place-bid', 'place-bid.html'), 'sellerGets.bidSats', 'part of the total before it; the cost line has it with its dollars'],
  [join(TRADE, 'place-bid', 'place-bid.html'), 'sellerGets.catSats', 'part of the total before it; the cost line has it with its dollars'],
  [join(TRADE, 'place-bid', 'place-bid.html'), 'sellerGets.catSats', 'the same amount again'],
  [join('dashboard', 'mint', 'mint.html'), 'autoScanThreshold', 'a technical threshold'],
  [join('dashboard', 'mint', 'mint.html'), 'cost.totalSats', ON_THE_BUTTON],
  [join('dashboard', 'transfer', 'transfer.html'), 'cost.totalSats', ON_THE_BUTTON],
  [join('details', 'details.html'), 'sats', ON_THE_BUTTON],
  [join('orderbook', 'orderbook.ts'), 'row.askSats, null', 'the first line of the price cell; the dollars are its second'],
  [join('shared', 'cost-line', 'cost-line.ts'), 'sats', 'the ledger has a dollar column of its own'],
  [join('shared', 'cost-line', 'cost-line.ts'), 'this.totalSats()', 'the dollars stand beside it in an element of their own'],
  [join('shared', 'money', 'money.ts'), 'this.sats()', 'the first line of a stacked amount; the dollars are its second'],
];

/** Calls that write an amount without dollars. */
function satsAlone(source: string): string[] {
  return [
    ...[...source.matchAll(/\b(?:format(?:SatAmount|Sats|InSats|BitcoinAmount)|satAmountParts)\(((?:[^()]|\(\))*)\)/g)].map((m) => m[1]!.trim()),
    ...[...source.matchAll(/\bformatSatsWith(?:Usd|Fiat)\(((?:[^()]|\(\))*,\s*null)\s*[,)]/g)].map((m) => m[1]!.trim()),
  ];
}

/** Fields labelled "(sats)", and the dollar values under fields. */
const fields = (source: string): [number, number] => [
  (source.match(/<label\b[^>]*>[^<]*\(sats\)/g) ?? []).length,
  (source.match(/<app-typed-sats-usd\b/g) ?? []).length,
];

describe('an amount shows its dollar value', () => {
  it('sats stand alone only at the listed places', () => {
    const found = files.flatMap((f) => satsAlone(readFileSync(join(APP, f), 'utf8')).map((amount) => `${f}: ${amount}`));
    expect(found.sort()).toEqual(SATS_ALONE.map(([file, amount]) => `${file}: ${amount}`).sort());
  });

  it('every field for sats has its dollar value under it', () => {
    const templates = files.map((f) => [f, ...fields(readFileSync(join(APP, f), 'utf8'))] as const).filter(([, labels]) => labels > 0);
    expect(templates.length).toBeGreaterThan(0);
    expect(templates.filter(([, labels, values]) => labels !== values)).toEqual([]);
  });

  it.each([
    ['{{ formatSatAmount(highest) }}', ['highest']],
    ['`${formatSats(this.price())} sats`', ['this.price()']],
    ['{{ formatInSats(floor) }}', ['floor']],
    ['{{ formatBitcoinAmount(btc()) }}', ['btc()']],
    ['satAmountParts(total)', ['total']],
    ['formatSatsWithUsd(ask, null)', ['ask, null']],
    ['formatSatsWithUsd(ask, this.btcUsd())', []],
    ['<app-money [sats]="highest" />', []],
  ])('reads %s', (source, amounts) => {
    expect(satsAlone(source)).toEqual(amounts);
  });
});
