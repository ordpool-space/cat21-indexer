/**
 * @test-kind unit
 * Real:   AcceptBid component with its real template and children (CatSatAssets, CostLine, OrdAddressNotice); the SDK
 *         Cat21AcceptBidOrchestrator (validates for real); bid PSBTs built and buyer-signed by the SDK's buildSignedTestBid
 *         (ordpool-sdk/testing)
 * Faked:  the orchestrator's catUtxoContent port -> the cat coin's content in `inspectCatUtxoViaOrd`'s answer shape, or a
 *         rejected read (ord unreachable)
 *         WalletService -> WalletServiceStub (testing/wallet.fixtures)
 *         CatUtxoLookupService -> the seller's holdings (hand-written; a sibling module)
 *         ActivatedRoute -> hand-written query params; HttpClient -> HttpTestingController
 * Proves: on the seller's coin the page renders the verdict above the button: a plain cat coin leaves the button enabled
 *         with no refusal; a coin carrying something away from the cat's sat shows the SDK's refusal naming it and
 *         disables the button; a coin whose content cannot be read shows why and disables the button. Every refusal
 *         and warning stands before the button in the document.
 */
import { jest, describe, it, expect, afterEach, beforeEach } from '@jest/globals';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { defer, map, of } from 'rxjs';

import { Cat21Holding, Cat21Service, UtxoContentScanner, BROADCAST_OUTCOME_UNKNOWN_LEAD, KnownOrdinalWalletType, BroadcastOutcome, BroadcastOutcomeUnknownError,
  Cat21AcceptBidOrchestrator, CatUtxoContent, formatSatAmount, keepNumbersOnOneLine, Network, normalizeInscriptionId, parseCatId, REQUEST_LEFT_OPEN, TxChainStatus, WALLET_LEFT, WalletService } from 'ordpool-sdk';
import { buildSignedTestBid, TEST_BID_BUYER_ORDINALS_ADDRESS, TEST_BID_BUYER_PAYMENT_ADDRESS, type TestBidOptions } from 'ordpool-sdk/testing';

import { PriceService } from '../../../shared/price.service';
import { bitcoinNetwork, cat21Config } from '../../../shared/sdk-tokens';
import { txStatus } from '../../../shared/tx-status';
import { AcceptBid } from './accept-bid';
import { CatUtxoLookupService } from '../../../shared/cat-utxo-lookup.service';
import { ASKED_TEXT, AskedPage, expectDeclinedThenSigned, expectNoSecondRequest, expectNotConnected, expectOnlyTheNewSignatureCounts, expectWaitingBefore, expectWalletLeft, silentWallet, WALLET_GONE_ORDERS } from '../../../testing/silent-wallet';
import { oneCatUtxo, quietOpenSends } from '../../../testing/orchestrator-ports.fixtures';
import { inscriptionIds, openCounts, shownCounts } from '../../../testing/counted-assets';
import { WalletServiceStub } from '../../../testing/wallet.fixtures';
import { TEST_ORDINALS_SCRIPT, TEST_PAYMENT_ADDRESS, CAT21_WALLET_NOT_CONNECTED, CAT21_WALLET_USER_REJECTION, installFakeCat21Provider, testWallet, txidOfHex } from '../../../testing/test-wallet.fixtures';
import { openSends } from '../../../shared/open-sends/open-sends.service';
import { TOO_LONG_CHAIN, WAIT_FOR_ONE } from '../../../testing/refusals';
import { expectNoteOutlivesForm } from '../../../testing/open-sends-note';

// Each test has coins of its own, the seller's and the buyer's: the SDK remembers for the whole file which ones were sent.
let coins = 0;
let CAT: { txid: string; vout: number; value: number };
let HOLDING: Cat21Holding;
beforeEach(() => {
  CAT = { txid: (++coins).toString(16).padStart(64, 'b'), vout: 1, value: 546 };
  HOLDING = { txid: CAT.txid, vout: CAT.vout, value: CAT.value, catNumber: 42, catId: parseCatId('c0'.repeat(32)) };
});
const INSCRIPTION = `${'c'.repeat(64)}i0`;

/** The cat on the coin's first sat and an inscription on its second: ord would move both, cat21.space refuses. */
const inscriptionOnAnotherSat = (outpoint: string): CatUtxoContent => ({
  indexed: true,
  spent: false,
  valueSats: 546,
  assets: [
    { kind: 'cat', catId: parseCatId('c0'.repeat(32)), number: 42, satpoint: `${outpoint}:0`, sat: 1_000_000 },
    { kind: 'inscription', inscriptionId: normalizeInscriptionId(INSCRIPTION), number: 7, satpoint: `${outpoint}:1`, sat: 1_000_001 },
  ],
  runeNames: [],
  rareSats: [],
  moreRareSats: false,
});

