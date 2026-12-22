/**
 * @test-kind unit
 * Real:   AssetLine and AssetPart; the SDK's coinAssetLines, which writes every line here
 * Faked:  nothing
 * Proves: a line that only counts ("12 inscriptions") is a closed disclosure with that text; opened, it lists every
 *         asset it stands for with the SDK's text, title and link, in order; up to the SDK's limit each asset is
 *         named on its own line and nothing folds
 */
import { describe, it, expect } from '@jest/globals';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { CoinCardContentLine, NAMED_ONE_BY_ONE_MAX, UtxoAssetDetail, coinAssetLines } from 'ordpool-sdk';

import { renderedLine, textOf } from '../../testing/rendered-line';
import { cat21CoinLink } from '../coin-links';
import { AssetLine } from './asset-line';

const ids = (n: number) => Array.from({ length: n }, (_, i) => `${i.toString(16).padStart(64, '0')}i0`);
const linesOf = (inscriptions: number): CoinCardContentLine[] => {
  const assets: UtxoAssetDetail = {
    inscriptionIds: ids(inscriptions), runeNames: [], runeBalances: null, catIds: [], cats: [], catSat: null,
    rareSat: null, rareSats: [], moreRareSats: false, incomplete: false,
  };
  return coinAssetLines(assets, { linkFor: cat21CoinLink(() => null) });
};

function render(line: CoinCardContentLine): ComponentFixture<AssetLine> {
  const fixture = TestBed.createComponent(AssetLine);
  fixture.componentRef.setInput('line', line);
  fixture.componentRef.setInput('testid', 'line');
  fixture.detectChanges();
  return fixture;
}

describe('AssetLine: a line that counts opens the full list', () => {
  it('closed it shows the SDK\'s count and no entry; open it lists every asset, linked, in the SDK\'s order', async () => {
    const [line, ...others] = linesOf(NAMED_ONE_BY_ONE_MAX + 2);
    expect(others).toEqual([]);
    expect(line.items).toHaveLength(12);
    const fixture = render(line);
    const el: HTMLElement = fixture.nativeElement;
    const details = el.querySelector('details') as HTMLDetailsElement;
    expect(details.getAttribute('data-testid')).toBe('line');
    expect(details.open).toBe(false);
    expect(textOf(el.querySelector('summary'))).toBe('12\u00a0inscriptions');
    expect(el.querySelectorAll('[data-testid="asset-line-item"]')).toHaveLength(0);

    details.open = true;
    details.dispatchEvent(new Event('toggle'));
    fixture.detectChanges();
    const items = [...el.querySelectorAll('[data-testid="asset-line-item"]')].map(renderedLine);
    expect(items).toEqual(line.items);
    expect(items[0].href).toContain(ids(1)[0]);
  });

  it('at the limit every asset is its own line, nothing folds', () => {
    const lines = linesOf(NAMED_ONE_BY_ONE_MAX);
    expect(lines).toHaveLength(NAMED_ONE_BY_ONE_MAX);
    const el: HTMLElement = render(lines[0]).nativeElement;
    expect(el.querySelector('details')).toBeNull();
    expect(el.querySelector('a[data-testid="line"]')?.getAttribute('title')).toBe(ids(1)[0]);
  });
});
