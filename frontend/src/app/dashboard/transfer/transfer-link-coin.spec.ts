/**
 * @test-kind unit
 * Real:   Transfer with its template, CatUtxoLookupService except getMyHoldings, Cat21TransferOrchestrator, Cat21Service and UtxoContentScanner of the SDK
 * Faked:  fetch -> installFundingFetch (coin contents); HTTP -> HttpTestingController (`/tx/<txid>`, and `/api/cat/<n>` with the two fields of CatDto the page reads); wallet -> WalletServiceStub;
 *         getMyHoldings -> two cats of the connected wallet
 * Proves: the number in a link names the cat to send, by the indexer's answer, with or without a coin beside it; cat 0 is a cat;
 *         a link chooses nothing and says why when it names no number, a number no cat has, a number the indexer does not answer,
 *         or a coin that does not carry that cat, also when both cats belong to the wallet
 */
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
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
import { memoryHistory, quietOpenSends } from '../../testing/orchestrator-ports.fixtures';

const GENESIS = { txid: '10'.repeat(32), vout: 0, value: 546, catNumber: 0, catId: parseCatId('1a'.repeat(32)) };
const FIRST = { txid: '50'.repeat(32), vout: 0, value: 546, catNumber: 50, catId: parseCatId('5a'.repeat(32)) };
const SECOND = { txid: '90'.repeat(32), vout: 0, value: 546, catNumber: 90_000, catId: parseCatId('9a'.repeat(32)) };

type LinkParams = { catNumber?: string; catTxid?: string; catVout?: string };
const COIN_OF_SECOND = { catTxid: SECOND.txid, catVout: '0' };

