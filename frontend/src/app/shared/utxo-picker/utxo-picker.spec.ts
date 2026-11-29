import { describe, it, expect, beforeEach } from '@jest/globals';
import { provideHttpClient } from '@angular/common/http';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import {
  CandidateFeeRow,
  TxnOutput,
  UtxoContentScanner,
  outpointKey,
} from 'ordpool-sdk';

import { electrsConfirmedUtxoFixture, electrsUnconfirmedUtxoFixture } from 'ordpool-sdk/testing';

import { UtxoPicker } from './utxo-picker';
import { ScannerStub } from '../../testing/scanner.fixtures';
import { shortId } from '../../testing/short-id';

/** An electrs `/address/<a>/utxo` row (captured from regtest, ordpool-sdk/testing) with this outpoint and value. */
function utxo(txid: string, vout: number, value: number, confirmed = true): TxnOutput {
  const row = confirmed ? electrsConfirmedUtxoFixture : electrsUnconfirmedUtxoFixture;
  return row({ txid, vout, value });
}

function feeRow(
  txid: string,
  vout: number,
  finalFeeSats: number | null,
  absorbedSubDustSats: number | null,
): CandidateFeeRow {
  return { txid, vout, finalFeeSats, vsize: finalFeeSats === null ? null : 110, absorbedSubDustSats };
}

