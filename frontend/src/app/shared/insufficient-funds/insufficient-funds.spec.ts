/**
 * @test-kind unit
 * Real:   InsufficientFundsMessage; the SDK's insufficientFunds, which writes the sentence
 * Faked:  navigator.clipboard (jsdom has none)
 * Proves: in each of the SDK's three cases the rendered sentence is the SDK's, word for word, with the payment address
 *         set apart inside it; the button copies exactly that address and says so
 */
import { jest, describe, it, expect, afterEach } from '@jest/globals';
import { TestBed } from '@angular/core/testing';
import { InsufficientFundsKind, insufficientFunds } from 'ordpool-sdk';

import { InsufficientFundsMessage } from './insufficient-funds';

const ADDRESS = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu';

describe('InsufficientFundsMessage: the SDK\'s sentence, its address copyable', () => {
  afterEach(() => { Reflect.deleteProperty(navigator, 'clipboard'); });

  it.each<[InsufficientFundsKind, { value: number; bucket: 'clean' }[], number | null]>([
    ['no-coins', [], null],
    ['too-little', [{ value: 600, bucket: 'clean' }], 1_311],
    ['no-single-coin', [{ value: 800, bucket: 'clean' }, { value: 900, bucket: 'clean' }], 1_311],
  ])('%s', async (kind, candidates, requiredSats) => {
    const writeText = jest.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const shortfall = insufficientFunds({ action: 'mint', candidates, requiredSats, paymentAddress: ADDRESS });
    expect(shortfall.kind).toBe(kind);
    const fixture = TestBed.createComponent(InsufficientFundsMessage);
    fixture.componentRef.setInput('shortfall', shortfall);
    fixture.detectChanges();
    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('[data-testid="insufficient-funds-message"]')?.textContent).toBe(shortfall.userMessage);
    expect(el.querySelector('code')?.textContent).toBe(ADDRESS);

    const button = el.querySelector('[data-testid="insufficient-funds-copy"]') as HTMLButtonElement;
    expect(button.textContent).toBe('Copy address');
    button.click();
    await Promise.resolve();
    fixture.detectChanges();
    expect(writeText.mock.calls).toEqual([[ADDRESS]]);
    expect(button.textContent).toBe('✓ Copied');
    fixture.destroy();
  });
});
