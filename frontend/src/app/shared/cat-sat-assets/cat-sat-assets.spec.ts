import { describe, expect, it } from '@jest/globals';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { CatUtxoContent } from 'ordpool-sdk';

import { CatSatAssets } from './cat-sat-assets';

/**
 * Everything on the cat's sat, named and linked before the person signs.
 * Content shapes are `inspectCatUtxoViaOrd`'s answer (SDK `CatUtxoContent`).
 */
const OUTPOINT = `${'d'.repeat(64)}:0`;
const CAT_ID = `${'a'.repeat(64)}i0`;
const BONUS_ID = `${'b'.repeat(64)}i0`;
const INSCRIPTION_ID = `${'c'.repeat(64)}i0`;

function content(assets: CatUtxoContent['assets']): CatUtxoContent {
  return { indexed: true, assets, runeNames: [] };
}

function render(value: CatUtxoContent | null): HTMLElement {
  TestBed.configureTestingModule({ imports: [CatSatAssets], providers: [provideRouter([])] });
  const fixture = TestBed.createComponent(CatSatAssets);
  fixture.componentRef.setInput('content', value);
  fixture.componentRef.setInput('lead', 'You sell everything on this sat:');
  fixture.componentRef.setInput('testidPrefix', 'accept-offer');
  fixture.detectChanges();
  return fixture.nativeElement as HTMLElement;
}

describe('CatSatAssets', () => {
  it('names every asset on the sat, each linked: a numbered cat to its page, an inscription to its transaction', () => {
    const el = render(content([
      { kind: 'cat', id: CAT_ID, number: 42, satpoint: `${OUTPOINT}:0`, sat: 1_000_000 },
      { kind: 'cat', id: BONUS_ID, number: 4242, satpoint: `${OUTPOINT}:0`, sat: 1_000_000 },
      { kind: 'inscription', id: INSCRIPTION_ID, number: 7, satpoint: `${OUTPOINT}:0`, sat: 1_000_000 },
    ]));

    const block = el.querySelector('[data-testid="accept-offer-sat-assets"]');
    expect(block?.textContent).toContain('You sell everything on this sat:');
    const links = [...el.querySelectorAll('li a')].map((a) => [a.textContent?.trim(), a.getAttribute('href')]);
    expect(links).toEqual([
      ['Cat #42', '/cat/42'],
      ['Cat #4242', '/cat/4242'],
      [`inscription ${INSCRIPTION_ID}`, `https://ordpool.space/tx/${'c'.repeat(64)}?artifact=${INSCRIPTION_ID}`],
    ]);
    expect(el.querySelectorAll('[data-testid="accept-offer-sat-asset-cat"]')).toHaveLength(2);
    expect(el.querySelectorAll('[data-testid="accept-offer-sat-asset-inscription"]')).toHaveLength(1);
  });

  it('never builds a sat link, not even when the index gave no sat number', () => {
    const el = render(content([
      { kind: 'cat', id: CAT_ID, number: 42, satpoint: `${OUTPOINT}:0`, sat: null },
      { kind: 'cat', id: BONUS_ID, number: 4242, satpoint: `${OUTPOINT}:0`, sat: null },
    ]));

    expect(el.querySelectorAll('li a')).toHaveLength(2);
    expect(el.querySelector('a[href*="/sat/"]')).toBeNull();
  });

  it('a cat without a number links to the transaction that created it', () => {
    const el = render(content([
      { kind: 'cat', id: CAT_ID, number: 42, satpoint: `${OUTPOINT}:0`, sat: 1_000_000 },
      { kind: 'cat', id: BONUS_ID, number: null, satpoint: `${OUTPOINT}:0`, sat: 1_000_000 },
    ]));

    const second = el.querySelectorAll('li a')[1];
    expect(second.textContent?.trim()).toBe(`cat ${BONUS_ID}`);
    expect(second.getAttribute('href')).toBe(`https://ordpool.space/tx/${'b'.repeat(64)}?artifact=${BONUS_ID}`);
  });

  it('a cursed cat (negative number) keeps its label but links to its transaction, not to a cat page', () => {
    const el = render(content([
      { kind: 'cat', id: CAT_ID, number: 0, satpoint: `${OUTPOINT}:0`, sat: 1_000_000 },
      { kind: 'cat', id: BONUS_ID, number: -1, satpoint: `${OUTPOINT}:0`, sat: 1_000_000 },
    ]));

    const links = [...el.querySelectorAll('li a')].map((a) => [a.textContent?.trim(), a.getAttribute('href')]);
    expect(links).toEqual([
      ['Cat #0', '/cat/0'],
      ['Cat #-1', `https://ordpool.space/tx/${'b'.repeat(64)}?artifact=${BONUS_ID}`],
    ]);
  });

  it('a cat alone on its sat renders nothing', () => {
    const el = render(content([{ kind: 'cat', id: CAT_ID, number: 42, satpoint: `${OUTPOINT}:0`, sat: 1_000_000 }]));
    expect(el.querySelector('[data-testid="accept-offer-sat-assets"]')).toBeNull();
  });

  it('no content read yet renders nothing', () => {
    const el = render(null);
    expect(el.querySelector('[data-testid="accept-offer-sat-assets"]')).toBeNull();
  });
});