describe('UtxoPicker (shared funding-coin picker)', () => {
  let fixture: ComponentFixture<UtxoPicker>;
  let component: UtxoPicker;
  let scanner: ScannerStub;

  beforeEach(async () => {
    scanner = new ScannerStub();
    await TestBed.configureTestingModule({
      imports: [UtxoPicker],
      // PriceService is providedIn: 'root' and, with the empty regtest
      // `mempoolApiUrl`, its `getBtcUsd()` returns of(null) without an HTTP call
      // — so the fee's Money shape drops the fiat half, which is what we assert.
      providers: [provideHttpClient(), { provide: UtxoContentScanner, useValue: scanner }],
    }).compileComponents();
    fixture = TestBed.createComponent(UtxoPicker);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('utxos', []);
    // The page's rescan; this spec only renders rows, the re-read is pinned in
    // mint-funding-warnings.spec.ts.
    fixture.componentRef.setInput('rescan', () => undefined);
    fixture.detectChanges();
  });

  // Re-pointed from mint.spec's MATRIX-I21(B): the tooltip helper moved from the
  // mint page onto this shared picker in the convergence. Same assertion, new
  // (correct) subject.
  it('bucketTooltip returns a non-empty string for every bucket kind', () => {
    const buckets = ['clean', 'unscanned', 'assets', 'scanning', 'failed'] as const;
    for (const b of buckets) {
      const tip = component.bucketTooltip(b);
      expect(typeof tip).toBe('string');
      expect(tip.length).toBeGreaterThan(0);
    }
  });

  it('a row shows the outpoint shortened, with the full outpoint in its title', () => {
    const txid = 'ab'.repeat(32);
    fixture.componentRef.setInput('utxos', [utxo(txid, 3, 5000)]);
    fixture.detectChanges();
    const code = (fixture.nativeElement as HTMLElement).querySelector(`[data-testid="utxo-row-${txid}-3"] .utxo-id`);
    expect(code?.textContent?.trim()).toBe(`${shortId(txid)}:3`);
    expect(code?.getAttribute('title')).toBe(`${txid}:3`);
  });

  // HQ FORM-CONCEPT.md "One family, one kit": one number shape on a form, the
  // SDK's space-grouped formatSats, on the card's amount as on its fee.
  it('a card reads its amount and its over-pay space-grouped, like the fee line', () => {
    const u = utxo('ce'.repeat(32), 0, 200_000);
    fixture.componentRef.setInput('utxos', [u]);
    fixture.componentRef.setInput('feeByOutpoint', new Map([[outpointKey(u), feeRow(u.txid, 0, 1_050, 1_234)]]));
    fixture.detectChanges();
    const card = (fixture.nativeElement as HTMLElement).querySelector(`[data-testid="utxo-row-${u.txid}-0"]`);
    expect(card?.querySelector('.coin-amount')?.textContent?.trim()).toBe('200 000 sat');
    expect(card?.querySelector('.utxo-overpay')?.textContent?.trim()).toBe('over-pays 1 234 sat');
  });

  // The card names a rare sat by rarity and block; the sat number, its
  // identity, rides in the link's title and target, so the line stays short.
  it('a rare sat on a card reads "Rare sat · <rarity> · block <n>", the sat number in the link', () => {
    const u = utxo('cf'.repeat(32), 0, 6_000);
    scanner.setStates([[outpointKey(u), {
      kind: 'scanned-with-assets',
      content: { outpoint: outpointKey(u), inscriptionIds: [], runes: null, catIds: [], cats: [], catSat: null, rareSat: { sat: '30000000000', block: 6, rarity: 'uncommon' } },
    }]]);
    fixture.componentRef.setInput('utxos', [u]);
    fixture.detectChanges();
    const line = (fixture.nativeElement as HTMLElement).querySelector('[data-testid="utxo-asset-raresat"]');
    expect(line?.textContent?.replace(/\s+/g, ' ').trim()).toBe('Rare sat · uncommon · block 6');
    const link = line?.querySelector('a');
    expect(link?.getAttribute('title')).toBe('sat 30000000000');
    expect(link?.getAttribute('href')).toBe('/sat/30000000000');
  });

  describe('displayRows: the fee states from absorbedSubDustSats', () => {
    it('NORMAL: finalFeeSats set + absorbedSubDustSats 0 -> normal, money rendered, no over-pay', () => {
      const u = utxo('aa', 0, 5000);
      fixture.componentRef.setInput('utxos', [u]);
      fixture.componentRef.setInput('feeByOutpoint', new Map([[outpointKey(u), feeRow('aa', 0, 300, 0)]]));
      fixture.detectChanges();
      const d = component.displayRows().find((x) => x.row.utxo.txid === 'aa')!;
      expect(d.fee?.state).toBe('normal');
      expect(d.fee?.money).toContain('300');
      expect(d.fee?.money).not.toContain('$'); // no rate in test -> fiat half omitted
      expect(d.fee?.overpaySats).toBe(0);
    });

    it('OVER-PAY: absorbedSubDustSats > 0 -> overpay state carrying the folded sats', () => {
      const u = utxo('bb', 0, 700);
      fixture.componentRef.setInput('utxos', [u]);
      fixture.componentRef.setInput('feeByOutpoint', new Map([[outpointKey(u), feeRow('bb', 0, 500, 154)]]));
      fixture.detectChanges();
      const d = component.displayRows().find((x) => x.row.utxo.txid === 'bb')!;
      expect(d.fee?.state).toBe('overpay');
      expect(d.fee?.overpaySats).toBe(154);
      expect(d.fee?.money).toContain('500');
    });

    it('UNAVAILABLE: finalFeeSats null -> unavailable, no money string', () => {
      const u = utxo('cc', 0, 200);
      fixture.componentRef.setInput('utxos', [u]);
      fixture.componentRef.setInput('feeByOutpoint', new Map([[outpointKey(u), feeRow('cc', 0, null, null)]]));
      fixture.detectChanges();
      const d = component.displayRows().find((x) => x.row.utxo.txid === 'cc')!;
      expect(d.fee?.state).toBe('unavailable');
      expect(d.fee?.money).toBe('');
    });

    it('OVERPAY-UNKNOWN: finalFeeSats set + absorbedSubDustSats null -> not `normal`, fee shown, no over-pay claim', () => {
      // A null fold is not a zero fold. `?? 0` would render `normal` (change
      // emitted) for a coin whose fold status the SDK did not report; the coin
      // is fundable and pickable, but we must claim nothing about over-pay.
      const u = utxo('ee', 0, 5000);
      fixture.componentRef.setInput('utxos', [u]);
      fixture.componentRef.setInput('feeByOutpoint', new Map([[outpointKey(u), feeRow('ee', 0, 300, null)]]));
      fixture.detectChanges();
      const d = component.displayRows().find((x) => x.row.utxo.txid === 'ee')!;
      expect(d.fee?.state).toBe('overpay-unknown');
      expect(d.fee?.state).not.toBe('normal');
      expect(d.fee?.money).toContain('300');
      expect(d.fee?.overpaySats).toBe(0);
    });

    it('no fee entry for a row -> fee null (column absent, e.g. an unwired surface)', () => {
      const u = utxo('dd', 0, 5000);
      fixture.componentRef.setInput('utxos', [u]);
      fixture.componentRef.setInput('feeByOutpoint', new Map());
      fixture.detectChanges();
      expect(component.displayRows().find((x) => x.row.utxo.txid === 'dd')!.fee).toBeNull();
    });
  });

  describe('recommendedOutpoint marks in place (never re-sorts)', () => {
    it('marks exactly the matching row and leaves the value-desc order intact', () => {
      const big = utxo('aa', 0, 9000);
      const small = utxo('bb', 0, 5000);
      fixture.componentRef.setInput('utxos', [small, big]); // deliberately out of order
      fixture.componentRef.setInput('recommendedOutpoint', outpointKey(small));
      fixture.detectChanges();
      const rows = component.displayRows();
      expect(rows.find((r) => r.row.utxo.txid === 'bb')!.isRecommended).toBe(true);
      expect(rows.find((r) => r.row.utxo.txid === 'aa')!.isRecommended).toBe(false);
      // Marked in place: the recommendation is NOT hoisted to the top. Value-desc
      // sort holds, so the bigger coin still leads and the cost comparison the
      // column exists for stays readable.
      expect(rows[0].row.utxo.txid).toBe('aa');
    });
  });

  it('confirmed status rides through from the TxnOutput', () => {
    const conf = utxo('aa', 0, 5000, true);
    const unconf = utxo('bb', 0, 4000, false);
    fixture.componentRef.setInput('utxos', [conf, unconf]);
    fixture.detectChanges();
    const rows = component.displayRows();
    expect(rows.find((r) => r.row.utxo.txid === 'aa')!.confirmed).toBe(true);
    expect(rows.find((r) => r.row.utxo.txid === 'bb')!.confirmed).toBe(false);
  });
});
