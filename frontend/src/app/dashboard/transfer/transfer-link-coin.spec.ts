/**
 * @test-kind unit
 * Real:   Transfer with its template, CatUtxoLookupService except getMyHoldings, Cat21TransferOrchestrator, Cat21Service and UtxoContentScanner of the SDK
 * Faked:  fetch -> installFundingFetch (coin contents); HTTP -> HttpTestingController (`/tx/<txid>`); wallet -> WalletServiceStub;
 *         getMyHoldings -> two cats of the connected wallet
 * Proves: a link chooses a cat only when its number and its coin name the same one; otherwise the form has no cat and says why,
 *         also when both cats belong to the wallet
 */
import { afterEach, describe, expect, it } from '@jest/globals';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Cat21Service, Cat21TransferOrchestrator, Network, parseCatId, UtxoContentScanner, WalletService } from 'ordpool-sdk';
import { of } from 'rxjs';

import { CatUtxoLookupService } from '../../shared/cat-utxo-lookup.service';
import { cat21OrchestratorPorts } from '../../shared/cat21-orchestrator-ports';
import { bitcoinNetwork, cat21Config } from '../../shared/sdk-tokens';
import { coinAnswers, FUNDING_TEST_CONFIG, FUNDING_TEST_SERVICE_CONFIG, FundingFetch, installFundingFetch } from '../../testing/funding-fetch.fixtures';
import { testWallet } from '../../testing/test-wallet.fixtures';
import { WalletServiceStub } from '../../testing/wallet.fixtures';
import { Transfer } from './transfer';

const FIRST = { txid: '50'.repeat(32), vout: 0, value: 546, catNumber: 50, catId: parseCatId('5a'.repeat(32)) };
const SECOND = { txid: '90'.repeat(32), vout: 0, value: 546, catNumber: 90_000, catId: parseCatId('9a'.repeat(32)) };

describe('Transfer: a link with a cat number and a coin', () => {
  let io: FundingFetch;
  let orch: Cat21TransferOrchestrator;

  afterEach(() => io.restore());

  /** The form opened by a link naming `catNumber` and the coin of SECOND, once `message` shows. */
  async function openLink(catNumber: string, message: string): Promise<ComponentFixture<Transfer>> {
    io = installFundingFetch();
    for (const cat of [FIRST, SECOND]) {
      io.setCoinAnswers(coinAnswers(cat, { offset: 0, cats: [{ catId: cat.catId, number: cat.catNumber }] }));
    }
    const cat21 = new Cat21Service(FUNDING_TEST_SERVICE_CONFIG, Network.Mainnet);
    const scanner = new UtxoContentScanner(FUNDING_TEST_CONFIG);
    orch = new Cat21TransferOrchestrator({ ...cat21OrchestratorPorts(cat21, FUNDING_TEST_CONFIG, Network.Mainnet, 'derive'), scan: scanner });
    const wallets = new WalletServiceStub();
    await TestBed.configureTestingModule({
      imports: [Transfer],
      providers: [
        provideHttpClient(), provideHttpClientTesting(), provideRouter([]),
        { provide: cat21Config, useValue: FUNDING_TEST_CONFIG },
        { provide: bitcoinNetwork, useValue: Network.Mainnet },
        { provide: Cat21Service, useValue: cat21 },
        { provide: UtxoContentScanner, useValue: scanner },
        { provide: WalletService, useValue: wallets },
        { provide: Cat21TransferOrchestrator, useValue: orch },
      ],
    }).compileComponents();
    TestBed.inject(CatUtxoLookupService).getMyHoldings = () => of([FIRST, SECOND]);
    const fixture = TestBed.createComponent(Transfer);
    for (const [name, value] of Object.entries({ catNumber, catTxid: SECOND.txid, catVout: '0' })) fixture.componentRef.setInput(name, value);
    const wallet = testWallet();
    wallets.connectedWalletSubject.next(wallet);
    const http = TestBed.inject(HttpTestingController);
    for (let turn = 0; !fixture.nativeElement.querySelector(`[data-testid="${message}"]`); turn++) {
      if (turn === 500) throw new Error(`${message} never showed`);
      fixture.detectChanges();
      for (const request of http.match((r) => r.url.endsWith(`/tx/${SECOND.txid}`))) {
        request.flush({ txid: SECOND.txid, vout: [{ value: SECOND.value, scriptpubkey_address: wallet.ordinalsAddress }] });
      }
      await new Promise((resolve) => setTimeout(resolve));
    }
    return fixture;
  }

  it.each([
    ['the number of another cat of the wallet', '50', 'transfer-cat-url-other-cat'],
    ['a number that cannot be read', '50x', 'transfer-link-unreadable'],
  ])('with %s chooses no cat and says so', async (_case, catNumber, message) => {
    const fixture = await openLink(catNumber, message);
    expect(orch.getSnapshot().catUtxo).toBeNull();
    expect(fixture.nativeElement.querySelector('[data-testid="transfer-cat-from-url"]')).toBeNull();
  });

  it('with the number of the cat on that coin chooses it', async () => {
    await openLink('90000', 'transfer-cat-from-url');
    expect(orch.getSnapshot().catUtxo).toMatchObject({ txid: SECOND.txid, vout: 0 });
  });
});
