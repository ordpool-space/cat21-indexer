import { ComponentFixture, TestBed } from '@angular/core/testing';
import { expect } from '@jest/globals';

import { OpenSendsNotice } from '../shared/open-sends/open-sends-notice';
import { TEST_PAYMENT_ADDRESS, txidOfHex } from './test-wallet.fixtures';
import { WalletServiceStub } from './wallet.fixtures';

/**
 * `form` has just reported a send without a clear answer. While the form says
 * so itself, the page's note is silent; the wallet disconnects and the person
 * opens another view, and the note names the transaction until it is closed.
 */
export async function expectNoteOutlivesForm(form: ComponentFixture<unknown>, wallets: WalletServiceStub, signedHex: string): Promise<void> {
  const page = TestBed.createComponent(OpenSendsNotice);
  const q = (testid: string) => (page.nativeElement as HTMLElement).querySelector<HTMLElement>(`[data-testid="${testid}"]`);
  await page.whenStable();
  expect(q('open-send')).toBeNull();

  wallets.connectedWalletSubject.next(null);
  form.detectChanges();
  form.destroy();
  await page.whenStable();
  const txid = txidOfHex(signedHex);
  expect(q('open-send')?.dataset['state']).toBe('unclear');
  expect(q('open-send-sentence')?.textContent).toContain('may have been sent');
  expect(q('open-send-address')?.querySelector('a')?.title).toBe(TEST_PAYMENT_ADDRESS);
  expect(q('open-send-link')?.title).toBe(txid);
  expect(q('open-send-link')?.getAttribute('href')).toBe(`https://ordpool.space/tx/${txid}`);

  q('open-send-close')?.click();
  await page.whenStable();
  expect(q('open-send')).toBeNull();
  page.destroy();
}