async function seller(read: (outpoint: string) => Promise<CatUtxoContent>, known: TxChainStatus = 'missing', builtBy: 'spec' | 'page' = 'spec') {
  const broadcast = jest.fn(async (signedTxHex: string): Promise<BroadcastOutcome> => ({ txid: txidOfHex(signedTxHex), channel: 'mempool' }));
  const sends = quietOpenSends();
  const orchestrator = new Cat21AcceptBidOrchestrator({
    openSends: sends,
    broadcast,
    txStatus: async () => 'missing',
    network: Network.Mainnet,
    catUtxoContent: { inspectCatUtxo: read },
  });
  const wallets = new WalletServiceStub();
  await TestBed.configureTestingModule({
    imports: [AcceptBid],
    providers: [
      provideHttpClient(),
      provideHttpClientTesting(),
      provideRouter([]),
      ...(builtBy === 'spec' ? [{ provide: Cat21AcceptBidOrchestrator, useValue: orchestrator }] : [
        { provide: Cat21Service, useValue: { postTransaction: (hex: string) => defer(() => broadcast(hex)).pipe(map(({ txid }) => txid)) } },
        { provide: UtxoContentScanner, useValue: { inspectCatUtxo: read } },
        { provide: bitcoinNetwork, useValue: Network.Mainnet },
      ]),
      { provide: openSends, useValue: sends },
      { provide: WalletService, useValue: wallets },
      { provide: PriceService, useValue: { getBtcUsd: () => of(100_000) } },
      { provide: CatUtxoLookupService, useValue: { getMyHoldings: () => of([{ ...HOLDING }]), getTargetByNumber: () => of(null) } },
      { provide: ActivatedRoute, useValue: { snapshot: { queryParams: { catTxid: CAT.txid, catVout: String(CAT.vout) } } } },
      { provide: txStatus, useValue: async () => known },
      { provide: cat21Config, useValue: { ordApiUrl: 'http://test-ord/', cat21OrdApiUrl: 'http://test-cat21-ord/' } },
    ],
  }).compileComponents();
  const fixture = TestBed.createComponent(AcceptBid);
  fixture.componentRef.instance.ngOnInit();
  fixture.detectChanges();
  wallets.connectedWalletSubject.next(testWallet());
  const settle = async () => {
    for (let i = 0; i < 10; i++) {
      fixture.detectChanges();
      await new Promise((r) => setTimeout(r, 0));
    }
    fixture.detectChanges();
  };
  await settle();
  const bid = bidFor();
  fixture.componentInstance.onPasteChange(bid);
  await settle();
  const el: HTMLElement = fixture.nativeElement;
  const cta = () => el.querySelector('button[data-testid="accept-bid-sign-cta"]') as HTMLButtonElement;
  const q = (id: string) => el.querySelector(`[data-testid="${id}"]`);
  return { el, cta, q, fixture, component: fixture.componentInstance, orchestrator, settle, bid, broadcast, wallets };
}

/** A signed bid of 21,000 sats for the test's cat coin. */
function bidFor(over: Partial<TestBidOptions> = {}): string {
  return buildSignedTestBid({
    sellerUtxo: CAT, sellerOrdinalsScript: TEST_ORDINALS_SCRIPT, priceSats: 21_000, sellerPaymentAddress: TEST_PAYMENT_ADDRESS,
    buyerFunding: [{ txid: coins.toString(16).padStart(64, 'e'), vout: 0, value: 71_546 }], ...over,
  }).base64;
}

/** True when `a` comes before `b` in the document. */
const before = (a: Element | null, b: Element | null): boolean =>
  !!a && !!b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

describe('AcceptBid: the lowest price', () => {
  it('shows its dollar value under the field while it is typed, and none for what is no amount', async () => {
    const { q, component, fixture } = await seller(async (outpoint) => oneCatUtxo(outpoint, HOLDING.catNumber));
    const typed = (text: string) => { component.onFloorPriceChange(text); fixture.detectChanges(); return q('typed-sats-usd')?.textContent ?? null; };
    expect([typed('21000'), typed('210000'), typed('21,000'), typed('')]).toEqual(['$21.00', '$210.00', null, null]);
  });
});

