import { TestBed } from '@angular/core/testing';

import { ASKED_TEXT, SILENT_WALLET_TEXT, silentWallet } from '../../testing/silent-wallet';
import { WalletWaitingNotice } from './wallet-waiting-notice';

describe('WalletWaitingNotice', () => {
  it('says nothing without a request, the SDK sentence once a wallet stays silent, and nothing again after its answer', async () => {
    const fixture = TestBed.createComponent(WalletWaitingNotice);
    fixture.componentRef.setInput('asking', false);
    const shown = () => {
      fixture.detectChanges();
      return (fixture.nativeElement as HTMLElement).querySelector('[role="status"]')?.textContent ?? null;
    };
    expect(shown()).toBeNull();
    const wallet = silentWallet();
    expect(shown()).toBe(SILENT_WALLET_TEXT);
    await wallet.answer();
    expect(shown()).toBeNull();
  });

  it('while the page asks, it says that only the wallet can cancel', () => {
    const fixture = TestBed.createComponent(WalletWaitingNotice);
    fixture.componentRef.setInput('asking', true);
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent.trim()).toBe(ASKED_TEXT);
  });
});
