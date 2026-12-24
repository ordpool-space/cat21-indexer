/**
 * @test-kind unit
 * Real:   AmountText, the SDK's satsWithFiat
 * Proves: the text stays the SDK's, and the only added place to break is before the dollars of each amount
 */
import { describe, expect, it } from '@jest/globals';
import { TestBed } from '@angular/core/testing';
import { satsWithFiat } from 'ordpool-sdk';

import { AmountText } from './amount-text';

const FIAT = { rate: 65_000, currency: 'USD' as const };

describe('AmountText', () => {
  it.each([
    [satsWithFiat(21_000, null), '21&nbsp;000&nbsp;sats'],
    [satsWithFiat(21_000, FIAT), '21&nbsp;000&nbsp;sats&nbsp;<wbr>($13.65)'],
    [`Fee ${satsWithFiat(500, FIAT)}, including ${satsWithFiat(154, FIAT)} of change`,
      'Fee 500&nbsp;sats&nbsp;<wbr>($0.33), including 154&nbsp;sats&nbsp;<wbr>($0.10) of change'],
    ['A bracket (like this) after a plain space', 'A bracket (like this) after a plain space'],
  ])('%s', (text, html) => {
    const fixture = TestBed.createComponent(AmountText);
    fixture.componentRef.setInput('text', text);
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toBe(text);
    expect(fixture.nativeElement.innerHTML.replace(/<!--.*?-->/g, '')).toBe(html);
  });
});