describe('AcceptBid: the seller\'s coin, as the page renders it', () => {

  it('a plain cat coin: no refusal, the button names the price and is enabled', async () => {
    const { cta, q } = await seller(async (o) => oneCatUtxo(o, HOLDING.catNumber));
    expect(q('accept-bid-error')).toBeNull();
    expect(q('accept-bid-invalid')).toBeNull();
    expect(cta().disabled).toBe(false);
    expect(cta().textContent?.replace(/[ \t\n]+/g, ' ').trim()).toBe(`Accept for ${formatSatAmount(21_000)}`);
  });

  it('names no price until the coin is read, neither above the button nor on it', async () => {
    let answer!: (content: CatUtxoContent) => void;
    const { cta, q, settle, component } = await seller((o) => new Promise((resolve) => { answer = () => resolve(oneCatUtxo(o, HOLDING.catNumber)); }));
    expect(component.state()).toBe('parsed');
    expect(q('accept-bid-reading-coin')?.textContent?.trim()).toBe('Checking this coin for assets…');
    expect(q('cost-total')).toBeNull();
    expect(cta().textContent?.trim()).toBe('Accept bid');
    expect(cta().disabled).toBe(true);
    answer(oneCatUtxo('', 0));
    await settle();
    expect(q('accept-bid-reading-coin')).toBeNull();
    expect(q('cost-total')).not.toBeNull();
    expect(cta().disabled).toBe(false);
  });

  it('a bid that states another value for the coin: the SDK\'s sentence once, no price, above a disabled button', async () => {
    const { el, cta, q, orchestrator } = await seller(async (o) => oneCatUtxo(o, HOLDING.catNumber, 600));
    const said = orchestrator.getSnapshot();
    expect([said.state, said.failureCode]).toEqual(['invalid', 'bid-value-differs']);
    expect(q('accept-bid-invalid')?.textContent?.trim()).toBe('This bid states a wrong value for your coin, so nothing was signed.');
    expect(el.textContent!.split(said.userMessage!)).toHaveLength(2);
    expect(q('accept-bid-error')).toBeNull();
    expect(q('cost-total')).toBeNull();
    expect(cta().textContent?.trim()).toBe('Accept bid');
    expect(cta().disabled).toBe(true);
    expect(before(q('accept-bid-invalid'), cta())).toBe(true);
  });

  it('a coin that does not carry the chosen cat: the page says so, above a disabled button', async () => {
    const { cta, q } = await seller(async (o) => oneCatUtxo(o, 43));
    const said = q('accept-bid-cat-not-on-coin');
    expect(said?.textContent?.replace(/\u00a0/g, ' ').trim()).toBe('Cat #42 is not on this coin. Reload the page and choose your cat again.');
    expect(cta().disabled).toBe(true);
    expect(before(said, cta())).toBe(true);
  });

  it('a coin carrying an inscription away from the cat\'s sat: the refusal names it, above a disabled button', async () => {
    const { cta, q } = await seller(async (o) => inscriptionOnAnotherSat(o));
    const refusal = q('accept-bid-error');
    expect(refusal?.textContent?.trim()).toBe(keepNumbersOnOneLine(`Inscription cccccccc…cccccci0 does not sit on the first sat of this coin. A coin like this cannot be traded for now.`));
    expect(cta().disabled).toBe(true);
    expect(cta().textContent?.trim()).toBe("Can't accept this coin");
    expect(before(refusal, cta())).toBe(true);
  });

  it('a refusal that counts twelve inscriptions lists each of them beside the sentence', async () => {
    const { fixture, q, orchestrator } = await seller(async (o) => ({
      ...oneCatUtxo(o, HOLDING.catNumber),
      assets: [...oneCatUtxo(o, HOLDING.catNumber).assets, ...inscriptionIds(12).map((inscriptionId) => ({ kind: 'inscription' as const, inscriptionId, number: 7, satpoint: `${o}:100`, sat: 1_000_100 }))],
    }));
    expect(orchestrator.getSnapshot().acceptRefusal).not.toBeNull();
    const [list] = openCounts(q('accept-bid-error-counts'), () => fixture.detectChanges());
    expect(q('accept-bid-error')?.textContent).toContain(list.label);
    expect(list.items.map((i) => i.title)).toEqual(inscriptionIds(12));
  });

  it('a coin whose content cannot be read: the page says so, above a disabled button', async () => {
    const { cta, q } = await seller(async () => { throw new Error('ord unreachable'); });
    const reason = q('accept-bid-error');
    expect(reason?.textContent?.trim()).toBe('This coin could not be read, so it cannot be moved safely. Try again.');
    expect(cta().disabled).toBe(true);
    expect(cta().textContent?.trim()).toBe("Can't accept this coin");
    expect(before(reason, cta())).toBe(true);
  });
});

/**
 * Seam to the SDK's spent-coin refusal (`outpoint-spent`): the SDK proves it
 * refuses, this proves the page says it, above a button that is off, and that
 * a coin spent after the bid was read never reaches the wallet.
 */
describe('AcceptBid: a coin already spent', () => {
  const SPENT = 'The coin this bid asks for has already been spent, so the bid cannot be accepted.';
  let provider: ReturnType<typeof installFakeCat21Provider> | null = null;
  afterEach(() => { provider?.restore(); provider = null; });

  it('the SDK\'s sentence above a disabled button that names no price', async () => {
    const { cta, q } = await seller(async (o) => ({ ...oneCatUtxo(o, HOLDING.catNumber), spent: true }));
    const refusal = q('accept-bid-error');
    expect(refusal?.textContent?.trim()).toBe(SPENT);
    expect(cta().disabled).toBe(true);
    expect(cta().textContent?.trim()).toBe("Can't accept this coin");
    expect(before(refusal, cta())).toBe(true);
  });

  it('spent between the preview and the click: the sentence, and the wallet is never asked', async () => {
    provider = installFakeCat21Provider();
    let spent = false;
    const { cta, q, settle, component, broadcast } = await seller(async (o) => ({ ...oneCatUtxo(o, HOLDING.catNumber), spent }));
    expect(cta().disabled).toBe(false);
    spent = true;
    await component.onAcceptClick();
    await settle();
    expect(q('accept-bid-error')?.textContent?.trim()).toBe(SPENT);
    expect(cta().disabled).toBe(true);
    expect(cta().textContent?.trim()).toBe("Can't accept this coin");
    expect(provider.requests).toHaveLength(0);
    expect(broadcast).not.toHaveBeenCalled();
  });
});

describe('AcceptBid: a second sale without loading the page again', () => {
  let provider: ReturnType<typeof installFakeCat21Provider> | null = null;
  afterEach(() => { provider?.restore(); provider = null; });

  it('the coin of the first sale is not sold again, although the indexes still call it free', async () => {
    provider = installFakeCat21Provider();
    const m = await seller(async (o) => oneCatUtxo(o, HOLDING.catNumber));
    m.cta().click();
    await m.settle();
    expect(m.q('accept-bid-success')).not.toBeNull();
    expect(m.broadcast).toHaveBeenCalledTimes(1);

    (m.q('accept-bid-another-cta') as HTMLButtonElement).click();
    await m.settle();
    // Another buyer's bid for the same coin.
    m.component.onPasteChange(bidFor({ buyerFunding: [{ txid: coins.toString(16).padStart(64, 'd'), vout: 0, value: 71_546 }] }));
    await m.settle();
    m.cta().click();
    await m.settle();
    expect(m.q('accept-bid-error')?.textContent?.trim()).toBe('The coin this bid asks for has already been spent, so the bid cannot be accepted.');
    expect(provider.requests).toHaveLength(1);
    expect(m.broadcast).toHaveBeenCalledTimes(1);
  });
});

/** The SDK's sentence once what leaves is no longer what was confirmed. */
const CHANGED_AFTER_CONFIRMING = 'What goes along with this transaction changed after you confirmed it.';

