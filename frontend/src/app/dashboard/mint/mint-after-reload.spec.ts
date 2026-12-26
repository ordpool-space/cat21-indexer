/**
 * @test-kind unit
 * Real:   the Mint page with the orchestrator, the wallet history and the open sends it wires itself
 * Faked:  fetch (testing/funding-fetch.fixtures), WalletService (WalletServiceStub), localStorage's content: a signed mint kept before the page was loaded
 * Proves: a coin that a mint spent before the reload is not offered again although the server still lists it, and the
 *         page says that the mint may still be on its way
 */
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, expect, it } from '@jest/globals';
import { Cat21Service, Network, outpointKey, UtxoContentScanner, WalletService } from 'ordpool-sdk';
import { cleanOutputFixture } from 'ordpool-sdk/testing';

import { OpenSendsNotice } from '../../shared/open-sends/open-sends-notice';
import { bitcoinNetwork, cat21Config } from '../../shared/sdk-tokens';
import { walletHistory } from '../../shared/wallet-history';
import { FUNDING_TEST_CONFIG, FUNDING_TEST_SERVICE_CONFIG, FundingFetch, installFundingFetch } from '../../testing/funding-fetch.fixtures';
import { historyWith, keptMint, offeredCoins, walletRead } from '../../testing/kept-mint';
import { fundingCoin, TEST_PAYMENT_ADDRESS, testWallet } from '../../testing/test-wallet.fixtures';
import { WalletServiceStub } from '../../testing/wallet.fixtures';
import { Mint } from './mint';

let io: FundingFetch | null = null;
afterEach(() => io?.restore());

it('the coin of the kept mint is gone from the list, and the mint is named', async () => {
  const [spent, free] = [fundingCoin(30_000, 0x91), fundingCoin(60_000, 0x92)];
  const mint = keptMint(spent);
  io = installFundingFetch();
  io.setUtxos(TEST_PAYMENT_ADDRESS, [spent, free]);
  for (const coin of [spent, free]) io.setOutput(outpointKey(coin), cleanOutputFixture());
  const wallets = new WalletServiceStub();
  await TestBed.configureTestingModule({
    imports: [Mint],
    providers: [
      provideHttpClient(), provideHttpClientTesting(), provideRouter([]),
      { provide: cat21Config, useValue: FUNDING_TEST_CONFIG },
      { provide: bitcoinNetwork, useValue: Network.Mainnet },
      { provide: Cat21Service, useValue: new Cat21Service(FUNDING_TEST_SERVICE_CONFIG, Network.Mainnet) },
      { provide: UtxoContentScanner, useValue: new UtxoContentScanner(FUNDING_TEST_CONFIG) },
      { provide: WalletService, useValue: wallets },
      { provide: walletHistory, useValue: await historyWith(mint) },
    ],
  }).compileComponents();
  const page = TestBed.createComponent(OpenSendsNotice);
  const form = TestBed.createComponent(Mint);
  form.detectChanges();
  wallets.connectedWalletSubject.next(testWallet());
  await walletRead(form);
  expect(await offeredCoins(form, form.componentInstance.pickerUtxos)).toEqual([outpointKey(free)]);
  await page.whenStable();
  expect((page.nativeElement as HTMLElement).querySelector<HTMLElement>('[data-testid="open-send-link"]')?.title).toBe(mint.tx.txid);
  form.destroy();
  page.destroy();
});
