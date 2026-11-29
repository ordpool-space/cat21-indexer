import { TestBed } from '@angular/core/testing';
import { UtxoAssetDetail } from 'ordpool-sdk';

import { FundingAssetList } from './funding-asset-list';

/**
 * The rare-sat line of the notice: a plain phrase on the page, and the exact
 * sat, its identity, in the line's title, digit for digit (a sat number can
 * exceed Number.MAX_SAFE_INTEGER and arrives as a string).
 */
describe('FundingAssetList: the rare sat', () => {
  it('names the sat by rarity and block and carries its full number in the title', () => {
    const fixture = TestBed.createComponent(FundingAssetList);
    const assets: UtxoAssetDetail = {
      inscriptionIds: [],
      runeNames: [],
      catIds: [],
      cats: [],
      catSat: null,
      rareSat: { sat: '2099999997689999', block: 6929999, rarity: 'mythic' },
    };
    fixture.componentRef.setInput('assets', assets);
    fixture.componentRef.setInput('testidPrefix', 'notice');
    fixture.detectChanges();
    const line = (fixture.nativeElement as HTMLElement).querySelector('[data-testid="notice-raresat"]');
    expect(line?.textContent?.trim()).toBe('Mythic sat from block 6929999');
    expect(line?.getAttribute('title')).toBe('sat 2099999997689999');
  });
});