/** A cat coin that also holds runes: selling it needs the seller's tick. */
const withRunes = (amount: string) => (outpoint: string): CatUtxoContent => ({
  indexed: true,
  spent: false,
  valueSats: 546,
  assets: [{ kind: 'cat', catId: parseCatId('c0'.repeat(32)), number: 42, satpoint: `${outpoint}:0`, sat: 1_000_000 }],
  runeNames: ['UNCOMMON•GOODS'],
  runeBalances: { 'UNCOMMON•GOODS': { amount, divisibility: 0, symbol: '⧉' } },
  rareSats: [],
  moreRareSats: false,
});

/**
 * A coin that carries runes beside the cat: the SDK does not refuse it, it
 * asks the seller to confirm by name what leaves (SDK consumer note 10). One
 * checkbox, never ticked by default, its label the request's statements word
 * for word; the button waits for the tick; a changed request starts unticked.
 */
describe('AcceptBid: runes on the cat coin are confirmed with a checkbox, not refused', () => {
  let provider: ReturnType<typeof installFakeCat21Provider> | null = null;
  afterEach(() => { provider?.restore(); provider = null; });

  const box = (q: (id: string) => Element | null) => q('accept-bid-consent-box') as HTMLInputElement | null;
  const statements = (el: HTMLElement) => [...el.querySelectorAll('[data-testid="accept-bid-consent-statement"]')].map((n) => n.textContent);

  it('shows the SDK\'s statements beside an unticked box, above a disabled button', async () => {
    const { el, cta, q, orchestrator } = await seller(async (o) => withRunes('1')(o));
    const request = orchestrator.getSnapshot().assetConsentRequest;
    expect(request?.statements.length).toBeGreaterThan(0);
    expect(statements(el)).toEqual(request?.statements);
    expect(box(q)?.checked).toBe(false);
    expect(cta().disabled).toBe(true);
    expect(cta().textContent?.trim()).not.toBe("Can't accept this coin");
    expect(before(q('accept-bid-consent'), cta())).toBe(true);
  });

  it('a tick frees the button and the accept reaches the wallet; untick locks it again', async () => {
    provider = installFakeCat21Provider();
    const { cta, q, settle, component } = await seller(async (o) => withRunes('1')(o));
    box(q)?.click();
    await settle();
    expect(component.consent.checked()).toBe(true);
    expect(cta().disabled).toBe(false);

    box(q)?.click();
    await settle();
    expect(cta().disabled).toBe(true);

    box(q)?.click();
    await settle();
    await component.onAcceptClick();
    await settle();
    expect(provider.requests.map((r) => r.signAtIndex)).toEqual([[0]]);
  });

  it('a request with a new token starts unticked: the tick does not carry over', async () => {
    let reads = 0;
    const { cta, q, settle, component, orchestrator } = await seller(async (o) => withRunes(reads++ === 0 ? '1' : '2')(o));
    const first = orchestrator.getSnapshot().assetConsentRequest?.token;
    box(q)?.click();
    await settle();
    expect(cta().disabled).toBe(false);

    // The SDK checks the bid again for another lowest price, and reads the coin again with it.
    component.onFloorPriceChange('1000');
    await settle();
    const second = orchestrator.getSnapshot().assetConsentRequest?.token;
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
    expect(box(q)?.checked).toBe(false);
    expect(cta().disabled).toBe(true);
    // The SDK says the confirmation is out of date (consentStale), in its words, above the box.
    expect(q('accept-bid-consent-stale')?.textContent?.trim()).toBe(
      'What goes along with this transaction changed after you confirmed it. Read the list below again and confirm what goes along.',
    );
    expect(before(q('accept-bid-consent-stale'), q('accept-bid-consent'))).toBe(true);
    expect(q('accept-bid-consent-stale')?.getAttribute('role')).toBe('status');
  });

  /**
   * Seam with the SDK: the click reads the coin again, and what it carries is not what was confirmed. The refusal says so
   * in two fields of the snapshot (`userMessage`, `consentStale`); the page shows the sentence once, and a new tick goes on.
   */
  it.each<[string, (outpoint: string) => CatUtxoContent]>([
    ['another rune amount', withRunes('2')],
    ['an inscription beside the runes', (o) => ({
      ...withRunes('1')(o),
      assets: [...withRunes('1')(o).assets, { kind: 'inscription', inscriptionId: normalizeInscriptionId(INSCRIPTION), number: 7, satpoint: `${o}:0`, sat: 1_000_000 }],
    })],
  ])('the coin changes between tick and click (%s): the sentence once, the new list unticked, and a new tick accepts', async (_what, changed) => {
    provider = installFakeCat21Provider();
    let now: (outpoint: string) => CatUtxoContent = withRunes('1');
    const { el, cta, q, settle, component, orchestrator } = await seller(async (o) => now(o));
    const first = statements(el);
    box(q)?.click();
    await settle();
    expect(cta().disabled).toBe(false);

    now = changed;
    cta().click();
    await settle();
    expect(provider.requests).toEqual([]);
    expect(el.textContent!.split(CHANGED_AFTER_CONFIRMING)).toHaveLength(2);
    expect(before(q('accept-bid-consent-stale'), q('accept-bid-consent'))).toBe(true);
    expect(statements(el)).toEqual(orchestrator.getSnapshot().assetConsentRequest?.statements);
    expect(statements(el)).not.toEqual(first);
    expect(box(q)?.checked).toBe(false);
    expect(cta().disabled).toBe(true);
    expect(cta().textContent?.trim()).toBe('Accept bid');

    box(q)?.click();
    await settle();
    expect(el.textContent).not.toContain(CHANGED_AFTER_CONFIRMING);
    expect(component.consent.checked()).toBe(true);
    expect(cta().disabled).toBe(false);
    cta().click();
    await settle();
    expect(provider.requests.map((r) => r.signAtIndex)).toEqual([[0]]);
  });

  it('the coin first carries something at the click: the SDK\'s sentence once, a box to go on, and no "Can\'t accept"', async () => {
    provider = installFakeCat21Provider();
    let now: (outpoint: string) => CatUtxoContent = (o) => ({ ...withRunes('1')(o), runeNames: [], runeBalances: {} });
    const { el, cta, q, settle, orchestrator } = await seller(async (o) => now(o));
    expect(box(q)).toBeNull();
    expect(cta().disabled).toBe(false);
    now = withRunes('1');
    cta().click();
    await settle();
    expect(provider.requests).toEqual([]);
    const said = orchestrator.getSnapshot().userMessage!;
    expect(q('accept-bid-error')?.textContent?.trim()).toBe(said);
    expect(el.textContent!.split(said)).toHaveLength(2);
    expect(q('accept-bid-consent-stale')).toBeNull();
    expect(box(q)?.checked).toBe(false);
    expect(cta().disabled).toBe(true);
    expect(cta().textContent?.trim()).toBe('Accept bid');
    box(q)?.click();
    await settle();
    expect(cta().disabled).toBe(false);
    cta().click();
    await settle();
    expect(provider.requests.map((r) => r.signAtIndex)).toEqual([[0]]);
  });

  it('while the coin is read again the tick stays and the button waits for the answer', async () => {
    let hold = false;
    let answer = (): void => {};
    const m = await seller((o) => new Promise((resolve) => {
      answer = () => resolve(withRunes('1')(o));
      if (!hold) answer();
    }));
    box(m.q)?.click();
    await m.settle();
    expect(m.cta().disabled).toBe(false);
    hold = true;
    m.component.onFloorPriceChange('1000');
    await m.settle();
    expect(m.component.catUtxoContent()).toBeNull();
    expect(box(m.q)?.checked).toBe(true);
    expect(m.cta().disabled).toBe(true);
    answer();
    await m.settle();
    expect(box(m.q)?.checked).toBe(true);
    expect(m.cta().disabled).toBe(false);
  });

  it('a changed request with twelve runes: the box is empty again and stands under the new list', async () => {
    const twelve = (from: number) => (outpoint: string): CatUtxoContent => {
      const names = Array.from({ length: 12 }, (_, i) => `RUNE•NUMBER•${String.fromCharCode(65 + from + i)}`);
      return { ...withRunes('1')(outpoint), runeNames: names, runeBalances: Object.fromEntries(names.map((n) => [n, { amount: '1', divisibility: 0, symbol: '⧉' }])) };
    };
    let reads = 0;
    const { fixture, q, settle, component, orchestrator } = await seller(async (o) => twelve(reads++ === 0 ? 0 : 12)(o));
    const shown = () => openCounts(q('accept-bid-consent'), () => fixture.detectChanges());
    const told = () => shownCounts(orchestrator.getSnapshot().assetConsentRequest?.statementDetails.flatMap((s) => s.counts) ?? []);
    const first = shown();
    expect(first).toEqual(told());
    expect(first[0].items).toHaveLength(12);
    box(q)?.click();
    await settle();
    component.onFloorPriceChange('1000');
    await settle();
    expect(q('accept-bid-consent-stale')).not.toBeNull();
    expect(box(q)?.checked).toBe(false);
    const second = shown();
    expect(second).toEqual(told());
    expect(second[0].items).toHaveLength(12);
    expect(second[0].items.map((i) => i.text)).not.toEqual(first[0].items.map((i) => i.text));
  });

  it.each<[string, (m: Awaited<ReturnType<typeof seller>>) => void]>([
    ['the bid pasted again', (m) => { m.component.onPasteChange(''); m.component.onPasteChange(m.bid); }],
    ['another account and back', (m) => { m.wallets.connectedWalletSubject.next(OTHER_ACCOUNT); m.fixture.detectChanges(); m.wallets.connectedWalletSubject.next(testWallet()); }],
    ['an empty form, then the same bid', (m) => { m.component.onResetClick(); m.fixture.detectChanges(); }],
  ])('%s: the same request comes back unticked, and the button waits for the tick', async (_what, leaveAndReturn) => {
    const m = await seller(async (o) => withRunes('1')(o));
    const token = m.orchestrator.getSnapshot().assetConsentRequest?.token;
    box(m.q)?.click();
    await m.settle();
    expect(m.cta().disabled).toBe(false);
    leaveAndReturn(m);
    await m.settle();
    m.component.onPasteChange(m.bid);
    await m.settle();
    expect(m.orchestrator.getSnapshot().assetConsentRequest?.token).toBe(token);
    expect(box(m.q)?.checked).toBe(false);
    expect(m.cta().disabled).toBe(true);
    box(m.q)?.click();
    await m.settle();
    expect(m.cta().disabled).toBe(false);
  });

  it('a first request, never confirmed, shows no out-of-date sentence', async () => {
    const { q } = await seller(async (o) => withRunes('1')(o));
    expect(q('accept-bid-consent')).not.toBeNull();
    expect(q('accept-bid-consent-stale')).toBeNull();
  });
});

