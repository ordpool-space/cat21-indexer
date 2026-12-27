import { describe, it, expect, beforeEach } from '@jest/globals';
import { provideHttpClient } from '@angular/common/http';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import {
  bucketOf,
  CandidateFeeRow,
  coinCardView,
  formatFeeRateLabel,
  outpointKey,
  shortenIdentifier,
  toAssetDetail,
  TxnOutput,
  UtxoContentScanner,
  UtxoScanState,
} from 'ordpool-sdk';
import { BehaviorSubject } from 'rxjs';

import { electrsConfirmedUtxoFixture, electrsUnconfirmedUtxoFixture } from 'ordpool-sdk/testing';

import { PriceService } from '../price.service';
import { UtxoPicker } from './utxo-picker';
import { cat21CoinLink } from '../coin-links';
import { ScannerStub } from '../../testing/scanner.fixtures';
import { renderedLine, textOf } from '../../testing/rendered-line';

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
  let rate: BehaviorSubject<number | null>;

  beforeEach(async () => {
    scanner = new ScannerStub();
    rate = new BehaviorSubject<number | null>(null);
    await TestBed.configureTestingModule({
      imports: [UtxoPicker],
      providers: [provideHttpClient(), { provide: UtxoContentScanner, useValue: scanner }, { provide: PriceService, useValue: { getBtcUsd: () => rate } }],
    }).compileComponents();
    fixture = TestBed.createComponent(UtxoPicker);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('utxos', []);
    // The page's rescan; this spec only renders rows, the re-read is pinned in
    // mint-funding-warnings.spec.ts.
    fixture.componentRef.setInput('rescan', () => undefined);
    fixture.detectChanges();
  });

  const el = (): HTMLElement => fixture.nativeElement as HTMLElement;
  const card = (u: TxnOutput) => el().querySelector(`[data-testid="utxo-row-${u.txid}-${u.vout}"]`);

  /** Everything a card shows, read off the DOM, in the shape of the SDK's view. */
  function rendered(u: TxnOutput) {
    const c = card(u);
    const lines = [...(c?.querySelectorAll('[data-testid="utxo-content-line"]') ?? [])].map(renderedLine);
    return {
      amountLabel: textOf(c?.querySelector('[data-testid="utxo-amount"]')),
      badge: textOf(c?.querySelector('[data-testid="utxo-recommended"], [data-testid="utxo-best-fit"]')),
      feeLine: textOf(c?.querySelector('[data-testid="utxo-fee"]')),
      outpointLine: textOf(c?.querySelector('[data-testid="utxo-outpoint"]')),
      outpointTitle: c?.querySelector('[data-testid="utxo-outpoint"] .short-id')?.getAttribute('title') ?? null,
      scanLabel: textOf(c?.querySelector('[data-testid^="utxo-scan-"]')),
      contentLines: lines,
      disabledReason: textOf(c?.querySelector('[data-testid="utxo-disabled-reason"]')),
      picked: (c?.querySelector('input[type="radio"]') as HTMLInputElement | null)?.checked ?? null,
      disabled: (c?.querySelector('input[type="radio"]') as HTMLInputElement | null)?.disabled ?? null,
    };
  }

  // SEAM TEST, load-bearing: the SDK's coinCardView is the one source of every
  // card string across the sites and the wallet (HQ FORM-CONCEPT.md "One
  // family, one kit"). The SDK's suite proves the view; only this consumer can
  // prove its card renders that view and nothing else. Do not delete it as
  // redundant with the SDK's coin-card.spec.
  describe('seam: the rendered card is exactly coinCardView(...)', () => {
    const rarity = { sat: '30000000000', block: 6, rarity: 'uncommon' };
    const big = utxo('a1'.repeat(32), 0, 200_000);
    const assetCoin = utxo('b2'.repeat(32), 1, 20_000, false);
    const failedCoin = utxo('c3'.repeat(32), 0, 12_000);
    const tiny = utxo('d4'.repeat(32), 2, 546);
    const content = {
      outpoint: outpointKey(assetCoin),
      inscriptionIds: ['e5'.repeat(32) + 'i0'],
      runes: null,
      catIds: [],
      cats: [],
      catSat: null,
      rareSat: rarity,
      rareSats: [{ sat: rarity.sat, offset: 0, block: rarity.block, kind: 'uncommon' as const }], moreRareSats: false,
      incomplete: false,
    };
    const scans: [string, UtxoScanState][] = [
      [outpointKey(big), { kind: 'scanned-clean' }],
      [outpointKey(assetCoin), { kind: 'scanned-with-assets', content }],
      [outpointKey(failedCoin), { kind: 'scan-failed', message: 'ord did not answer' }],
    ];
    const fees = new Map([
      [outpointKey(big), feeRow(big.txid, 0, 765, 0)],
      [outpointKey(assetCoin), feeRow(assetCoin.txid, 1, 1_050, 246)],
      [outpointKey(tiny), feeRow(tiny.txid, 2, null, null)],
    ]);
    const recommendation = { status: 'expert-required' as const, recommended: { txid: assetCoin.txid, vout: 1 } };

    beforeEach(() => {
      scanner.setStates(scans);
      fixture.componentRef.setInput('utxos', [tiny, failedCoin, assetCoin, big]);
      fixture.componentRef.setInput('feeByOutpoint', fees);
      fixture.componentRef.setInput('recommendation', recommendation);
      fixture.componentRef.setInput('selected', { txid: big.txid, vout: 0 });
      fixture.componentRef.setInput('feeRate', 5);
      fixture.detectChanges();
    });

    it('the amount has its dollars once there is a rate', () => {
      rate.next(65_000);
      fixture.detectChanges();
      expect(rendered(big).amountLabel).toBe('200\u00a0000\u00a0sats\u00a0($130.00)');
    });

    for (const [name, coin] of [['clean', big], ['named assets, unconfirmed, over-pay', assetCoin], ['scan failed', failedCoin], ['too small at this rate', tiny]] as const) {
      it(`${name}: every string on the card is the view's`, () => {
        const scan = scans.find(([k]) => k === outpointKey(coin))?.[1] ?? { kind: 'not-scanned' as const };
        const view = coinCardView(
          {
            txid: coin.txid,
            vout: coin.vout,
            value: coin.value,
            bucket: bucketOf(scan),
            assets: scan.kind === 'scanned-with-assets' ? toAssetDetail(scan.content) : undefined,
            status: coin.status,
          },
          {
            fiat: null,
            feeRate: 5,
            recommendation,
            pickedOutpoint: outpointKey(big),
            fee: fees.get(outpointKey(coin)) ?? null,
            // The page's links: relative cat and sat pages, no rune etching resolved here.
            runeEtchingTxid: () => null,
            linkFor: cat21CoinLink(() => null),
          },
        );
        const r = rendered(coin);
        expect(r.amountLabel).toBe(view.amountLabel);
        expect(r.badge).toBe(view.badge);
        expect(r.feeLine).toBe(view.feeLine);
        expect(r.outpointLine).toBe(view.outpointLine);
        expect(r.outpointTitle).toBe(view.outpointTitle);
        expect(r.scanLabel).toBe(view.scanAction?.label ?? null);
        expect(r.contentLines).toEqual(view.contentLines);
        expect(r.disabledReason).toBe(view.disabledReason);
        expect(r.picked).toBe(view.picked);
        expect(r.disabled).toBe(view.disabledReason !== null);
        const notes = [...(card(coin)?.querySelectorAll('[data-testid="utxo-status"]') ?? [])].map((n) => textOf(n));
        expect(notes).toEqual(view.statusNotes);
      });
    }

    // A guard on the fixture, so the loop above cannot pass on four plain cards.
    it('the four fixtures cover the card states they name', () => {
      // The best-fit hint clears once a coin is picked (the big one is).
      expect(rendered(assetCoin).badge).toBeNull();
      expect(rendered(assetCoin).feeLine).toBe('Fee\u00a01\u00a0050\u00a0sats, including\u00a0246\u00a0sats of change too small to send back');
      expect(rendered(assetCoin).outpointLine).toBe(`${shortenIdentifier(assetCoin.txid)}:1`);
      expect(rendered(assetCoin).contentLines.map((l) => l.text)).toEqual([`Inscription ${shortenIdentifier(content.inscriptionIds[0])}`, 'Uncommon sat from block\u00a06']);
      expect(textOf(card(assetCoin)?.querySelector('[data-testid="utxo-status"]'))).toBe('Unconfirmed');
      expect(rendered(failedCoin).contentLines.map((l) => l.text)).toEqual(['What it carries could not be checked.']);
      expect(rendered(tiny).disabledReason).toBe(`Can’t be picked: too small at\u00a0${formatFeeRateLabel(5)}.`);
      expect(rendered(big).contentLines.map((l) => l.text)).toEqual(['Plain bitcoin']);
      expect(rendered(big).picked).toBe(true);
    });

    it('only an identifier is set in code (FORM-CONCEPT b2689c3): the inscription id on the asset coin, nothing on a plain or unchecked coin', () => {
      const codes = (u: TxnOutput) =>
        [...(card(u)?.querySelectorAll('[data-testid="utxo-content-line"]') ?? [])].map((li) => [...li.querySelectorAll('code')].map((c) => textOf(c)));
      expect(codes(assetCoin)).toEqual([[shortenIdentifier(content.inscriptionIds[0])], []]);
      expect(codes(big)).toEqual([[]]);
      expect(codes(failedCoin)).toEqual([[]]);
    });

    it('"Best fit, not picked" marks the refused best fit while nothing is picked', () => {
      fixture.componentRef.setInput('selected', null);
      fixture.detectChanges();
      expect(rendered(assetCoin).badge).toBe('Best fit, not picked');
    });

    // An identifier never breaks after its ellipsis: each shortened one is its
    // own nowrap `.short-id`, inside the SDK's unchanged line.
    it('each shortened identifier on a card is one unbreakable .short-id', () => {
      const ids = (u: TxnOutput) => [...(card(u)?.querySelectorAll('.short-id') ?? [])].map((n) => n.textContent);
      expect(ids(big)).toEqual([`${shortenIdentifier(big.txid)}:0`]);
      expect(ids(assetCoin)).toEqual([`${shortenIdentifier(assetCoin.txid)}:1`, shortenIdentifier(content.inscriptionIds[0])]);
    });
  });

  // Re-pointed from `bucketTooltip`: the card's own words for each scan state
  // now come from coinCardView; an unchecked or unnamed coin stays pickable
  // (HQ FORM-CONCEPT.md 61759e3).
  it('a coin that is not scanned or could not be checked stays pickable, and the card says what it knows', () => {
    const unscanned = utxo('f1'.repeat(32), 0, 80_000);
    const failed = utxo('f2'.repeat(32), 0, 9_000);
    scanner.setStates([[outpointKey(failed), { kind: 'scan-failed', message: 'ord did not answer' }]]);
    fixture.componentRef.setInput('utxos', [unscanned, failed]);
    fixture.detectChanges();
    // Each note and the re-scan on its own line, no separator glyph (FORM-CONCEPT 86edf13).
    expect(textOf(card(unscanned)?.querySelector('[data-testid="utxo-status"]'))).toBe('Not scanned');
    expect(rendered(unscanned).scanLabel).toBe('Check');
    expect(rendered(failed).scanLabel).toBe('Check again');
    expect(rendered(failed).contentLines.map((l) => l.text)).toEqual(['What it carries could not be checked.']);
    expect(rendered(unscanned).disabled).toBe(false);
    expect(rendered(failed).disabled).toBe(false);
  });

  it('a card shows the outpoint shortened on its own line, with the full outpoint in its title', () => {
    const txid = 'ab'.repeat(32);
    fixture.componentRef.setInput('utxos', [utxo(txid, 3, 5000)]);
    fixture.detectChanges();
    expect(rendered(utxo(txid, 3, 5000)).outpointLine).toBe(`${shortenIdentifier(txid)}:3`);
    expect(rendered(utxo(txid, 3, 5000)).outpointTitle).toBe(`${txid}:3`);
  });

  // Re-pointed from `displayRows`: the fee states now reach the card as the
  // SDK's meta line and disabled reason.
  describe('the fee states from absorbedSubDustSats, on the card', () => {
    const fee = (u: TxnOutput, finalFeeSats: number | null, absorbed: number | null) => {
      fixture.componentRef.setInput('utxos', [u]);
      fixture.componentRef.setInput('feeRate', 5);
      fixture.componentRef.setInput('feeByOutpoint', new Map([[outpointKey(u), feeRow(u.txid, 0, finalFeeSats, absorbed)]]));
      fixture.detectChanges();
      return rendered(u);
    };

    it('NORMAL: the fee, then the outpoint; pickable', () => {
      const u = utxo('aa'.repeat(32), 0, 5000);
      const r = fee(u, 300, 0);
      expect(r.feeLine).toBe('Fee\u00a0300\u00a0sats');
      expect(r.outpointLine).toBe(`${shortenIdentifier(u.txid)}:0`);
      expect(r.disabled).toBe(false);
    });

    it('the fee has its dollars beside it once there is a rate', () => {
      const u = utxo('ab'.repeat(32), 0, 50_000);
      rate.next(100_000);
      expect(fee(u, 21_000, 0).feeLine).toBe('Fee\u00a021\u00a0000\u00a0sats\u00a0($21.00)');
    });

    it('OVER-PAY: the fee names the change too small to send back', () => {
      const u = utxo('bb'.repeat(32), 0, 700);
      expect(fee(u, 500, 154).feeLine).toBe('Fee\u00a0500\u00a0sats, including\u00a0154\u00a0sats of change too small to send back');
    });

    it.each<[string, Partial<CandidateFeeRow>, string]>([
      ['the text of an error', { unavailableReason: 'Error: finalizeIdx: input 0 has no witnessUtxo' }, 'the transaction cannot be built with this coin.'],
      ['the SDK\'s sentence with an amount', { unavailableReason: 'log only', unavailableReasonParts: ['the change would be ', { sats: 21_000 }, '.'] }, 'the change would be 21\u00a0000\u00a0sats\u00a0($13.65).'],
      ['no reason', {}, 'too small at\u00a0this fee rate.'],
    ])('UNAVAILABLE with %s: the card shows only words for people, an amount with its dollars', (_what, reason, sentence) => {
      const u = utxo('ce'.repeat(32), 0, 700);
      rate.next(65_000);
      fixture.componentRef.setInput('utxos', [u]);
      fixture.componentRef.setInput('feeByOutpoint', new Map([[outpointKey(u), { ...feeRow(u.txid, 0, null, null), ...reason }]]));
      fixture.detectChanges();
      expect(rendered(u).disabledReason).toBe(`Can’t be picked: ${sentence}`);
      expect(card(u)?.textContent).not.toContain('finalizeIdx');
      expect(card(u)?.textContent).not.toContain('log only');
    });

    it('UNAVAILABLE: not pickable, the card says why, and offers no Check (a scan does not make it pickable)', () => {
      const u = utxo('cc'.repeat(32), 0, 200);
      const r = fee(u, null, null);
      expect(r.disabled).toBe(true);
      expect(r.disabledReason).toBe(`Can’t be picked: too small at\u00a0${formatFeeRateLabel(5)}.`);
      expect(r.feeLine).toBeNull();
      expect(r.outpointLine).toBe(`${shortenIdentifier(u.txid)}:0`);
      // Unscanned, yet no scan button: the SDK's coinCardView drops scanAction on
      // a coin that cannot be picked. A pickable unscanned coin keeps "Check"
      // (the not-scanned test below).
      expect(textOf(card(u)?.querySelector('[data-testid="utxo-status"]'))).toBe('Not scanned');
      expect(r.scanLabel).toBeNull();
    });

    it('OVERPAY-UNKNOWN: the fee, and no claim about change', () => {
      // A null fold is not a zero fold: the coin pays, and nothing is said about over-pay.
      const u = utxo('ee'.repeat(32), 0, 5000);
      expect(fee(u, 300, null).feeLine).toBe('Fee\u00a0300\u00a0sats');
    });

    it('no fee entry for a coin: no fee line, the outpoint line alone', () => {
      const u = utxo('dd'.repeat(32), 0, 5000);
      fixture.componentRef.setInput('utxos', [u]);
      fixture.componentRef.setInput('feeByOutpoint', new Map());
      fixture.detectChanges();
      expect(rendered(u).feeLine).toBeNull();
      expect(rendered(u).outpointLine).toBe(`${shortenIdentifier(u.txid)}:0`);
    });
  });

  it('"Recommended" marks the recommended coin in place and leaves the value-desc order intact', () => {
    const big = utxo('aa'.repeat(32), 0, 9000);
    const small = utxo('bb'.repeat(32), 0, 5000);
    fixture.componentRef.setInput('utxos', [small, big]); // deliberately out of order
    fixture.componentRef.setInput('recommendation', { status: 'auto', recommended: { txid: small.txid, vout: 0 } });
    fixture.detectChanges();
    expect(rendered(small).badge).toBe('Recommended');
    expect(rendered(big).badge).toBeNull();
    // Marked in place: the bigger coin still leads.
    const order = [...el().querySelectorAll('[data-testid^="utxo-row-"]')].map((n) => n.getAttribute('data-testid'));
    expect(order).toEqual([`utxo-row-${big.txid}-0`, `utxo-row-${small.txid}-0`]);
  });

  describe('the scan starts when the coins or the fee change, not with every scan answer', () => {
    const a = utxo('aa'.repeat(32), 0, 9000);
    const b = utxo('bb'.repeat(32), 1, 5000);
    const outpoints = (call: unknown[]) => (call[0] as TxnOutput[]).map((c) => outpointKey(c));

    beforeEach(() => {
      fixture.componentRef.setInput('utxos', [a, b]);
      fixture.componentRef.setInput('minScanValueSat', 700);
      fixture.detectChanges();
      scanner.autoScan.mockClear();
    });

    it('new lists with the same coins, as every scan answer brings them: no call', () => {
      fixture.componentRef.setInput('utxos', [{ ...a }, { ...b }]);
      fixture.detectChanges();
      fixture.componentRef.setInput('utxos', [{ ...b }, { ...a }]);
      scanner.setStates([[outpointKey(a), { kind: 'scanned-clean' }]]);
      fixture.detectChanges();
      expect(scanner.autoScan.mock.calls).toEqual([]);
    });

    it('another coin: one call with all the coins', () => {
      const c = utxo('cc'.repeat(32), 0, 7000);
      fixture.componentRef.setInput('utxos', [a, b, c]);
      fixture.detectChanges();
      expect(scanner.autoScan.mock.calls.map(outpoints)).toEqual([[a, b, c].map((u) => outpointKey(u))]);
    });

    it('another fee, so another floor: one call with the new floor', () => {
      fixture.componentRef.setInput('minScanValueSat', 1_400);
      fixture.detectChanges();
      expect((scanner.autoScan.mock.calls as unknown[][]).map((call) => call[1])).toEqual([1_400]);
    });
  });

  it('an unconfirmed coin says so; a confirmed one carries no note', () => {
    const conf = utxo('aa'.repeat(32), 0, 5000, true);
    const unconf = utxo('bb'.repeat(32), 0, 4000, false);
    scanner.setStates([[outpointKey(conf), { kind: 'scanned-clean' }], [outpointKey(unconf), { kind: 'scanned-clean' }]]);
    fixture.componentRef.setInput('utxos', [conf, unconf]);
    fixture.detectChanges();
    expect(textOf(card(unconf)?.querySelector('[data-testid="utxo-status"]'))).toBe('Unconfirmed');
    expect(card(conf)?.querySelector('[data-testid="utxo-status"]')).toBeNull();
  });
});
