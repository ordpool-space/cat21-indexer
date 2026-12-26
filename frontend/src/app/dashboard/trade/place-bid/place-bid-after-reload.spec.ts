/**
 * @test-kind unit
 * Real:   the Place a bid page with the orchestrator and the wallet history it wires itself
 * Faked:  fetch (testing/funding-fetch.fixtures), WalletService (WalletServiceStub), localStorage's content: a signed mint kept before the page was loaded
 * Proves: a coin that a mint spent before the reload is not offered again although the server still lists it
 */
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, expect, it } from '@jest/globals';
import { Cat21CreateBidOrchestrator, Cat21Service, Network, outpointKey, parseCatId, UtxoContentScanner, WalletService } from 'ordpool-sdk';
import { cleanOutputFixture } from 'ordpool-sdk/testing';

import { bitcoinNetwork, cat21Config } from '../../../shared/sdk-tokens';
import { walletHistory } from '../../../shared/wallet-history';
import { coinAnswers, FUNDING_TEST_CONFIG, FUNDING_TEST_SERVICE_CONFIG, FundingFetch, installFundingFetch } from '../../../testing/funding-fetch.fixtures';
import { historyWith, keptMint, offeredCoins, walletRead } from '../../../testing/kept-mint';
import { fundingCoin, TEST_ORDINALS_SCRIPT, TEST_PAYMENT_ADDRESS, testWallet, txidOfThisTest } from '../../../testing/test-wallet.fixtures';
import { WalletServiceStub } from '../../../testing/wallet.fixtures';
import { PlaceBid } from './place-bid';

let io: FundingFetch | null = null;
afterEach(() => io?.restore());

it('the coin of the kept mint is gone from the list', async () => {
  const [spent, free] = [fundingCoin(30_000, 0x91), fundingCoin(60_000, 0x92)];
  const mint = keptMint(spent);
  io = installFundingFetch();
  io.setUtxos(TEST_PAYMENT_ADDRESS, [spent, free]);
  for (const coin of [spent, free]) io.setOutput(outpointKey(coin), cleanOutputFixture());
  const wallets = new WalletServiceStub();
  await TestBed.configureTestingModule({
    imports: [PlaceBid],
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
  const form = TestBed.createComponent(PlaceBid);
  form.detectChanges();
  wallets.connectedWalletSubject.next(testWallet());
  await walletRead(form);
  const { orch } = form.componentInstance as unknown as { orch: Cat21CreateBidOrchestrator };
  const target = { catNumber: 42, txid: txidOfThisTest(0xaa), vout: 0, value: 546, scriptPubKey: TEST_ORDINALS_SCRIPT };
  io.setCoinAnswers(coinAnswers(target, { offset: 0, cats: [{ catId: parseCatId('a'.repeat(64)), number: target.catNumber }] }));
  orch.setTargetCat(target);
  form.componentInstance.onSellerPaymentAddressChange(TEST_PAYMENT_ADDRESS);
  form.componentInstance.onPriceSatsChange('21000');
  expect(await offeredCoins(form, form.componentInstance.fundingUtxos)).toEqual([outpointKey(free)]);
  form.destroy();
});