/**
 * Seam to the SDK's read of the seller's coin: a rare sat that goes to the
 * buyer is named beside a box before the click; one that comes back with the
 * price (a bid whose output 0 is smaller than the coin) is told as
 * information, without a box.
 */
describe('AcceptBid: a rare sat on the cat coin', () => {
  let provider: ReturnType<typeof installFakeCat21Provider> | null = null;
  beforeEach(() => { provider = installFakeCat21Provider(); });
  afterEach(() => { provider?.restore(); provider = null; });

  const rareSatAt = (...offsets: number[]) => (o: string): CatUtxoContent => ({
    ...oneCatUtxo(o, HOLDING.catNumber, CAT.value),
    rareSats: offsets.map((offset, i) => ({ sat: String((51 + i) * 5_000_000_000), offset, block: 51 + i, kind: 'uncommon' as const })),
  });
  const texts = (el: HTMLElement, id: string) => [...el.querySelectorAll(`[data-testid="${id}"]`)].map((n) => n.textContent?.replace(/\u00a0/g, ' ').trim());
  /** A bid whose output 0 takes 546 sats of the coin; the rest comes back with the price. */
  const smallerCatOutput = () => bidFor({ outputs: [
    { address: TEST_BID_BUYER_ORDINALS_ADDRESS, amount: 546 },
    { address: TEST_PAYMENT_ADDRESS, amount: 21_000 + CAT.value },
    { address: TEST_BID_BUYER_PAYMENT_ADDRESS, amount: 40_000 },
  ] });

  it('goes to the buyer: named beside an unticked box, no information line, and the wallet is asked only after the tick', async () => {
    const m = await seller(async (o) => rareSatAt(100)(o));
    expect(m.orchestrator.getSnapshot().acceptRefusal?.reason).toBe('rare-sats');
    expect(texts(m.el, 'accept-bid-error')).toEqual(['This coin also carries the uncommon sat from block 51. Moving it would move it too.']);
    expect(texts(m.el, 'accept-bid-consent-statement')).toEqual([`I know that the uncommon sat from block 51 goes to the buyer (${TEST_BID_BUYER_ORDINALS_ADDRESS}).`]);
    expect(m.q('accept-bid-landing-info')).toBeNull();
    const box = m.q('accept-bid-consent-box') as HTMLInputElement;
    expect([box.checked, m.cta().disabled]).toEqual([false, true]);
    expect(before(box, m.cta())).toBe(true);
    box.click();
    await m.settle();
    expect(m.cta().disabled).toBe(false);
    m.cta().click();
    await m.settle();
    expect(provider!.requests.map((r) => r.signAtIndex)).toEqual([[0]]);
  });

  it('comes back with the price: one information line above an enabled button, no box', async () => {
    CAT.value = HOLDING.value = 10_000;
    const m = await seller(async (o) => rareSatAt(5_000)(o));
    m.component.onPasteChange(smallerCatOutput());
    await m.settle();
    expect(texts(m.el, 'accept-bid-landing-info-line')).toEqual(['The uncommon sat from block 51 is not lost: it stays yours.']);
    const info = m.q('accept-bid-landing-info');
    expect(info?.classList.contains('c21-hint')).toBe(true);
    expect(info?.closest('.c21-notice, .c21-error')).toBeNull();
    expect(before(info, m.cta())).toBe(true);
    expect(m.q('accept-bid-consent-box')).toBeNull();
    expect(m.q('accept-bid-error')).toBeNull();
    expect(m.cta().disabled).toBe(false);
  });

  it('one leaves and one comes back: the box names the first, the line the second', async () => {
    CAT.value = HOLDING.value = 10_000;
    const m = await seller(async (o) => rareSatAt(100, 5_000)(o));
    m.component.onPasteChange(smallerCatOutput());
    await m.settle();
    expect(texts(m.el, 'accept-bid-consent-statement')).toEqual([`I know that the uncommon sat from block 51 goes to the buyer (${TEST_BID_BUYER_ORDINALS_ADDRESS}).`]);
    expect(texts(m.el, 'accept-bid-landing-info-line')).toEqual(['The uncommon sat from block 52 is not lost: it stays yours.']);
    expect(before(m.q('accept-bid-landing-info'), m.q('accept-bid-consent'))).toBe(true);
    expect(m.cta().disabled).toBe(true);
  });

  it('more than the scan lists: refusal and box say "more than", and the wallet is asked only after the tick', async () => {
    const listed = Array.from({ length: 1_000 }, (_, i) => i % CAT.value);
    const m = await seller(async (o) => ({ ...rareSatAt(...listed)(o), moreRareSats: true }));
    expect(m.orchestrator.getSnapshot().acceptRefusal?.reason).toBe('rare-sats');
    expect(texts(m.el, 'accept-bid-error')).toEqual(['This coin also carries more than 1 000 rare sats. Moving it would move them too.']);
    expect(texts(m.el, 'accept-bid-consent-statement')).toEqual([`I know that this coin carries more than 1 000 rare sats, and whatever of them leaves goes to the buyer (${TEST_BID_BUYER_ORDINALS_ADDRESS}).`]);
    expect(m.q('accept-bid-landing-info')).toBeNull();
    const box = m.q('accept-bid-consent-box') as HTMLInputElement;
    expect([box.checked, m.cta().disabled]).toEqual([false, true]);
    box.click();
    await m.settle();
    m.cta().click();
    await m.settle();
    expect(provider!.requests.map((r) => r.signAtIndex)).toEqual([[0]]);
  });
});

