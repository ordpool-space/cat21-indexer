/**
 * @test-kind unit (jsdom)
 * Real:   the FamilyFooter and About components with their templates
 * Faked:  nothing
 * Proves: cat21.space states its risk in the maintainer-approved wording, in
 *         two places: the one-line form at the foot of every page and the long
 *         "Degen warning" section on the about page. Both name total loss
 *         plainly (HQ CLAUDE.md, Mission: CAT-21 copy is playful, never vague
 *         about the risk). The cat21-wallet start dialog and README take this
 *         wording as their template, so a change here is a change to agree on.
 */
import { TestBed } from '@angular/core/testing';

import { FamilyFooter } from '../layout/family-footer/family-footer';
import { About } from './about';

function renderText(component: typeof FamilyFooter | typeof About, testid: string): string {
  const fixture = TestBed.createComponent(component);
  fixture.detectChanges();
  const el = (fixture.nativeElement as HTMLElement).querySelector(`[data-testid="${testid}"]`);
  return (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
}

describe('the CAT-21 risk warning', () => {
  it('the footer on every page carries the one-line form', () => {
    expect(renderText(FamilyFooter, 'footer-risk-line')).toBe(
      'CAT-21 is a meme. If you believe a cat appears whenever nLockTime is 21, you are crazy enough to trade one. You can lose everything at any time, and that is part of the game.',
    );
  });

  it('the about page carries the long form under "Degen warning"', () => {
    expect(renderText(About, 'about-degen-warning')).toBe(
      'Degen warning ' +
        'CAT-21 is a meme protocol, not a financial product. Nothing about it is sensible or responsible. You are here to gamble and have fun, in that order. ' +
        'If you believe a cat appears on Bitcoin whenever nLockTime is 21, you are crazy enough to trade one. Fair enough: meme trading has always been for the crazy ones. ' +
        'Total loss is possible at any time and part of the game. A cat can be worth nothing tomorrow, a trade can go wrong, a wallet can do something you did not expect. Only spend what you are happy never to see again.',
    );
  });
});
