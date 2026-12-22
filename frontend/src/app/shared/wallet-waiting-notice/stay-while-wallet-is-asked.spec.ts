import { ChangeDetectionStrategy, Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';

import { routes } from '../../app.routes';
import { AcceptBid } from '../../dashboard/trade/accept-bid/accept-bid';
import { PlaceBid } from '../../dashboard/trade/place-bid/place-bid';
import { Mint } from '../../dashboard/mint/mint';
import { Transfer } from '../../dashboard/transfer/transfer';
import { Details } from '../../details/details';
import { WalletAsk } from './wallet-ask';
import { stayWhileWalletIsAsked } from './stay-while-wallet-is-asked';

const asking = signal(false);

@Component({ template: 'signing page', changeDetection: ChangeDetectionStrategy.OnPush })
class SigningPage { readonly askingWallet = asking; }

@Component({ template: 'elsewhere', changeDetection: ChangeDetectionStrategy.OnPush })
class Elsewhere {}

describe('stayWhileWalletIsAsked', () => {
  it('holds the page while the wallet is asked and lets go after its answer', async () => {
    TestBed.configureTestingModule({ providers: [provideRouter([
      { path: 'sign', component: SigningPage, canDeactivate: [stayWhileWalletIsAsked] },
      { path: 'elsewhere', component: Elsewhere },
    ])] });
    const harness = await RouterTestingHarness.create('/sign');
    const shown = () => harness.routeNativeElement?.textContent;
    asking.set(true);
    await harness.navigateByUrl('/elsewhere').catch(() => undefined);
    expect(shown()).toBe('signing page');
    expect(TestBed.inject(WalletAsk).leaveAttempts()).toBe(1);
    asking.set(false);
    await harness.navigateByUrl('/elsewhere');
    expect(shown()).toBe('elsewhere');
  });

  it.each([['Mint', Mint], ['Transfer', Transfer], ['PlaceBid', PlaceBid], ['AcceptBid', AcceptBid], ['Details', Details]])(
    'guards every route of %s', (_name, component) => {
      const own = routes.filter((r) => r.component === component);
      expect(own.length).toBeGreaterThan(0);
      for (const r of own) expect(r.canDeactivate).toEqual([stayWhileWalletIsAsked]);
    });
});