describe('AcceptBid: a wallet that does not answer', () => {
  it('the SDK sentence stands before the button', async () => {
    const m = await seller(async (o) => oneCatUtxo(o, HOLDING.catNumber));
    const wallet = silentWallet();
    m.fixture.detectChanges();
    expectWaitingBefore(m.el, m.cta());
    await wallet.answer();
  });

  it('while the wallet is asked, the page holds and says that only the wallet can cancel', async () => {
    const m = await seller(async (o) => oneCatUtxo(o, HOLDING.catNumber));
    expect(m.component.askingWallet()).toBe(false);
    m.component['snap'].update((snap) => ({ ...snap, state: 'accepting' }));
    m.fixture.detectChanges();
    expect(m.component.askingWallet()).toBe(true);
    expect(m.el.querySelector('[data-testid="wallet-asked"]')?.textContent?.trim()).toBe(ASKED_TEXT);
  });
});

/** Another account of the same wallet: only the address the cats sit on differs. */
const OTHER_ACCOUNT = testWallet({ ordinalsAddress: TEST_PAYMENT_ADDRESS });
/** Alby signs neither side of a bid, so the page shows its notice instead of the form. */
const ALBY = testWallet({ type: KnownOrdinalWalletType.alby });

describe('AcceptBid: the wallet leaves while it is asked to sign', () => {
  let provider: ReturnType<typeof installFakeCat21Provider> | null = null;
  afterEach(() => { provider?.restore(); provider = null; });

  /** The page has asked the wallet, and the wallet keeps every request open. */
  async function askedPage() {
    provider = installFakeCat21Provider();
    const sign = provider.hold();
    const m = await seller(async (o) => oneCatUtxo(o, HOLDING.catNumber));
    m.cta().click();
    await m.settle();
    expect(provider.requests).toHaveLength(1);
    const page: AskedPage = {
      el: m.el, settle: m.settle, sign, errorId: 'accept-bid-error',
      requests: () => provider!.requests.length,
      cta: m.cta,
      refill: async () => {
        await m.settle();
        m.component.onPasteChange(m.bid);
        await m.settle();
      },
      changeWallet: (w) => m.wallets.connectedWalletSubject.next(w),
      askingWallet: () => m.component.askingWallet(),
    };
    return { m, page };
  }

  it.each([
    ['disconnected, then "Stop waiting"', null, 'stop', REQUEST_LEFT_OPEN.disconnected],
    ['disconnected, then a late signature', null, 'late signature', REQUEST_LEFT_OPEN.disconnected],
    ['switched to another account, then "Stop waiting"', OTHER_ACCOUNT, 'stop', REQUEST_LEFT_OPEN.switched],
    ['switched to a wallet that cannot do this, then "Stop waiting"', ALBY, 'stop', REQUEST_LEFT_OPEN.otherWallet],
  ] as const)('%s', async (_what, now, end, open) => {
    const { m, page } = await askedPage();
    await expectWalletLeft(page, now, end, { open, ended: WALLET_LEFT });
    expect(m.broadcast).not.toHaveBeenCalled();
  });

  it.each(WALLET_GONE_ORDERS)('the wallet does not know this site any more, the page hears it %s: the sentence stands without a wallet', async (heard) => {
    const { m, page } = await askedPage();
    await expectNotConnected(page, () => provider!.refuseHeld(CAT21_WALLET_NOT_CONNECTED), heard, testWallet());
    expect(m.broadcast).not.toHaveBeenCalled();
  });

  it.each([['the same wallet', testWallet()], ['another account', OTHER_ACCOUNT]])('%s connected again while the request is open: no second request', async (_who, now) => {
    const { page } = await askedPage();
    await expectNoSecondRequest(page, now);
  });

  it('declined in the wallet: the price and the button stay, and the next click sells the cat', async () => {
    const { m, page } = await askedPage();
    provider!.refuseHeld(CAT21_WALLET_USER_REJECTION);
    await m.settle();
    expect(m.q('accept-bid-summary-section')?.textContent).toContain(formatSatAmount(21_000));
    expect(m.cta().textContent?.trim()).toMatch(/^Accept for /);
    await expectDeclinedThenSigned(page, () => undefined, () => m.broadcast.mock.calls.length);
  });

  it('the old signature arrives while a new request is open: only the new one counts', async () => {
    const { m, page } = await askedPage();
    await expectOnlyTheNewSignatureCounts(page, testWallet(), () => m.broadcast.mock.calls.length);
  });
});

