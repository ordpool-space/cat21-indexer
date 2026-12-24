import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { UtxoAssetDetail, fundingNoticeView, parseCatId } from 'ordpool-sdk';

import { cat21CoinLink } from '../coin-links';
import { FundingNotice } from './funding-notice';
import { renderedLine, textOf } from '../../testing/rendered-line';

/**
 * SEAM TEST, load-bearing: the notice box renders the SDK's fundingNoticeView
 * for the coin the action spends, every string verbatim (HQ FORM-CONCEPT.md
 * "The notice box"; 60f7a75: a rune line carries its amount on this coin).
 * The SDK's suite proves the view; only this consumer can prove the box shows
 * it. Do not delete it as redundant with the SDK's funding-notice-view.spec.
 */
describe('FundingNotice: the rendered notice is exactly fundingNoticeView(...)', () => {
  const INSCRIPTION = 'ab'.repeat(32) + 'i0';
  const assets: UtxoAssetDetail = {
    inscriptionIds: [INSCRIPTION],
    runeNames: ['UNCOMMON•GOODS', 'DIVISIBLE•RUNE', 'UNREADABLE•RUNE'],
    runeBalances: {
      'UNCOMMON•GOODS': { amount: '1', divisibility: 0, symbol: '⧉' },
      'DIVISIBLE•RUNE': { amount: '12345', divisibility: 2, symbol: null },
    },
    catIds: [parseCatId('cd'.repeat(32))],
    cats: [{ catId: parseCatId('cd'.repeat(32)), number: 2 }],
    catSat: null,
    rareSat: { sat: '2099999997689999', block: 6929999, rarity: 'mythic' },
    rareSats: [{ sat: '2099999997689999', offset: 0, block: 6929999, kind: 'mythic' }], moreRareSats: false,
    incomplete: false,
  };

  function render(status: 'ready' | 'expert-required' = 'ready') {
    TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting()] });
    const fixture = TestBed.createComponent(FundingNotice);
    fixture.componentRef.setInput('coin', { bucket: 'assets', assets });
    fixture.componentRef.setInput('status', status);
    fixture.componentRef.setInput('testidPrefix', 'notice');
    fixture.componentRef.setInput('actionLabel', 'Choose another coin');
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  afterEach(() => {
    TestBed.inject(HttpTestingController).match(() => true); // rune etching lookups, not under test here
  });

  it('heading, asset lines (text, title, link, the identifier set apart) and sentence are the view\'s', () => {
    const el = render();
    const view = fundingNoticeView({ bucket: 'assets', assets }, { status: 'ready', runeEtchingTxid: () => null, linkFor: cat21CoinLink(() => null) });
    expect(view).not.toBeNull();
    expect(textOf(el.querySelector('[data-testid="notice-heading"]'))).toBe(view?.heading);
    const lines = [...el.querySelectorAll('.asset-lines li')].map(renderedLine);
    expect(lines).toEqual(view?.assetLines);
    expect(textOf(el.querySelector('[data-testid="notice-text"]'))).toBe(view?.sentence);
  });

  it('the heading follows the status: a coin being spent, or a choice still to make', () => {
    expect(textOf(render('ready').querySelector('[data-testid="notice-heading"]'))).toBe('This payment uses a coin that carries assets');
    TestBed.resetTestingModule();
    expect(textOf(render('expert-required').querySelector('[data-testid="notice-heading"]'))).toBe('Choose a coin for this payment');
  });

  it('a rune line carries its amount on this coin, at divisibility 0 and above; an unreadable one says so', () => {
    const el = render();
    const runes = [...el.querySelectorAll('[data-testid="notice-rune"]')].map((n) => textOf(n));
    expect(runes).toEqual([
      'Rune UNCOMMON•GOODS 1\u00a0⧉',
      'Rune DIVISIBLE•RUNE 123.45\u00a0¤',
      'Rune UNREADABLE•RUNE (amount unknown)',
    ]);
  });

  it('the rare sat reads by rarity and block, the full sat number in its title, linked to its sat page here', () => {
    const el = render();
    const sat = el.querySelector('[data-testid="notice-raresat"]');
    expect(textOf(sat)).toBe('Mythic sat from block\u00a06929999');
    expect(sat?.getAttribute('title')).toContain('2099999997689999');
    expect(sat?.getAttribute('href')).toBe('/sat/2099999997689999');
  });

  it('only an identifier is set in code (FORM-CONCEPT b2689c3): the inscription id; a cat number, a rune and a rare sat stay in the text face', () => {
    const el = render();
    const lines = [...el.querySelectorAll('.asset-lines li')].map((li) => ({
      label: textOf(li.querySelector('.asset-label')),
      code: [...li.querySelectorAll('code')].map((c) => textOf(c)),
    }));
    expect(lines).toEqual([
      { label: 'Inscription', code: ['abababab…abababi0'] },
      { label: 'Rune UNCOMMON•GOODS 1 ⧉', code: [] },
      { label: 'Rune DIVISIBLE•RUNE 123.45 ¤', code: [] },
      { label: 'Rune UNREADABLE•RUNE (amount unknown)', code: [] },
      { label: 'Cat #2', code: [] },
      { label: 'Mythic sat from block 6929999', code: [] },
    ]);
  });

  it('each line carries the test id of its kind, in the SDK\'s order', () => {
    const el = render();
    const ids = [...el.querySelectorAll('.asset-lines li [data-testid^="notice-"]')].map((n) => n.getAttribute('data-testid'));
    expect(ids).toEqual(['notice-inscription', 'notice-rune', 'notice-rune', 'notice-rune', 'notice-cat', 'notice-raresat']);
  });
});