describe('Transfer: the cat a link names', () => {
  let io: FundingFetch;
  let orch: Cat21TransferOrchestrator;
  let fixture: ComponentFixture<Transfer>;
  /** What the indexer answers for a number instead of the cat that has it. */
  let numberAnswers: Map<number, number>;
  /** Which cat the indexer says has a number, where that is not the cat of the wallet with this number. */
  let numberNames: Map<number, string>;
  let numbersAsked: number[];

  beforeEach(() => { numberAnswers = new Map(); numberNames = new Map(); numbersAsked = []; });
  afterEach(() => io.restore());

  const q = (testid: string) => fixture.nativeElement.querySelector(`[data-testid="${testid}"]`) as HTMLElement | null;
  const said = (testid: string) => q(testid)?.textContent?.replace(/\s+/g, ' ').trim() ?? null;
  const picked = () => (q('transfer-cat-picker') as HTMLSelectElement | null)?.value ?? null;

  /** Renders once and answers what the page asks. */
  async function step(): Promise<void> {
    const http = TestBed.inject(HttpTestingController);
    fixture.detectChanges();
    for (const request of http.match((r) => r.url.endsWith(`/tx/${SECOND.txid}`))) {
      request.flush({ txid: SECOND.txid, vout: [{ value: SECOND.value, scriptpubkey_address: testWallet().ordinalsAddress }] });
    }
    for (const request of http.match((r) => /\/api\/cat\/\d+$/.test(r.url))) {
      const catNumber = Number(request.request.url.split('/').pop());
      numbersAsked.push(catNumber);
      const cat = [GENESIS, FIRST, SECOND].find((c) => c.catNumber === catNumber);
      const status = numberAnswers.get(catNumber) ?? (cat ? 200 : 404);
      if (status === 200) request.flush({ catNumber, txHash: numberNames.get(catNumber) ?? cat!.catId });
      else request.flush('no answer', { status, statusText: 'Error' });
    }
    await new Promise((resolve) => setTimeout(resolve));
  }

  async function until(testid: string): Promise<void> {
    for (let turn = 0; !q(testid); turn++) {
      if (turn === 500) throw new Error(`${testid} never showed`);
      await step();
    }
  }

  /** The form opened by a link with `params`, once `testid` shows. */
  async function openLink(params: LinkParams, testid: string): Promise<void> {
    io = installFundingFetch();
    for (const cat of [GENESIS, FIRST, SECOND]) {
      io.setCoinAnswers(coinAnswers(cat, { offset: 0, cats: [{ catId: cat.catId, number: cat.catNumber }] }));
    }
    const cat21 = new Cat21Service(FUNDING_TEST_SERVICE_CONFIG, Network.Mainnet);
    const scanner = new UtxoContentScanner(FUNDING_TEST_CONFIG);
    orch = new Cat21TransferOrchestrator({ ...cat21OrchestratorPorts(cat21, FUNDING_TEST_CONFIG, Network.Mainnet, 'derive'), history: memoryHistory(), openSends: quietOpenSends(), scan: scanner });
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
    TestBed.inject(CatUtxoLookupService).getMyHoldings = () => of([GENESIS, FIRST, SECOND]);
    fixture = TestBed.createComponent(Transfer);
    for (const [name, value] of Object.entries(params)) fixture.componentRef.setInput(name, value);
    wallets.connectedWalletSubject.next(testWallet());
    await until(testid);
  }

  it.each([
    ['the number of another cat of the wallet', '50', 'transfer-cat-url-other-cat'],
    ['a number that cannot be read', '50x', 'transfer-link-unreadable'],
    ['a number no cat has', '999999', 'transfer-link-cat-unknown'],
  ])('a coin with %s chooses no cat and says so', async (_case, catNumber, message) => {
    await openLink({ catNumber, ...COIN_OF_SECOND }, message);
    expect(orch.getSnapshot().catUtxo).toBeNull();
    expect(q('transfer-cat-from-url')).toBeNull();
  });

  it('a coin with the number of the cat on it chooses that cat', async () => {
    await openLink({ catNumber: '90000', ...COIN_OF_SECOND }, 'transfer-cat-from-url');
    expect(orch.getSnapshot().catUtxo).toMatchObject({ txid: SECOND.txid, vout: 0, catNumber: 90_000, catId: SECOND.catId });
    expect(q('transfer-cat-image')?.getAttribute('src')).toMatch(/\/cat\/90000\/image\.svg$/);
  });

  it('a coin without a number chooses nothing, asks for nothing and offers the own cats', async () => {
    await openLink(COIN_OF_SECOND, 'transfer-cat-picker');
    expect(said('transfer-link-without-number')).toBe('This link does not say which cat to send. Choose one of your cats.');
    expect([picked(), orch.getSnapshot().catUtxo, numbersAsked]).toEqual(['', null, []]);

    await step();
    expect(said('transfer-cta')).toBe('Send cat');

    const picker = q('transfer-cat-picker') as HTMLSelectElement;
    picker.value = FIRST.catId;
    picker.dispatchEvent(new Event('change'));
    await until('transfer-cat-detail');
    expect(orch.getSnapshot().catUtxo).toMatchObject({ txid: FIRST.txid, catNumber: 50, catId: FIRST.catId });
  });

  it.each([['cat 0', '0', GENESIS], ['another cat', '50', FIRST]])('a number alone, %s, chooses that cat among the own ones and shows it', async (_case, catNumber, cat) => {
    await openLink({ catNumber }, 'transfer-cat-detail');
    expect(picked()).toBe(cat.catId);
    expect(orch.getSnapshot().catUtxo).toMatchObject({ txid: cat.txid, catNumber: cat.catNumber, catId: cat.catId });
    expect(said('transfer-cat-detail')).toMatch(new RegExp(`^Cat #${catNumber} is at `));
    expect(q('transfer-cat-image')?.getAttribute('src')).toMatch(new RegExp(`/cat/${catNumber}/image\\.svg$`));
  });

  it('a number alone chooses nothing when the indexer names another cat for it than the wallet list', async () => {
    numberNames.set(50, 'f0'.repeat(32));
    await openLink({ catNumber: '50' }, 'transfer-cat-picker');
    for (let turn = 0; turn < 20; turn++) await step();
    expect([numbersAsked, picked(), orch.getSnapshot().catUtxo, said('transfer-cta')]).toEqual([[50], '', null, 'Send cat']);
  });

  it('a number alone that no cat has chooses nothing, never cat 0, and offers the own cats', async () => {
    await openLink({ catNumber: '999999' }, 'transfer-link-cat-unknown');
    expect(said('transfer-link-cat-unknown')).toBe('This link says Cat #999999, but there is no such cat.');
    await until('transfer-cat-picker');
    expect([picked(), orch.getSnapshot().catUtxo]).toEqual(['', null]);
  });

  it.each([['alone', {}, 'transfer-cat-detail'], ['with a coin', COIN_OF_SECOND, 'transfer-cat-from-url']])('a number %s the indexer does not answer chooses nothing; a second try chooses the cat', async (_case, coin, shown) => {
    numberAnswers.set(90_000, 503);
    await openLink({ catNumber: '90000', ...coin }, 'transfer-link-cat-failed');
    expect(said('transfer-link-cat-failed')).toBe('We could not look up Cat #90000 just now. Try again');
    expect(orch.getSnapshot().catUtxo).toBeNull();

    numberAnswers.clear();
    q('transfer-link-cat-retry')!.click();
    await until(shown);
    expect(q('transfer-link-cat-failed')).toBeNull();
    expect(orch.getSnapshot().catUtxo).toMatchObject({ txid: SECOND.txid, catId: SECOND.catId });
    expect(numbersAsked).toEqual([90_000, 90_000]);
  });
});
