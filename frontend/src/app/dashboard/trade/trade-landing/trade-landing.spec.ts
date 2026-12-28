/**
 * @test-kind unit
 * Real:   TradeLanding with its template
 * Proves: what "Trade a cat" promises about a bid is what the bid is: a
 *         transaction only the cat's owner can complete, open until the
 *         buyer spends the coins in it.
 */
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { TradeLanding } from './trade-landing';

describe('TradeLanding', () => {
  it('says who can accept a bid, for how long, and that cat21.space takes no fee', () => {
    TestBed.configureTestingModule({ providers: [provideRouter([])] });
    const fixture = TestBed.createComponent(TradeLanding);
    fixture.detectChanges();
    const text = (id: string) => (fixture.nativeElement as HTMLElement).querySelector(`[data-testid="${id}"]`)?.textContent?.replace(/\s+/g, ' ').trim();

    expect(text('trade-share-note')).toBe('You can share a bid in the open: Discord, a tweet, a QR on a poster. Only the owner of the cat can accept it, and they can do so at any time until you spend the coins behind it.');
    expect(text('trade-lede')).toBe('A free, peer-to-peer orderbook for cats. We take no fee, and there is no middleman and no escrow: a buyer names a price, the seller says yes, and the cat changes hands.');
  });
});