/** As on the mint page: the seller signs no second sale while the first may be out. */
describe('AcceptBid: a send without a clear answer', () => {
  it('names the transaction and offers no button, not even with the bid pasted again', async () => {
    const provider = installFakeCat21Provider();
    try {
      const { cta, q, bid, broadcast, settle, component } = await seller(async (o) => oneCatUtxo(o, HOLDING.catNumber));
      const txid = '6f'.repeat(32);
      broadcast.mockRejectedValueOnce(new BroadcastOutcomeUnknownError('broadcast HTTP 502', { signedTx: { txid, hex: '00' } }));
      cta().click();
      await settle();
      // The SDK names the transaction it signed, not what the port's error carries.
      expect(q('unsure-send-txid')?.textContent).toMatch(/^[0-9a-f]{64}$/);
      expect(q('accept-bid-error')).toBeNull();
      component.onPasteChange('');
      await settle();
      component.onPasteChange(bid);
      await settle();
      expect(component.state()).toBe('error');
      expect(cta()).toBeNull();
      expect(component.canAccept()).toBe(false);
    } finally {
      provider.restore();
    }
  });

  it('the wallet disconnects afterwards: the page still says that the sale may be out', async () => {
    const provider = installFakeCat21Provider();
    try {
      const { cta, q, broadcast, settle, wallets, component } = await seller(async (o) => oneCatUtxo(o, HOLDING.catNumber));
      broadcast.mockRejectedValueOnce(new BroadcastOutcomeUnknownError('broadcast HTTP 502', { signedTx: { txid: '6f'.repeat(32), hex: '00' } }));
      cta().click();
      await settle();
      expect(q('unsure-send')).not.toBeNull();
      wallets.connectedWalletSubject.next(null);
      await settle();
      expect(q('wallet-left')?.textContent).toContain(BROADCAST_OUTCOME_UNKNOWN_LEAD);
      // The lowest price can be typed without a wallet; it says nothing about the sale that may be out.
      component.onFloorPriceChange('5000');
      await settle();
      expect(q('wallet-left')?.textContent).toContain(BROADCAST_OUTCOME_UNKNOWN_LEAD);
    } finally {
      provider.restore();
    }
  });

  it('leaves no decision about the coin on the page', async () => {
    const provider = installFakeCat21Provider();
    try {
      const { cta, q, broadcast, settle, component } = await seller(async (o) => withRunes('1')(o));
      (q('accept-bid-consent-box') as HTMLInputElement).click();
      await settle();
      broadcast.mockRejectedValueOnce(new BroadcastOutcomeUnknownError('broadcast HTTP 502', { signedTx: { txid: '6f'.repeat(32), hex: '00' } }));
      cta().click();
      await settle();
      expect(q('unsure-send')).not.toBeNull();
      expect(component.assetConsentRequest()).not.toBeNull();
      expect(q('accept-bid-consent')).toBeNull();
    } finally {
      provider.restore();
    }
  });
});

