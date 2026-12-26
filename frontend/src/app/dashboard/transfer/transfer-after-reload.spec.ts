/**
 * @test-kind unit
 * Real:   the Transfer page with the orchestrator, the wallet history and the open sends it wires itself
 * Faked:  fetch (testing/funding-fetch.fixtures), WalletService (WalletServiceStub), localStorage's content: a signed mint kept before the page was loaded
 * Proves: a coin that a mint spent before the reload is not offered again although the server still lists it, and the
 *         page says that the mint may still be on its way
 */
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, expect, it } from '@jest/globals';
import { Cat21Service, Cat21TransferOrchestrator, Network, outpointKey, parseCatId, UtxoContentScanner, WalletService } from 'ordpool-sdk';
import { cleanOutputFixture } from 'ordpool-sdk/testing';

import { OpenSendsNotice } from '../../shared/open-sends/open-sends-notice';
import { bitcoinNetwork, cat21Config } from '../../shared/sdk-tokens';
import { walletHistory } from '../../shared/wallet-history';
import { coinAnswers, FUNDING_TEST_CONFIG, FUNDING_TEST_SERVICE_CONFIG, FundingFetch, installFundingFetch } from '../../testing/funding-fetch.fixtures';
import { historyWith, keptMint, offeredCoins, walletRead } from '../../testing/kept-mint';
import { fundingCoin, TEST_ORDINALS_ADDRESS, TEST_PAYMENT_ADDRESS, testWallet, txidOfThisTest } from '../../testing/test-wallet.fixtures';
import { WalletServiceStub } from '../../testing/wallet.fixtures';
import { environment } from '../../../environments/environment';
import { Transfer } from './transfer';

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
    imports: [Transfer],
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
  const form = TestBed.createComponent(Transfer);
  form.detectChanges();
  wallets.connectedWalletSubject.next(testWallet());
  form.detectChanges();
  TestBed.inject(HttpTestingController).expectOne(`${environment.ordExplorer}/address/${TEST_ORDINALS_ADDRESS}`)
    .flush({ outputs: [], cats: [], cat_numbers: [], sat_balance: 0 });
  await walletRead(form);
  const { orch } = form.componentInstance as unknown as { orch: Cat21TransferOrchestrator };
  const cat = { catNumber: 7, catId: parseCatId('a'.repeat(64)), txid: txidOfThisTest(0xc7), vout: 0, value: 546 };
  io.setCoinAnswers(coinAnswers(cat, { offset: 0, cats: [{ catId: cat.catId, number: cat.catNumber }] }));
  orch.setCatUtxo(cat);
  form.componentInstance.onRecipientChange(TEST_ORDINALS_ADDRESS);
  expect(await offeredCoins(form, form.componentInstance.fundingUtxos)).toEqual([outpointKey(free)]);
  await page.whenStable();
  expect((page.nativeElement as HTMLElement).querySelector<HTMLElement>('[data-testid="open-send-link"]')?.title).toBe(mint.tx.txid);
  form.destroy();
  page.destroy();
});
