import { jest } from '@jest/globals';
import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';

import { ASKED_TEXT, SILENT_WALLET_TEXT, silentWallet } from '../../testing/silent-wallet';
import { WalletAsk } from './wallet-ask';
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

  it('once signed, it says that the result is being sent, without a way to cancel', async () => {
    const fixture = TestBed.createComponent(WalletWaitingNotice);
    fixture.componentRef.setInput('asking', true);
    let sent: (txid: string) => void = () => undefined;
    const ports = TestBed.inject(WalletAsk).markSending({ broadcast: () => new Promise<string>((r) => { sent = r; }) });
    const shown = () => { fixture.detectChanges(); return fixture.nativeElement.textContent.trim(); };
    const broadcast = ports.broadcast('00');
    expect(shown()).toBe('Signed. Sending now, please wait.');
    sent('txid');
    expect(await broadcast).toBe('txid');
    expect(shown()).toBe(ASKED_TEXT);

    const post = new Subject<void>();
    const sub = TestBed.inject(WalletAsk).whileSending(post).subscribe({ error: () => undefined });
    expect(shown()).toBe('Signed. Sending now, please wait.');
    post.error(new Error('refused'));
    expect(sub.closed).toBe(true);
    expect(shown()).toBe(ASKED_TEXT);
  });

  it('each try to leave brings the line into view and announces it as a new alert; the next request starts quiet', async () => {
    const scrolled = jest.fn();
    const before = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrolled;
    try {
      const fixture = TestBed.createComponent(WalletWaitingNotice);
      document.body.append(fixture.nativeElement);
      const ask = TestBed.inject(WalletAsk);
      const line = () => fixture.nativeElement.querySelector('[data-testid="wallet-asked"]') as HTMLElement;
      const render = async () => { fixture.detectChanges(); await fixture.whenStable(); };
      fixture.componentRef.setInput('asking', true);
      await render();
      expect(line().getAttribute('role')).toBe('status');
      expect(scrolled).toHaveBeenCalledTimes(0);
      let last = line();
      for (const attempt of [1, 2]) {
        ask.leaveAttempts.update((n) => n + 1);
        await render();
        expect(line().getAttribute('role')).toBe('alert');
        expect(line()).not.toBe(last);
        expect(scrolled).toHaveBeenCalledTimes(attempt);
        last = line();
      }
      fixture.componentRef.setInput('asking', false);
      await render();
      fixture.componentRef.setInput('asking', true);
      await render();
      expect(line().getAttribute('role')).toBe('status');
    } finally {
      Element.prototype.scrollIntoView = before;
    }
  });
});