describe('AcceptBid: a send the node refused', () => {
  it('the button is off until the seller changes something, then the second click sends', async () => {
    const provider = installFakeCat21Provider();
    try {
      const { cta, q, broadcast, settle, component } = await seller(async (o) => oneCatUtxo(o, HOLDING.catNumber));
      broadcast.mockRejectedValueOnce(new Error('broadcast HTTP 400: sendrawtransaction RPC error: {"code":-26,"message":"min relay fee not met, 100 < 141"}'));
      cta().click();
      await settle();
      expect(q('accept-bid-error')?.textContent).toContain('Nothing was sent.');
      expect(q('unsure-send')).toBeNull();
      expect(cta().disabled).toBe(true);

      component.onFloorPriceChange('20000');
      await settle();
      expect(q('accept-bid-error')).toBeNull();
      expect(cta().disabled).toBe(false);
      cta().click();
      await settle();
      expect(component.state()).toBe('success');
      expect(broadcast).toHaveBeenCalledTimes(2);
    } finally {
      provider.restore();
    }
  });

  it('without a clear answer another lowest price brings no button back, only starting over does, once the node knows the sale', async () => {
    const provider = installFakeCat21Provider();
    try {
      const { cta, q, broadcast, settle, component } = await seller(async (o) => oneCatUtxo(o, HOLDING.catNumber), 'mempool');
      broadcast.mockRejectedValueOnce(new BroadcastOutcomeUnknownError('broadcast HTTP 502', { signedTx: { txid: '6f'.repeat(32), hex: '00' } }));
      cta().click();
      await settle();
      component.onFloorPriceChange('20000');
      await settle();
      expect(q('unsure-send')).not.toBeNull();
      expect(component.state()).toBe('error');
      expect(cta()).toBeNull();

      (q('unsure-send-start-over') as HTMLButtonElement).click();
      await settle();
      expect(q('unsure-send')).toBeNull();
      expect(component.state()).toBe('idle');
      expect(cta()).not.toBeNull();
      expect(broadcast).toHaveBeenCalledTimes(1);
    } finally {
      provider.restore();
    }
  });
});

describe('AcceptBid: a sale without a clear answer stays on the page after its form is gone', () => {
  async function unclear(builtBy: 'spec' | 'page') {
    const s = await seller(async (o) => oneCatUtxo(o, HOLDING.catNumber), 'missing', builtBy);
    let signed = '';
    s.broadcast.mockImplementationOnce(async (hex) => { signed = hex; throw new BroadcastOutcomeUnknownError('broadcast HTTP 502', { signedTx: { txid: txidOfHex(hex), hex } }); });
    s.cta().click();
    await s.settle();
    expect(s.q('unsure-send')).not.toBeNull();
    return { ...s, signed };
  }

  it.each(['spec', 'page'] as const)('another wallet state and another view leave the note, closing it takes it away (flow built by the %s)', async (builtBy) => {
    const provider = installFakeCat21Provider();
    try {
      const s = await unclear(builtBy);
      await expectNoteOutlivesForm(s.fixture, s.wallets, s.signed);
    } finally {
      provider.restore();
    }
  });

  it('the same cat again says that it may be on its way', async () => {
    const provider = installFakeCat21Provider();
    try {
      const s = await unclear('spec');
      expect(s.q('accept-bid-already-sent')).toBeNull();
      s.component.unsure.clear();
      await s.settle();
      expect(s.q('accept-bid-already-sent')?.textContent).toBe('This page already sent this cat, or may have. Read the note at the top of the page first.');
    } finally {
      provider.restore();
    }
  });
});

/** The wait is outside the form: nothing in it could be changed to make the next try work. */
describe('AcceptBid: refused because too many transactions wait for a block', () => {
  it('the sentence stands there, the button stays on, and the next click sends', async () => {
    const provider = installFakeCat21Provider();
    try {
      const { cta, q, broadcast, settle, component } = await seller(async (o) => oneCatUtxo(o, HOLDING.catNumber));
      broadcast.mockRejectedValueOnce(new Error(`broadcast HTTP 400: ${TOO_LONG_CHAIN}`));
      cta().click();
      await settle();
      expect(q('accept-bid-error')?.textContent).toContain(WAIT_FOR_ONE);
      expect(q('unsure-send')).toBeNull();
      expect(cta().disabled).toBe(false);

      cta().click();
      await settle();
      expect(component.state()).toBe('success');
      expect(broadcast).toHaveBeenCalledTimes(2);
    } finally {
      provider.restore();
    }
  });
});
