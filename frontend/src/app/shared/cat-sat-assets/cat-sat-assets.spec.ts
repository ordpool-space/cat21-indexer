import { describe, expect, it } from '@jest/globals';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { CatUtxoContent, normalizeInscriptionId, parseCatId } from 'ordpool-sdk';

import { CatSatAssets } from './cat-sat-assets';

/**
 * Everything on the cat's sat, named and linked before the person signs.
 * Content shapes are `inspectCatUtxoViaOrd`'s answer (SDK `CatUtxoContent`).
 */
const OUTPOINT = `${'d'.repeat(64)}:0`;
// A cat's id is its mint txid; an inscription's id is ord's `<txid>i<n>`.
const CAT_ID = parseCatId('a'.repeat(64));
const BONUS_ID = parseCatId('b'.repeat(64));
const INSCRIPTION_ID = normalizeInscriptionId(`${'c'.repeat(64)}i0`);

function content(assets: CatUtxoContent['assets']): CatUtxoContent {
  return { indexed: true, spent: false, assets, runeNames: [], runeBalances: null, rareSats: [], moreRareSats: false };
}

function render(value: CatUtxoContent | null): HTMLElement {
  TestBed.configureTestingModule({ imports: [CatSatAssets], providers: [provideRouter([])] });
  const fixture = TestBed.createComponent(CatSatAssets);
  fixture.componentRef.setInput('content', value);
  fixture.componentRef.setInput('lead', 'You sell everything on this sat:');
  fixture.componentRef.setInput('testidPrefix', 'accept-bid');
  fixture.detectChanges();
  return fixture.nativeElement as HTMLElement;
}

describe('CatSatAssets', () => {
  it('names every asset on the sat, each linked: a numbered cat to its page, an inscription to its transaction', () => {
    const el = render(content([
      { kind: 'cat', catId: CAT_ID, number: 42, satpoint: `${OUTPOINT}:0`, sat: 1_000_000 },
      { kind: 'cat', catId: BONUS_ID, number: 4242, satpoint: `${OUTPOINT}:0`, sat: 1_000_000 },
      { kind: 'inscription', inscriptionId: INSCRIPTION_ID, number: 7, satpoint: `${OUTPOINT}:0`, sat: 1_000_000 },
    ]));

    const block = el.querySelector('[data-testid="accept-bid-sat-assets"]');
    expect(block?.textContent).toContain('You sell everything on this sat:');
    const links = [...el.querySelectorAll('li a')].map((a) => [a.textContent?.trim(), a.getAttribute('href')]);
    expect(links).toEqual([
      ['Cat #42', '/cat/42'],
      ['Cat #4242', '/cat/4242'],
      [`inscription ${INSCRIPTION_ID}`, `https://ordpool.space/tx/${'c'.repeat(64)}?artifact=${INSCRIPTION_ID}`],
    ]);
    expect(el.querySelectorAll('[data-testid="accept-bid-sat-asset-cat"]')).toHaveLength(2);
    expect(el.querySelectorAll('[data-testid="accept-bid-sat-asset-inscription"]')).toHaveLength(1);
  });

  it('never builds a sat link, not even when the index gave no sat number', () => {
    const el = render(content([
      { kind: 'cat', catId: CAT_ID, number: 42, satpoint: `${OUTPOINT}:0`, sat: null },
      { kind: 'cat', catId: BONUS_ID, number: 4242, satpoint: `${OUTPOINT}:0`, sat: null },
    ]));

    expect(el.querySelectorAll('li a')).toHaveLength(2);
    expect(el.querySelector('a[href*="/sat/"]')).toBeNull();
  });

  it('a cat without a number links to the sat it rides, where every cat on it is named; never by its id', () => {
    const el = render(content([
      { kind: 'cat', catId: CAT_ID, number: 42, satpoint: `${OUTPOINT}:0`, sat: 1_000_000 },
      { kind: 'cat', catId: BONUS_ID, number: null, satpoint: `${OUTPOINT}:0`, sat: 1_000_000 },
    ]));

    const second = el.querySelectorAll('li a')[1];
    expect(second.textContent?.trim()).toBe('a cat on sat 1000000');
    expect(second.getAttribute('href')).toBe('/sat/1000000');
    expect(el.textContent).not.toContain('b'.repeat(64));
  });

  it('a cat with neither number nor sat is plain text, never its id', () => {
    const el = render(content([
      { kind: 'cat', catId: CAT_ID, number: 42, satpoint: `${OUTPOINT}:0`, sat: null },
      { kind: 'cat', catId: BONUS_ID, number: null, satpoint: `${OUTPOINT}:0`, sat: null },
    ]));

    const items = [...el.querySelectorAll('li')];
    expect(items[1].textContent?.trim()).toBe('a cat whose number is not known');
    expect(items[1].querySelector('a')).toBeNull();
    expect(el.textContent).not.toContain('b'.repeat(64));
  });

  it('a cat alone on its sat renders nothing', () => {
    const el = render(content([{ kind: 'cat', catId: CAT_ID, number: 42, satpoint: `${OUTPOINT}:0`, sat: 1_000_000 }]));
    expect(el.querySelector('[data-testid="accept-bid-sat-assets"]')).toBeNull();
  });

  it('no content read yet renders nothing', () => {
    const el = render(null);
    expect(el.querySelector('[data-testid="accept-bid-sat-assets"]')).toBeNull();
  });
});
