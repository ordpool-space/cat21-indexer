/**
 * @test-kind unit
 * Real:   PlaceBid component with its real template and children (FeesPicker, UtxoPicker, FundingAssetList,
 *         SingleAddressNote, WalletCapabilityNotice, WalletConnect); the SDK Cat21CreateBidOrchestrator on the
 *         production port wiring (cat21OrchestratorPorts, 'derive'), the SDK Cat21Service and UtxoContentScanner,
 *         recommendFunding; CatUtxoLookupService, OrdApiService, Cat21BidsService (none is asked anything here)
 * Faked:  fetch (testing/funding-fetch.fixtures): electrs' UTXO list (fundingCoin rows built on electrsConfirmedUtxoFixture, ordpool-sdk/testing), the fee tiers
 *         (preciseFeesFixture, ordpool-sdk) and ord + cat21-ord /output (inscribedOutputFixture,
 *         notIndexedOutputFixture, ordpool-sdk)
 *         unnamed-assets only: the orchestrator's scan port answers 'has-assets' with no detail, or with a detail
 *         whose fields are all empty (ContentScanPort shape), the answers a port that cannot name assets gives
 *         HttpClient -> HttpTestingController (nothing answered)
 *         window.Cat21Provider (the wallet API) -> installFakeCat21Provider, signing with the test wallet's keys
 *         WalletService -> WalletServiceStub (testing/wallet.fixtures)
 *         The cat, seller payment address and price are set on the real orchestrator, as the page does after a
 *         lookup and the form inputs
 * Proves: each expert-required cause renders its own warning (named assets listed and linked, unnamed assets,
 *         unknown content), the bid CTA stays disabled and no coin carries the recommended star; a
 *         separate-address wallet whose only cover is unnamed or unchecked gets that warning and a disabled CTA,
 *         never an empty notice beside an enabled CTA; the asset notice names the coin, keeps the CTA enabled
 *         and the star; a bid that reaches the orchestrator on expert-required is refused with a
 *         FundingBlockedError whose cause and coin are the ones the warning shows, and signs nothing; on the
 *         notice the CTA builds the bid, funded by that coin
 */
import { signal } from '@angular/core';
import { jest, describe, it, expect, afterEach } from '@jest/globals';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { schnorr, secp256k1 } from '@noble/curves/secp256k1';
import { hex } from '@scure/base';
import * as btc from '@scure/btc-signer';
import { KnownOrdinalWalletType, BidTargetCat, Cat21CreateBidOrchestrator, Cat21MintOrchestrator, Cat21Service, ContentScanPort, isFundingBlockedError, Network, outpointKey, REQUEST_LEFT_OPEN, TxnOutput, UtxoContentScanner, WALLET_LEFT_UNPUBLISHED, WalletInfo, WalletService, formatSatAmount, formatSatsWithUsd, WALLET_NOT_CONNECTED, WalletNotConnectedError } from 'ordpool-sdk';

import { bitcoinNetwork, cat21Config } from '../../../shared/sdk-tokens';
import { cat21OrchestratorPorts } from '../../../shared/cat21-orchestrator-ports';
import { PriceService } from '../../../shared/price.service';
import { PlaceBid } from './place-bid';
import { of, Subject } from 'rxjs';
import { Cat21BidsService, PersistedCat21Bid } from '../../../shared/cat21-bids.service';
import { OrdApiService } from '../../../shared/ord-api.service';
import { OpenPublish } from '../../../shared/wallet-waiting-notice/open-publish';
import { ASKED_TEXT, AskedPage, expectDeclinedThenSigned, expectNoSecondRequest, expectNotConnected, expectOnlyTheNewSignatureCounts, expectWaitingBefore, expectWalletLeft, silentWallet, WALLET_GONE_ORDERS } from '../../../testing/silent-wallet';
import { FUNDING_TEST_CONFIG, FUNDING_TEST_SERVICE_CONFIG, FundingFetch, installFundingFetch, coinAnswers } from '../../../testing/funding-fetch.fixtures';
import { memoryHistory, oneCatUtxo, quietOpenSends } from '../../../testing/orchestrator-ports.fixtures';
import { inscriptionIds, openCounts } from '../../../testing/counted-assets';
import { WalletServiceStub } from '../../../testing/wallet.fixtures';
import {
  TEST_PAYMENT_ADDRESS,
  fundingCoin,
  CAT21_WALLET_NOT_CONNECTED,
  CAT21_WALLET_USER_REJECTION,
  installFakeCat21Provider,
  oneAddressTestWallet,
  testWallet,
} from '../../../testing/test-wallet.fixtures';
import { expectShortId, expectInscriptionLine } from '../../../testing/short-id';
import { cleanOutputFixture, inscribedOutputFixture, notIndexedOutputFixture } from 'ordpool-sdk/testing';

const INSCRIPTION_ID = `${'e'.repeat(64)}i0`;
/** The seller's cat on a real P2TR output whose key is not the test wallet's. */
const TARGET: BidTargetCat = {
  catNumber: 42,
  txid: 'aa'.repeat(32),
  vout: 0,
  value: 546,
  scriptPubKey: btc.p2tr(schnorr.getPublicKey(hex.decode('31'.repeat(32))), undefined, btc.NETWORK).script,
};
/** Where the seller wants to be paid: a real P2WPKH address of a seller key. */
const SELLER_PAYMENT_ADDRESS = btc.p2wpkh(secp256k1.getPublicKey(hex.decode('32'.repeat(32)), true), btc.NETWORK).address ?? '';
const PRICE = 21_000;

/** Collapse template whitespace so a sentence compares as one line. */
const text = (el: Element | null): string | null => el?.textContent?.replace(/\s+/g, ' ').trim() ?? null;

type ScanWiring = 'scanner' | 'bare-has-assets' | 'empty-detail';

/**
 * How long `until` waits for a state, by the clock. A full parallel run loads
 * every worker, and a fixed count of ticks then runs out before the SDK's
 * recompute lands; a deadline holds under that load (the per-test limit is
 * `testTimeout` in jest.config.js).
 */
const UNTIL_MS = 45_000;

let io: FundingFetch | null = null;
let provider: ReturnType<typeof installFakeCat21Provider> | null = null;

afterEach(() => {
  io?.restore();
  io = null;
  provider?.restore();
  provider = null;
});

async function mount(opts: { coins: TxnOutput[]; scan?: ScanWiring; palindromes?: 'on'; catCoin?: typeof oneCatUtxo; btcUsd?: number }) {
  io = installFundingFetch();
  // With palindromes 'on' the scan counts rare palindrome sats (SDK consumer note 7);
  // the captured regtest coin of cleanOutputFixture holds one, sat 664999999466.
  const config = opts.palindromes === 'on'
    ? { ...FUNDING_TEST_CONFIG, contentScan: { network: Network.Regtest, rarePalindromes: 'on' as const } }
    : FUNDING_TEST_CONFIG;
  io.setUtxos(TEST_PAYMENT_ADDRESS, opts.coins);
  const cat21 = new Cat21Service(FUNDING_TEST_SERVICE_CONFIG, Network.Mainnet);
  const scanner = new UtxoContentScanner(config);
  const ports: Record<ScanWiring, ContentScanPort> = {
    scanner,
    'bare-has-assets': { classify: async () => 'has-assets' },
    'empty-detail': {
      classify: async () => ({ verdict: 'has-assets', assets: { inscriptionIds: [], runeNames: [], catIds: [], cats: [], catSat: null, rareSat: null, rareSats: [], moreRareSats: false, incomplete: false } }),
    },
  };
  const orch = new Cat21CreateBidOrchestrator({
    ...cat21OrchestratorPorts(cat21, config, Network.Mainnet, 'derive'),
    history: memoryHistory(),
    scan: ports[opts.scan ?? 'scanner'],
    // The cat UTXO holds its cat alone; this spec is about funding, not the cat UTXO check.
    catUtxoContent: { inspectCatUtxo: async (outpoint: string) => (opts.catCoin ?? ((o) => oneCatUtxo(o, TARGET.catNumber)))(outpoint) },
  });
  const wallets = new WalletServiceStub();

  await TestBed.configureTestingModule({
    imports: [PlaceBid],
    providers: [
      provideHttpClient(),
      provideHttpClientTesting(),
      provideRouter([]),
      { provide: cat21Config, useValue: config },
      { provide: bitcoinNetwork, useValue: Network.Mainnet },
      { provide: Cat21Service, useValue: cat21 },
      { provide: UtxoContentScanner, useValue: scanner },
      { provide: WalletService, useValue: wallets },
      { provide: Cat21CreateBidOrchestrator, useValue: orch },
      { provide: PriceService, useValue: { getBtcUsd: () => of(opts.btcUsd ?? null) } },
    ],
  }).compileComponents();

  const fixture: ComponentFixture<PlaceBid> = TestBed.createComponent(PlaceBid);
  const component = fixture.componentInstance;
  const el: HTMLElement = fixture.nativeElement;
  fixture.detectChanges();

  async function until(done: () => boolean, what: string): Promise<void> {
    const deadline = Date.now() + UNTIL_MS;
    for (;;) {
      fixture.detectChanges();
      if (done()) return;
      if (Date.now() >= deadline) break; // after the look, so a slow machine's last state still counts
      await new Promise((r) => setTimeout(r, 0));
    }
    throw new Error(`never reached: ${what} (status ${component.buyerFundingRecommendation().status})`);
  }

  /** Connect `w`, fill the bid, and wait for the SDK's verdict at the seeded fee rate. */
  async function connect(w: WalletInfo, status: string): Promise<void> {
    wallets.connectedWalletSubject.next(w);
    await until(() => component.state() === 'ready', 'wallet ready');
    orch.setTargetCat(TARGET);
    component.onSellerPaymentAddressChange(SELLER_PAYMENT_ADDRESS);
    component.onPriceSatsChange(String(PRICE));
    await until(() => component.buyerFundingRecommendation().status === status, `funding status ${status}`);
  }

  /**
   * Open the coin list the way a person does: "Change" in the cost line (the
   * list's one way in while a coin is spent). A no-op when the list is open.
   */
  const openList = (): void => {
    if (el.querySelector('[data-testid="utxo-picker-list"]')) return;
    (el.querySelector('[data-testid="cost-change-coin"]') as HTMLButtonElement | null)?.click();
    fixture.detectChanges();
  };
  /** An element of the page; one of the coin list (`utxo-…`) is reached through `openList`. */
  const q = (testid: string) => {
    if (testid.startsWith('utxo-')) openList();
    return el.querySelector(`[data-testid="${testid}"]`);
  };
  const cta = () => el.querySelector('button[data-testid="place-bid-cta"]') as HTMLButtonElement;
  const star = () => (openList(), el).querySelector('[data-testid="utxo-recommended"]');

  return { fixture, component, el, orch, wallets, until, connect, q, cta, star, openList };
}

describe('PlaceBid: what the form says about a seller link, before a wallet is connected', () => {
  const byId = (el: HTMLElement, id: string) => text(el.querySelector(`[data-testid="${id}"]`));
  const payToHint = (el: HTMLElement) => text(el.querySelector('[data-testid="place-bid-seller-payment-input"] ~ .c21-hint'));

  it('names the link as the source, until the person edits a field; what is no price or no address is told', async () => {
    const { fixture, component, el } = await mount({ coins: [] });
    for (const [key, value] of Object.entries({ catNumber: '42', askPrice: String(PRICE), payTo: SELLER_PAYMENT_ADDRESS })) fixture.componentRef.setInput(key, value);
    fixture.detectChanges();
    expect(el.querySelector<HTMLInputElement>('[data-testid="place-bid-price-input"]')?.value).toBe('21000');
    expect(el.querySelector<HTMLInputElement>('[data-testid="place-bid-seller-payment-input"]')?.value).toBe(SELLER_PAYMENT_ADDRESS);
    expect(byId(el, 'responding-to-ask-banner')).toBe("You're responding to a seller's ask: the cat and the price come from their link. Change them freely.");
    expect(byId(el, 'place-bid-price-from-link')).toBe("From the seller's link.");
    expect(payToHint(el)).toBe("From the seller's link.");

    component.onPriceSatsChange('21,000');
    component.onSellerPaymentAddressChange('bc1qnope');
    fixture.detectChanges();
    expect(byId(el, 'place-bid-price-from-link')).toBeNull();
    expect(byId(el, 'place-bid-price-error')).toBe('Enter whole sats without a comma or a point, for example 21 000.');
    expect(payToHint(el)).toBe('Ask the seller for it.');
    expect(byId(el, 'place-bid-seller-payment-error')).toBe('This is not a Bitcoin address.');
  });

  it.each([
    ['another address', SELLER_PAYMENT_ADDRESS, "; the seller's payment address is a different one."],
    ['the same address', TEST_PAYMENT_ADDRESS, '.'],
  ])('the owner of the cat beside %s to pay to', async (_name, payTo, ending) => {
    const { fixture, component, el } = await mount({ coins: [] });
    component.onSellerPaymentAddressChange(payTo);
    component.lookupState.set('ready');
    component.resolvedSellerAddress.set(TEST_PAYMENT_ADDRESS);
    fixture.detectChanges();
    const line = byId(el, 'place-bid-resolved') ?? '';
    expect(line.startsWith('✓ Found. Its owner is ')).toBe(true);
    expect(line.slice(-ending.length)).toBe(ending);
    expect(line.includes('different one')).toBe(ending !== '.');
    const warning = byId(el, 'place-bid-address-override-warning');
    if (payTo === TEST_PAYMENT_ADDRESS) expect(warning).toBeNull();
    else expect(warning).toMatch(/^⚠ The payment goes to an address other than the cat's owner \(.+\)\. Check it is the seller's\.$/);
  });
});

describe('PlaceBid: a payee who is not the owner is told wherever the button works', () => {
  const connected = async (prepare: (c: PlaceBid) => void = () => undefined) => {
    const coin = fundingCoin(200_000, 0xe2);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    prepare(t.component);
    t.component.resolvedSellerAddress.set(TEST_PAYMENT_ADDRESS);
    await t.connect(testWallet(), 'auto');
    await t.until(() => t.orch.getSnapshot().simulation !== null && t.orch.getSnapshot().previewUpToDate, 'the preview');
    t.fixture.detectChanges();
    return t;
  };
  const warning = 'place-bid-address-override-warning';

  it('the button works, so the warning is there', async () => {
    const t = await connected();
    expect({ disabled: t.cta().disabled, warned: t.q(warning) !== null }).toEqual({ disabled: false, warned: true });
  });

  it('no cost on the page, so no warning, and the button is off', async () => {
    const t = await connected((c) => Object.assign(c, { bidCost: signal(null) }));
    expect({ disabled: t.cta().disabled, warned: t.q(warning) !== null }).toEqual({ disabled: true, warned: false });
  });
});

describe('PlaceBid: what the seller receives', () => {
  it.each([undefined, 100_000])('the sentence names the bid and the sats the cat sits on, the same amounts as the rows, and they add up; one BTC at %s dollars', async (btcUsd) => {
    const coin = fundingCoin(200_000, 0xe1);
    const t = await mount({ coins: [coin], btcUsd });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    await t.connect(testWallet(), 'auto');
    await t.until(() => t.component.bidCost() !== null, 'the price');

    const [bid, cat] = t.component.bidCost()!.rows.map((row) => row.sats);
    expect([bid, cat]).toEqual([PRICE, TARGET.value]);
    const line = (id: string) => t.q(id)?.textContent?.replace(/[\s\u00a0]+/g, ' ').trim();
    const sats = (n: number) => formatSatAmount(n).replace(/\u00a0/g, ' ');
    expect(line('place-bid-seller-receives')).toBe(
      `The seller receives ${sats(bid + cat)}${btcUsd ? ` ($${((bid + cat) / 1000).toFixed(2)})` : ''}: your bid of ${sats(bid)}, plus the ${sats(cat)} the cat sits on. `
      + `Those ${sats(cat)} come to you with the cat.`,
    );
    expect(line('place-bid-paid-to')).toBe(`Paid to ${SELLER_PAYMENT_ADDRESS}`);
    expect(line('typed-sats-usd')).toBe(btcUsd ? `$${(PRICE / 1000).toFixed(2)}` : undefined);
  });
});

describe('PlaceBid: a refusal that counts lists what it counts', () => {
  it('twelve inscriptions on another sat of the cat coin: each is listed under the sentence, the button off', async () => {
    const coin = fundingCoin(60_000, 0xd6);
    const t = await mount({
      coins: [coin],
      catCoin: (o) => ({
        ...oneCatUtxo(o, TARGET.catNumber),
        assets: [...oneCatUtxo(o, TARGET.catNumber).assets, ...inscriptionIds(12).map((inscriptionId) => ({ kind: 'inscription' as const, inscriptionId, number: 7, satpoint: `${o}:100`, sat: null }))],
      }),
    });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    t.wallets.connectedWalletSubject.next(testWallet());
    await t.until(() => t.component.state() === 'ready', 'wallet ready');
    t.orch.setTargetCat(TARGET);
    t.component.onSellerPaymentAddressChange(SELLER_PAYMENT_ADDRESS);
    t.component.onPriceSatsChange(String(PRICE));
    await t.until(() => t.q('place-bid-error') !== null, 'the refusal');
    const [list] = openCounts(t.q('place-bid-error-counts'), () => t.fixture.detectChanges());
    expect(t.q('place-bid-error')?.textContent).toContain(list.label);
    expect(list.items.map((i) => i.title)).toEqual(inscriptionIds(12));
    expect(t.cta().disabled).toBe(true);
  });
});

describe('PlaceBid: the expert-required warning names its cause', () => {

  // `many-assets`: more of one kind than anyone reads by name blocks on every
  // wallet, also one with a separate payment address. Without a warning the
  // button would be off and nothing would say why.
  it('many-assets (separate-address wallet, 12 inscriptions): the button is off, the warning counts them and opens the full list', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `${(i + 1).toString(16).padStart(64, '0')}i0`);
    const coin = fundingCoin(60_000, 0xd2);
    const m = await mount({ coins: [coin] });
    io!.setCoinAnswers(coinAnswers(coin, { inscriptions: ids }));
    await m.connect(testWallet(), 'expert-required');
    expect(m.cta().disabled).toBe(true);
    expect(m.q('place-bid-funding-expert-required')?.getAttribute('data-cause')).toBe('many-assets');
    const line = m.q('place-bid-funding-expert-required-inscription') as HTMLDetailsElement;
    expect(line.querySelector('summary')?.textContent).toBe('12\u00a0inscriptions');
    line.open = true;
    line.dispatchEvent(new Event('toggle'));
    m.fixture.detectChanges();
    expect([...line.querySelectorAll('a')].map((a) => a.getAttribute('title')).sort()).toEqual(ids);
    expect(m.q('place-bid-asset-notice')).toBeNull();
  });

  // The SDK's sentence with the amount and the address, nothing of our own beside it.
  it('nothing covers: the SDK\'s sentence, word for word, and the button off', async () => {
    const coin = fundingCoin(700, 0xd3);
    const m = await mount({ coins: [coin] });
    io!.setCoinAnswers(coinAnswers(coin));
    await m.connect(testWallet(), 'insufficient');
    await m.until(() => m.orch.getSnapshot().insufficientFunds !== null, 'the SDK names the shortfall');
    const shortfall = m.orch.getSnapshot().insufficientFunds;
    expect(shortfall?.kind).toBe('too-little');
    expect(shortfall?.requiredSats).toBeGreaterThan(700);
    await m.until(() => m.q('place-bid-insufficient') !== null, 'the shortfall sentence');
    expect(m.q('place-bid-insufficient')?.querySelector('[data-testid="insufficient-funds-message"]')?.textContent).toBe(shortfall?.userMessage);
    expect(shortfall?.userMessage).toContain(TEST_PAYMENT_ADDRESS);
    expect(m.cta().disabled).toBe(true);

    // The amount to send is the bid's: a price that cannot be read asks for none.
    const price = m.component.draft().priceSatsInput;
    for (const unreadable of ['21.000', '']) {
      m.component.onPriceSatsChange(unreadable);
      m.fixture.detectChanges();
      expect({ unreadable, sentence: m.q('place-bid-insufficient'), reason: m.q('place-bid-field-problem') === null }).toEqual({ unreadable, sentence: null, reason: false });
    }
    m.component.onPriceSatsChange(price);
    await m.until(() => m.q('place-bid-insufficient') !== null, 'the shortfall sentence of the readable price');
  });

  it('named-assets (one-address wallet, inscribed coin): the warning lists the inscription, linked', async () => {
    const coin = fundingCoin(60_000, 0x81);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), inscribedOutputFixture(INSCRIPTION_ID));
    await t.connect(oneAddressTestWallet(), 'expert-required');

    expect(t.q('place-bid-funding-expert-required')?.getAttribute('data-cause')).toBe('named-assets');
    expect(text(t.q('place-bid-funding-expert-required-text'))).toBe(
      'They leave the coin and go to whoever this transaction pays, back to you as change, or to the miners.',
    );
    expect(text(t.q('place-bid-funding-expert-required-choose'))).toBe('Choose a coin');
    expect(text(t.q('place-bid-funding-expert-required-heading'))).toBe('Choose a coin for this payment');
    expect(text(t.q('place-bid-expert-list-line'))).toBe('Pick one of the coins below to pay with it, or send plain bitcoin to your payment address.');
    const link = t.q('place-bid-funding-expert-required-inscription') as HTMLAnchorElement;
    expectInscriptionLine(link, INSCRIPTION_ID);
    expect(link.getAttribute('href')).toBe(`https://ordpool.space/tx/${'e'.repeat(64)}?artifact=${INSCRIPTION_ID}`);
    expect(t.q('place-bid-asset-notice')).toBeNull();
    expect(io!.unexpected).toEqual([]);
  });

  it('named-assets: the bid CTA is disabled', async () => {
    const coin = fundingCoin(60_000, 0x82);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), inscribedOutputFixture(INSCRIPTION_ID));
    await t.connect(oneAddressTestWallet(), 'expert-required');
    expect(t.cta().disabled).toBe(true);
  });

  it('named-assets: the picker lists the coin and marks none as recommended', async () => {
    const coin = fundingCoin(60_000, 0x83);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), inscribedOutputFixture(INSCRIPTION_ID));
    await t.connect(oneAddressTestWallet(), 'expert-required');
    expect(t.q(`utxo-row-${coin.txid}-${coin.vout}`)).not.toBeNull();
    expect(t.star()).toBeNull();
  });

  it.each<[string, ScanWiring]>([
    ['a bare has-assets verdict', 'bare-has-assets'],
    ['a detail that names nothing', 'empty-detail'],
  ])('unnamed-assets on a separate-address wallet (%s): its own warning, never a notice', async (_label, scan) => {
    const coin = fundingCoin(60_000, 0x84);
    const t = await mount({ coins: [coin], scan });
    io!.setOutput(outpointKey(coin), inscribedOutputFixture(INSCRIPTION_ID));
    await t.connect(testWallet(), 'expert-required');

    expect(t.q('place-bid-funding-expert-required')?.getAttribute('data-cause')).toBe('unnamed-assets');
    expect(text(t.q('place-bid-expert-list-line'))).toBe('Pick one of the coins below to pay with it, or send plain bitcoin to your payment address.');
    expect(text(t.q('place-bid-funding-expert-required-text'))).toBe(
      'Whatever it carries leaves the coin and goes to whoever this transaction pays, back to you as change, or to the miners.',
    );
    expect(text(t.q('place-bid-funding-expert-required-heading'))).toBe('Choose a coin for this payment');
    expect(text(t.q('place-bid-funding-expert-required-incomplete'))).toBe('It carries assets that could not be named.');
    expect(t.q('place-bid-asset-notice')).toBeNull();
    expect(io!.unexpected).toEqual([]);
  });

  it.each<[string, ScanWiring]>([
    ['a bare has-assets verdict', 'bare-has-assets'],
    ['a detail that names nothing', 'empty-detail'],
  ])('unnamed-assets (%s): the bid CTA is disabled and no coin carries the star', async (_label, scan) => {
    const coin = fundingCoin(60_000, 0x85);
    const t = await mount({ coins: [coin], scan });
    io!.setOutput(outpointKey(coin), inscribedOutputFixture(INSCRIPTION_ID));
    await t.connect(testWallet(), 'expert-required');
    expect(t.cta().disabled).toBe(true);
    expect(t.star()).toBeNull();
  });

  it('unknown-content (separate-address wallet, only a coin ord has not indexed): its own warning', async () => {
    const coin = fundingCoin(60_000, 0x86);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), notIndexedOutputFixture());
    await t.connect(testWallet(), 'expert-required');

    expect(t.q('place-bid-funding-expert-required')?.getAttribute('data-cause')).toBe('unknown-content');
    // The SDK's muted line over the list (expertRequiredListLine).
    expect(text(t.q('place-bid-expert-list-line'))).toBe('What these coins carry could not be checked. Check again, or pick one below to pay with it anyway.');
    expect(text(t.q('place-bid-funding-expert-required-text'))).toBe(
      'Whatever it carries leaves the coin and goes to whoever this transaction pays, back to you as change, or to the miners.',
    );
    expect(text(t.q('place-bid-funding-expert-required-heading'))).toBe('Choose a coin for this payment');
    expect(text(t.q('place-bid-funding-expert-required-incomplete'))).toBe('What it carries could not be checked.');
    expect(t.q('place-bid-asset-notice')).toBeNull();
    expect(io!.unexpected).toEqual([]);
  });

  it('unknown-content: the bid CTA is disabled and no coin carries the star', async () => {
    const coin = fundingCoin(60_000, 0x87);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), notIndexedOutputFixture());
    await t.connect(testWallet(), 'expert-required');
    expect(t.cta().disabled).toBe(true);
    expect(t.star()).toBeNull();
  });
});

describe('PlaceBid: the asset notice (separate-address wallet, named assets) stays a notice', () => {

  it('names the inscription on the coin', async () => {
    const coin = fundingCoin(60_000, 0x88);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), inscribedOutputFixture(INSCRIPTION_ID));
    await t.connect(testWallet(), 'asset-notice');
    expectInscriptionLine(t.q('place-bid-asset-notice-inscription'), INSCRIPTION_ID);
    expect(t.q('place-bid-funding-expert-required')).toBeNull();
  });

  /* jscpd:ignore-start -- per-consumer B1 seam test, same shape as mint/transfer
     on purpose; each proves its own page names the picked coin. */
  // B1: after an explicit pick, the notice names the coin the bid WILL spend.
  it('after picking a different asset coin, the notice names the PICKED coin', async () => {
    const INSCRIPTION_A = `${'a'.repeat(64)}i0`;
    const INSCRIPTION_B = `${'b'.repeat(64)}i0`;
    const recommended = fundingCoin(60_000, 0x8a);
    const picked = fundingCoin(120_000, 0x8b);
    const t = await mount({ coins: [recommended, picked] });
    io!.setOutput(outpointKey(recommended), inscribedOutputFixture(INSCRIPTION_A));
    io!.setOutput(outpointKey(picked), inscribedOutputFixture(INSCRIPTION_B));
    await t.connect(testWallet(), 'asset-notice');
    await t.until(() => t.q('place-bid-asset-notice') !== null, 'notice rendered');
    expectInscriptionLine(t.q('place-bid-asset-notice-inscription'), INSCRIPTION_A);

    t.openList();

    (t.el.querySelector(`input[data-testid="utxo-pick-override-${picked.txid}"]`) as HTMLButtonElement).click();
    await t.until(
      () => t.component.resolvedFundingUtxo()?.txid === picked.txid
        && t.component.resolvedFundingStatus() !== 'scanning',
      'picked coin resolved',
    );
    expectInscriptionLine(t.q('place-bid-asset-notice-inscription'), INSCRIPTION_B);
  });
  /* jscpd:ignore-end */

  /* jscpd:ignore-start -- per-consumer seam test, same shape as transfer on
     purpose; each proves its own page binds the notice to the spent coin. */
  // The notice above the button binds to the coin the bid SPENDS
  // (resolvedFundingUtxo), never to the recommendation or its status.
  async function pickCoin(t: Awaited<ReturnType<typeof mount>>, c: TxnOutput): Promise<void> {
    t.openList();
    // An asset coin's radio is `utxo-pick-override-<txid>`, any other coin's `utxo-pick-<txid>`.
    (t.el.querySelector(`input.utxo-pick[data-testid$="-${c.txid}"]`) as HTMLInputElement).click();
    await t.until(
      () => t.component.resolvedFundingUtxo()?.txid === c.txid && t.component.resolvedFundingStatus() !== 'scanning',
      'picked coin resolved',
    );
  }

  it('A: expert-required (one-address), a deliberate pick of another asset coin: the notice names the PICKED coin, not the recommended one', async () => {
    const INSCRIPTION_A = `${'a'.repeat(64)}i0`;
    const INSCRIPTION_B = `${'b'.repeat(64)}i0`;
    const recommended = fundingCoin(60_000, 0xd1);
    const picked = fundingCoin(120_000, 0xd2);
    const t = await mount({ coins: [recommended, picked] });
    io!.setOutput(outpointKey(recommended), inscribedOutputFixture(INSCRIPTION_A));
    io!.setOutput(outpointKey(picked), inscribedOutputFixture(INSCRIPTION_B));
    await t.connect(oneAddressTestWallet(), 'expert-required');
    expectInscriptionLine(t.q('place-bid-funding-expert-required-inscription'), INSCRIPTION_A);

    await pickCoin(t, picked);

    expect(t.component.buyerFundingRecommendation().status).toBe('expert-required');
    expectInscriptionLine(t.q('place-bid-asset-notice-inscription'), INSCRIPTION_B);
    expect(t.el.querySelectorAll('[data-testid$="-inscription"]').length).toBe(1);
    expect(t.q('place-bid-funding-expert-required')).toBeNull();
    // The recommendation stays expert-required after the pick; the line asking for one does not.
    expect(t.q('place-bid-expert-list-line')).toBeNull();
  });

  it('B: a clean coin covers, a deliberate pick of an asset coin: the notice names it above the button', async () => {
    const INSCRIPTION_B = `${'b'.repeat(64)}i0`;
    const clean = fundingCoin(400_000, 0xd3);
    const picked = fundingCoin(120_000, 0xd4);
    const t = await mount({ coins: [clean, picked] });
    io!.setOutput(outpointKey(clean), cleanOutputFixture());
    io!.setOutput(outpointKey(picked), inscribedOutputFixture(INSCRIPTION_B));
    await t.connect(testWallet(), 'auto');
    expect(t.q('place-bid-asset-notice')).toBeNull();

    await pickCoin(t, picked);

    expect(t.component.buyerFundingRecommendation().status).toBe('auto');
    expect(text(t.q('place-bid-asset-notice-heading'))).toBe('This payment uses a coin that carries assets');
    expectInscriptionLine(t.q('place-bid-asset-notice-inscription'), INSCRIPTION_B);
  });

  it('B, content unknown: a deliberate pick of a coin ord has not indexed is named as unchecked', async () => {
    const clean = fundingCoin(400_000, 0xd5);
    const picked = fundingCoin(120_000, 0xd6);
    const t = await mount({ coins: [clean, picked] });
    io!.setOutput(outpointKey(clean), cleanOutputFixture());
    io!.setOutput(outpointKey(picked), notIndexedOutputFixture());
    await t.connect(testWallet(), 'auto');

    await pickCoin(t, picked);

    expect(text(t.q('place-bid-asset-notice-heading'))).toBe('This payment uses a coin whose contents could not be checked');
  });
  /* jscpd:ignore-end */

  it('keeps the bid CTA enabled and marks the asset coin "Best fit", never "Recommended"', async () => {
    const coin = fundingCoin(60_000, 0x89);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), inscribedOutputFixture(INSCRIPTION_ID));
    await t.connect(testWallet(), 'asset-notice');
    await t.until(() => !t.cta().disabled, 'CTA enabled');
    const row = t.q(`utxo-row-${coin.txid}-${coin.vout}`);
    expect(text(row?.querySelector('[data-testid="utxo-best-fit"]') ?? null)).toBe('Best fit');
    expect(row?.querySelector('[data-testid="utxo-recommended"]')).toBeNull();
  });

  it('a clean coin on auto is "Recommended"', async () => {
    const coin = fundingCoin(200_000, 0x8f);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    await t.connect(testWallet(), 'auto');
    const row = t.q(`utxo-row-${coin.txid}-${coin.vout}`);
    expect(text(row?.querySelector('[data-testid="utxo-recommended"]') ?? null)).toBe('Recommended');
  });
});

describe('PlaceBid: a blocked bid renders the facts the FundingBlockedError carries', () => {

  it('named-assets: a bid that reaches the orchestrator is refused with the cause and coin the warning shows; nothing is signed', async () => {
    const coin = fundingCoin(60_000, 0x8a);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), inscribedOutputFixture(INSCRIPTION_ID));
    provider = installFakeCat21Provider();
    await t.connect(oneAddressTestWallet(), 'expert-required');
    // The bid names the seller's coin first; the funding gate is what then refuses.
    await t.until(() => t.orch.getSnapshot().expectedInscriptionIds !== null && t.orch.getSnapshot().previewUpToDate, 'coin named');    const createSpy = jest.spyOn(t.orch, 'createBid');

    // The disabled CTA keeps a person out; a stale click reaches the handler directly.
    await expect(t.component.onCreateBidClick()).resolves.toBeUndefined();
    t.fixture.detectChanges();

    const err: unknown = await (createSpy.mock.results[0]!.value as Promise<unknown>).catch((e: unknown) => e);
    expect(isFundingBlockedError(err)).toBe(true);
    if (!isFundingBlockedError(err)) return;
    expect(err.cause).toBe('named-assets');
    expect(t.q('place-bid-funding-expert-required')?.getAttribute('data-cause')).toBe(err.cause);
    expect(err.recommendation.recommended).toEqual({
      txid: coin.txid,
      vout: coin.vout,
      value: 60_000,
      bucket: 'assets',
      assets: { inscriptionIds: [INSCRIPTION_ID], runeNames: [], catIds: [], cats: [], catSat: null, rareSat: null, rareSats: [], moreRareSats: false, incomplete: false, runeBalances: null },
    });
    expectInscriptionLine(t.q('place-bid-funding-expert-required-inscription'), err.recommendation.recommended.assets?.inscriptionIds[0]);
    expect(t.cta().disabled).toBe(true);
    expect(provider.requests).toEqual([]);
    expect(t.orch.getSnapshot().bid).toBeNull();
  });
});

/**
 * Every warning and notice stands before the button in the document, so a
 * person meets it before the click (HQ "Never let a user spend an asset to
 * the miners by accident": a notice shown after the click does not count).
 */
describe('PlaceBid: every funding warning stands before the button', () => {
  const before = (a: Element | null, b: Element | null): boolean =>
    !!a && !!b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

  it('expert-required, named assets (one-address wallet)', async () => {
    const coin = fundingCoin(60_000, 0xe1);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), inscribedOutputFixture(INSCRIPTION_ID));
    await t.connect(oneAddressTestWallet(), 'expert-required');
    expect(before(t.q('place-bid-funding-expert-required'), t.cta())).toBe(true);
  });

  it('expert-required, unnamed assets (bare has-assets verdict)', async () => {
    const coin = fundingCoin(60_000, 0xe2);
    const t = await mount({ coins: [coin], scan: 'bare-has-assets' });
    io!.setOutput(outpointKey(coin), inscribedOutputFixture(INSCRIPTION_ID));
    await t.connect(testWallet(), 'expert-required');
    expect(t.q('place-bid-funding-expert-required')?.getAttribute('data-cause')).toBe('unnamed-assets');
    expect(before(t.q('place-bid-funding-expert-required'), t.cta())).toBe(true);
  });

  it('expert-required, content unknown (a coin ord has not indexed)', async () => {
    const coin = fundingCoin(60_000, 0xe3);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), notIndexedOutputFixture());
    await t.connect(testWallet(), 'expert-required');
    expect(t.q('place-bid-funding-expert-required')?.getAttribute('data-cause')).toBe('unknown-content');
    expect(before(t.q('place-bid-funding-expert-required'), t.cta())).toBe(true);
  });

  it('asset-notice (separate-address wallet, named assets)', async () => {
    const coin = fundingCoin(60_000, 0xe4);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), inscribedOutputFixture(INSCRIPTION_ID));
    await t.connect(testWallet(), 'asset-notice');
    await t.until(() => t.q('place-bid-asset-notice') !== null, 'notice rendered');
    expect(before(t.q('place-bid-asset-notice'), t.cta())).toBe(true);
  });

  it('a deliberate pick of an asset coin while a clean coin covers', async () => {
    const clean = fundingCoin(400_000, 0xe5);
    const picked = fundingCoin(60_000, 0xe6);
    const t = await mount({ coins: [clean, picked] });
    io!.setOutput(outpointKey(clean), cleanOutputFixture());
    io!.setOutput(outpointKey(picked), inscribedOutputFixture(INSCRIPTION_ID));
    await t.connect(testWallet(), 'auto');
    t.openList();
    (t.el.querySelector(`input.utxo-pick[data-testid$="-${picked.txid}"]`) as HTMLInputElement).click();
    await t.until(() => t.q('place-bid-asset-notice') !== null, 'notice for the picked coin');
    expect(before(t.q('place-bid-asset-notice'), t.cta())).toBe(true);
  });
});

/**
 * SDK ad62e0c on this page (consumer note 1, 3, 6): a deliberately picked coin
 * says why it is not plain bitcoin, every rare sat on a coin gets its own
 * linked line, and a coin whose full ord could not answer for everything is
 * never named. Every case also pins the notice before the button.
 */
describe('PlaceBid: what a coin that is not plain bitcoin says, before the button', () => {
  const before = (a: Element | null, b: Element | null): boolean =>
    !!a && !!b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  type Mounted = Awaited<ReturnType<typeof mount>>;
  async function pick(t: Mounted, c: TxnOutput): Promise<void> {
    t.openList();
    (t.el.querySelector(`input.utxo-pick[data-testid$="-${c.txid}"]`) as HTMLInputElement).click();
    await t.until(() => t.q('place-bid-asset-notice') !== null && !t.cta().disabled, 'notice for the picked coin, button enabled');
  }
  const heading = (t: Mounted) => text(t.q('place-bid-asset-notice-heading'));

  it('7: with rare palindromes on, the captured regtest coin names its 3D palindrome, linked to its sat, in the warning and on the card, before the button', async () => {
    const coin = fundingCoin(60_000, 0xf8);
    const t = await mount({ coins: [coin], palindromes: 'on' });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    await t.connect(oneAddressTestWallet(), 'expert-required');
    const line = t.q('place-bid-funding-expert-required-raresat');
    expect(text(line)).toBe('Rare sat: 3D palindrome 664999999466');
    expect(line?.getAttribute('href')).toBe('/sat/664999999466');
    const cardLines = [...(t.q(`utxo-row-${coin.txid}-${coin.vout}`)?.querySelectorAll('[data-testid="utxo-content-line"]') ?? [])].map((l) => text(l));
    expect(cardLines).toEqual(['Rare sat: 3D palindrome 664999999466']);
    expect(before(t.q('place-bid-funding-expert-required'), t.cta())).toBe(true);
  });

  it('7: with rare palindromes off, the same coin is plain bitcoin', async () => {
    const coin = fundingCoin(60_000, 0xf9);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    await t.connect(oneAddressTestWallet(), 'auto');
    expect(t.q('place-bid-funding-expert-required')).toBeNull();
  });

  it('1: a picked coin whose scan failed: "could not be checked", the button enabled, the notice before it', async () => {
    const clean = fundingCoin(400_000, 0xf1);
    const failed = fundingCoin(60_000, 0xf2);
    const t = await mount({ coins: [clean, failed] });
    io!.setOutput(outpointKey(clean), cleanOutputFixture());
    io!.setOutput(outpointKey(failed), notIndexedOutputFixture());
    await t.connect(testWallet(), 'auto');
    await pick(t, failed);
    expect(heading(t)).toBe('This payment uses a coin whose contents could not be checked');
    expect(t.cta().disabled).toBe(false);
    expect(before(t.q('place-bid-asset-notice'), t.cta())).toBe(true);
  });

  it('1: a picked coin with assets the scan could not name: "could not be named", the button enabled, the notice before it', async () => {
    const coin = fundingCoin(60_000, 0xf3);
    const t = await mount({ coins: [coin], scan: 'bare-has-assets' });
    io!.setOutput(outpointKey(coin), inscribedOutputFixture(INSCRIPTION_ID));
    await t.connect(testWallet(), 'expert-required');
    await pick(t, coin);
    expect(heading(t)).toBe('This payment uses a coin with assets that could not be named');
    expect(t.cta().disabled).toBe(false);
    expect(before(t.q('place-bid-asset-notice'), t.cta())).toBe(true);
  });

  it('3: a coin with two block starts names two rare sats, each linked to its sat page, before the button', async () => {
    const coin = fundingCoin(60_000, 0xf4);
    const t = await mount({ coins: [coin] });
    const plain = cleanOutputFixture();
    io!.setOutput(outpointKey(coin), { ...plain, ord: { ...plain.ord, sat_ranges: [[5_000_000_000, 5_000_000_300], [10_000_000_000, 10_000_000_300]] } });
    await t.connect(oneAddressTestWallet(), 'expert-required');
    const lines = [...t.el.querySelectorAll('[data-testid="place-bid-funding-expert-required-raresat"]')] as HTMLAnchorElement[];
    expect(lines.map((a) => a.getAttribute('href'))).toEqual(['/sat/5000000000', '/sat/10000000000']);
    expect(before(t.q('place-bid-funding-expert-required'), t.cta())).toBe(true);
  });

  it('6: a full ord that cannot answer for runes: the inscription it names, "Other content on this coin could not be checked", "could not be checked", before the button', async () => {
    const coin = fundingCoin(60_000, 0xf5);
    const t = await mount({ coins: [coin] });
    const inscribed = inscribedOutputFixture(INSCRIPTION_ID);
    io!.setOutput(outpointKey(coin), { ...inscribed, ord: { ...inscribed.ord, runes: null } } as typeof inscribed);
    await t.connect(testWallet(), 'expert-required');
    await pick(t, coin);
    expect(heading(t)).toBe('This payment uses a coin whose contents could not be checked');
    expectInscriptionLine(t.q('place-bid-asset-notice-inscription'), INSCRIPTION_ID);
    expect(text(t.q('place-bid-asset-notice-incomplete'))).toBe('Other content on this coin could not be checked');
    expect(before(t.q('place-bid-asset-notice'), t.cta())).toBe(true);
  });
});

describe('PlaceBid: the asset notice proceeds to a bid funded by the noticed coin', () => {

  it('a separate-address wallet whose only cover carries a named inscription builds the bid after the notice, funded by that coin', async () => {
    const coin = fundingCoin(60_000, 0x8b);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), inscribedOutputFixture(INSCRIPTION_ID));
    provider = installFakeCat21Provider();
    await t.connect(testWallet(), 'asset-notice');
    await t.until(() => t.q('place-bid-asset-notice') !== null && !t.cta().disabled, 'notice beside an enabled CTA');
    expectInscriptionLine(t.q('place-bid-asset-notice-inscription'), INSCRIPTION_ID);

    t.cta().click();
    await t.until(() => t.q('place-bid-success') !== null, 'bid built');

    const bid = t.orch.getSnapshot().bid;
    expect(bid).not.toBeNull();
    if (!bid) return;
    const tx = btc.Transaction.fromPSBT(hex.decode(bid.hex), { allowUnknownInputs: true, allowUnknownOutputs: true });
    const inputs = Array.from({ length: tx.inputsLength }, (_, i) => `${hex.encode(tx.getInput(i).txid!)}:${tx.getInput(i).index}`);
    expect(inputs).toEqual([`${TARGET.txid}:${TARGET.vout}`, outpointKey(coin)]);
    expect(provider.requests.map((r) => r.signAtIndex)).toEqual([[1]]);
    expect(io!.unexpected).toEqual([]);
  });
});

/** A bid is signed, not sent, so the coin that must stay out is one that another form of the page sent. */
describe('PlaceBid: two in a row without loading the page again', () => {
  const buyerCoins = (t: Awaited<ReturnType<typeof mount>>): string[] => {
    const tx = btc.Transaction.fromPSBT(hex.decode(t.orch.getSnapshot().bid!.hex), { allowUnknownInputs: true, allowUnknownOutputs: true });
    return Array.from({ length: tx.inputsLength }, (_, i) => `${hex.encode(tx.getInput(i).txid!)}:${tx.getInput(i).index}`).slice(1);
  };
  /** A mint paid by the smaller coin went out on this page; the server lists `listed` afterwards. */
  async function afterMint(listed: (small: TxnOutput, large: TxnOutput) => TxnOutput[]) {
    const small = fundingCoin(60_000, 0xa8);
    const large = fundingCoin(120_000, 0xa9);
    const t = await mount({ coins: [small] });
    for (const coin of [small, large]) io!.setOutput(outpointKey(coin), cleanOutputFixture());
    provider = installFakeCat21Provider();
    const mint = new Cat21MintOrchestrator({ ...cat21OrchestratorPorts(TestBed.inject(Cat21Service), FUNDING_TEST_CONFIG, Network.Mainnet, 'derive'), history: memoryHistory(), openSends: quietOpenSends() });
    const stop = mint.subscribe(() => undefined);
    mint.setWallet(testWallet());
    mint.setFeeRate(5);
    await t.until(() => mint.getSnapshot().fundingRecommendation.status === 'auto' && mint.getSnapshot().previewUpToDate, 'a priced mint');
    await mint.mint();
    stop();
    expect(io!.broadcasts).toHaveLength(1);
    io!.setUtxos(TEST_PAYMENT_ADDRESS, listed(small, large));
    return { ...t, small, large };
  }

  it('the coin of a mint sent on this page pays no bid, although the server still lists it', async () => {
    const t = await afterMint((small, large) => [small, large]);
    await t.connect(testWallet(), 'auto');
    await t.until(() => !t.cta().disabled, 'an enabled button');
    t.cta().click();
    await t.until(() => t.q('place-bid-success') !== null, 'bid built');
    expect(buyerCoins(t)).toEqual([outpointKey(t.large)]);
  });

  it('the change of that mint is all there is: the page says to wait for the block, and the button is off', async () => {
    const t = await afterMint((small) => [small]);
    await t.connect(testWallet(), 'insufficient');
    await t.until(() => t.q('place-bid-insufficient') !== null, 'the sentence');
    expect(text(t.q('place-bid-insufficient'))).toBe('A transaction you sent from this page is not confirmed yet, and your other coins do not cover this one. Wait for the next block, then try again.');
    expect(t.cta().disabled).toBe(true);
  });

  it('the next bid after a finished one: the button is free again without a click on the fee rate', async () => {
    const coin = fundingCoin(60_000, 0xaa);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    provider = installFakeCat21Provider();
    await t.connect(testWallet(), 'auto');
    await t.until(() => !t.cta().disabled, 'an enabled button');
    t.cta().click();
    await t.until(() => t.q('place-bid-success') !== null, 'bid built');
    t.component.onResetClick();
    t.orch.setTargetCat(TARGET);
    t.component.onSellerPaymentAddressChange(SELLER_PAYMENT_ADDRESS);
    t.component.onPriceSatsChange(String(PRICE));
    await t.until(() => t.cta() !== null && !t.cta().disabled, 'an enabled button again');
    t.cta().click();
    await t.until(() => t.q('place-bid-success') !== null, 'the second bid');
    expect(provider.requests).toHaveLength(2);
  });
});

describe('PlaceBid: a wallet that does not answer', () => {
  it('the SDK sentence stands before the button', async () => {
    const coin = fundingCoin(200_000, 0xd9);
    const m = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    await m.connect(testWallet(), 'auto');
    const wallet = silentWallet();
    m.fixture.detectChanges();
    expectWaitingBefore(m.el, m.cta());
    await wallet.answer();
  });

  it('while the wallet is asked, the page holds and says that only the wallet can cancel', async () => {
    const coin = fundingCoin(200_000, 0xd9);
    const m = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    await m.connect(testWallet(), 'auto');
    expect(m.component.askingWallet()).toBe(false);
    m.component['snap'].update((snap) => ({ ...snap, state: 'creating' }));
    m.fixture.detectChanges();
    expect(m.component.askingWallet()).toBe(true);
    expect(m.el.querySelector('[data-testid="wallet-asked"]')?.textContent?.trim()).toBe(ASKED_TEXT);
  });

  it('posting the finished bid: both sentences stand before the post button, and "Place another bid" is off until the answer', async () => {
    const m = await mount({ coins: [fundingCoin(200_000, 0xda)] });
    m.component['snap'].update((snap) => ({ ...snap, state: 'success', bid: { base64: 'cHNidA==', hex: '70736274' } }));
    const again = () => m.el.querySelector('[data-testid="place-bid-another-cta"]') as HTMLButtonElement;
    m.fixture.detectChanges();
    expect(again().disabled).toBe(false);
    m.component.bidPublishState.set('posting');
    const wallet = silentWallet();
    m.fixture.detectChanges();
    expect(again().disabled).toBe(true);
    expect(m.el.querySelector('[data-testid="wallet-asked"]')?.textContent?.trim()).toBe(ASKED_TEXT);
    expectWaitingBefore(m.el, m.el.querySelector('[data-testid="place-bid-post-orderbook-cta"]'));
    await wallet.answer();
    m.component.bidPublishState.set('success');
    m.fixture.detectChanges();
    expect(again().disabled).toBe(false);
  });
});

/** Another account of the same wallet: only the address the cats sit on differs. */
const OTHER_ACCOUNT = testWallet({ ordinalsAddress: TEST_PAYMENT_ADDRESS });
/** Alby signs neither side of a bid, so the page shows its notice instead of the form. */
const ALBY = testWallet({ type: KnownOrdinalWalletType.alby });

/** The page has asked the wallet, and the wallet keeps every request open. */
async function askedPage() {
  const coin = fundingCoin(200_000, 0xd9);
  const m = await mount({ coins: [coin] });
  io!.setOutput(outpointKey(coin), cleanOutputFixture());
  provider = installFakeCat21Provider();
  const sign = provider.hold();
  await m.connect(testWallet(), 'auto');
  await m.until(() => !m.cta().disabled, 'an enabled button');
  m.cta().click();
  await m.until(() => provider!.requests.length === 1, 'the wallet asked');
  const settle = async () => {
    for (let i = 0; i < 20; i++) { m.fixture.detectChanges(); await new Promise((r) => setTimeout(r, 0)); }
    m.fixture.detectChanges();
  };
  const page: AskedPage = {
    el: m.el, settle, sign, errorId: 'place-bid-error',
    requests: () => provider!.requests.length,
    cta: m.cta,
    refill: async () => {
      await settle();
      m.orch.setTargetCat(TARGET);
      m.component.onSellerPaymentAddressChange(SELLER_PAYMENT_ADDRESS);
      m.component.onPriceSatsChange(String(PRICE));
      await m.until(() => m.cta() !== null && !m.cta().disabled, 'an enabled button');
    },
    changeWallet: (w) => m.wallets.connectedWalletSubject.next(w),
    askingWallet: () => m.component.askingWallet(),
  };
  return { m, page };
}

describe('PlaceBid: the wallet leaves while it is asked to sign', () => {
  it.each([
    ['disconnected, then "Stop waiting"', null, 'stop', REQUEST_LEFT_OPEN.disconnected],
    ['disconnected, then a late signature', null, 'late signature', REQUEST_LEFT_OPEN.disconnected],
    ['switched to another account, then "Stop waiting"', OTHER_ACCOUNT, 'stop', REQUEST_LEFT_OPEN.switched],
    ['switched to a wallet that cannot do this, then "Stop waiting"', ALBY, 'stop', REQUEST_LEFT_OPEN.otherWallet],
  ] as const)('%s', async (_what, now, end, open) => {
    const { m, page } = await askedPage();
    await expectWalletLeft(page, now, end, { open, ended: WALLET_LEFT_UNPUBLISHED });
    expect(m.orch.getSnapshot().bid).toBeNull();
  });

  it.each(WALLET_GONE_ORDERS)('the wallet does not know this site any more, the page hears it %s: the sentence stands without a wallet', async (heard) => {
    const { m, page } = await askedPage();
    await expectNotConnected(page, () => provider!.refuseHeld(CAT21_WALLET_NOT_CONNECTED), heard, testWallet());
    expect(m.orch.getSnapshot().bid).toBeNull();
  });

  it.each([['the same wallet', testWallet()], ['another account', OTHER_ACCOUNT]])('%s connected again while the request is open: no second request', async (_who, now) => {
    const { page } = await askedPage();
    await expectNoSecondRequest(page, now);
  });

  it('declined in the wallet: the button works again, and the second try goes through', async () => {
    const { m, page } = await askedPage();
    await expectDeclinedThenSigned(page, () => provider!.refuseHeld(CAT21_WALLET_USER_REJECTION), () => (m.orch.getSnapshot().bid === null ? 0 : 1));
  });

  it('the old signature arrives while a new request is open: only the new one counts', async () => {
    const { m, page } = await askedPage();
    await expectOnlyTheNewSignatureCounts(page, testWallet(), () => (m.orch.getSnapshot().bid === null ? 0 : 1));
  });
});

/** A finished bid whose post asks the wallet for the session signature, which `signed` stands for. */
async function postingPage(btcUsd?: number) {
  const coin = fundingCoin(200_000, 0xd9);
  const m = await mount({ coins: [coin], btcUsd });
  io!.setOutput(outpointKey(coin), cleanOutputFixture());
  provider = installFakeCat21Provider();
  const signed = new Subject<string>();
  const posted = jest.fn();
  const row = { headlineCatNumber: TARGET.catNumber, bidSats: PRICE } as PersistedCat21Bid;
  jest.spyOn(TestBed.inject(OrdApiService), 'getCatsAtOutput').mockReturnValue(of([TARGET.catNumber]));
  jest.spyOn(TestBed.inject(Cat21BidsService), 'postBid').mockImplementation(() => TestBed.inject(OpenPublish)
    .run(testWallet(), signed, () => { posted(); return of(row); }));
  const settle = async () => {
    for (let i = 0; i < 20; i++) { m.fixture.detectChanges(); await new Promise((r) => setTimeout(r, 0)); }
    m.fixture.detectChanges();
  };
  const connect = async (w: WalletInfo | null) => { m.wallets.connectedWalletSubject.next(w); await settle(); };
  await m.connect(testWallet(), 'auto');
  await m.until(() => !m.cta().disabled, 'an enabled button');
  m.cta().click();
  await m.until(() => m.q('place-bid-post-orderbook-cta') !== null, 'the finished bid');
  (m.q('place-bid-post-orderbook-cta') as HTMLButtonElement).click();
  await settle();
  expect(m.q('wallet-asked')?.textContent?.trim()).toBe(ASKED_TEXT);
  return { m, signed, posted, settle, connect };
}

describe('PlaceBid: a field without a value', () => {
  it('names no coin and checks nothing: the button is off, with the reason above it, until the value is back', async () => {
    const coin = fundingCoin(200_000, 0xda);
    const m = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), inscribedOutputFixture(INSCRIPTION_ID));
    await m.connect(testWallet(), 'asset-notice');
    await m.until(() => m.q('place-bid-asset-notice') !== null && !m.cta().disabled, 'a bid whose coin is named');
    m.component.onPriceSatsChange('');
    m.fixture.detectChanges();
    expect(m.q('place-bid-field-problem')?.textContent).toBe('Enter your bid.');
    expect([m.cta().disabled, m.cta().textContent?.trim()]).toEqual([true, 'Place bid']);
    expect([m.q('place-bid-asset-notice'), m.q('place-bid-summary-section')]).toEqual([null, null]);
    m.component.onPriceSatsChange(String(PRICE + 1000));
    m.fixture.detectChanges();
    expect([m.cta().disabled, m.cta().textContent?.trim()]).toEqual([true, 'Checking…']);
    await m.until(() => m.q('place-bid-asset-notice') !== null && !m.cta().disabled, 'the bid with its new price');
    m.component.onSellerPaymentAddressChange('bc1qnope');
    m.fixture.detectChanges();
    expect(m.q('place-bid-field-problem')?.textContent).toBe("The seller's payment address is not a Bitcoin address.");
    expect([m.cta().disabled, m.cta().textContent?.trim()]).toEqual([true, 'Place bid']);
  });
});

describe('PlaceBid: the wallet leaves while the post of the finished bid asks it', () => {
  it.each([
    ['disconnected', null, REQUEST_LEFT_OPEN.disconnected],
    ['switched to another account', OTHER_ACCOUNT, REQUEST_LEFT_OPEN.switched],
    ['switched to a wallet that cannot place bids', ALBY, REQUEST_LEFT_OPEN.otherWallet],
  ])('%s: the notice stands, "Stop waiting" ends it, and the page says once that nothing was published', async (_how, now, open) => {
    const { m, signed, posted, settle, connect } = await postingPage();
    await connect(now);
    expect(m.el.querySelectorAll('[data-testid="request-left-open"]')).toHaveLength(1);
    expect(m.q('request-left-open')?.querySelector('p')?.textContent).toBe(open);
    expect(m.q('wallet-asked')).toBeNull();
    (m.q('request-left-open-stop') as HTMLButtonElement).click();
    await settle();
    expect(m.component.askingWallet()).toBe(false);
    expect(m.q('request-left-open')).toBeNull();
    expect(m.el.textContent!.split(WALLET_LEFT_UNPUBLISHED)).toHaveLength(2);
    signed.next('late');
    await settle();
    expect(posted).not.toHaveBeenCalled();
  });

  it('the wallet does not know this site any more: the page says so once, without a wallet, and nothing is published', async () => {
    const { m, signed, posted, connect } = await postingPage();
    signed.error(new WalletNotConnectedError());
    await connect(null);
    expect(m.component.askingWallet()).toBe(false);
    expect(m.q('place-bid-post-orderbook-error')?.textContent?.trim()).toBe(`Couldn't post to the orderbook: ${WALLET_NOT_CONNECTED}`);
    expect(m.el.textContent!.split(WALLET_NOT_CONNECTED)).toHaveLength(2);
    expect(posted).not.toHaveBeenCalled();
  });

  it.each([['the same wallet', testWallet()], ['another account', OTHER_ACCOUNT]])('%s connected again: the form is back, but its button asks no wallet until the post is answered', async (_who, now) => {
    const { m, settle, connect } = await postingPage();
    const asked = provider!.requests.length;
    await connect(null);
    await connect(now);
    m.orch.setTargetCat(TARGET);
    m.component.onSellerPaymentAddressChange(SELLER_PAYMENT_ADDRESS);
    m.component.onPriceSatsChange(String(PRICE));
    // Everything the form needs is there; only the open request holds the button.
    await m.until(() => m.orch.getSnapshot().previewUpToDate && m.component.resolvedFundingStatus() === 'ready', 'a priced bid');
    expect(m.component.askingWallet()).toBe(true);
    expect(m.cta().disabled).toBe(true);
    m.cta().click();
    await settle();
    expect(provider!.requests).toHaveLength(asked);
  });

  it.each([undefined, 100_000])('the same wallet comes back and signs: the bid is published, the form says so, and the next bid starts without it; one BTC at %s dollars', async (btcUsd) => {
    const { m, signed, posted, settle, connect } = await postingPage(btcUsd);
    await connect(null);
    await connect(testWallet());
    signed.next('signature');
    await settle();
    expect(posted).toHaveBeenCalledTimes(1);
    expect(m.q('place-bid-success')).toBeNull();
    expect(m.q('place-bid-post-orderbook-success')?.textContent?.replace(/[\s\u00a0]+/g, ' ').trim())
      .toBe(`Your bid on Cat #${TARGET.catNumber} for ${formatSatsWithUsd(PRICE, btcUsd ?? null)} is on the orderbook.`.replace(/\u00a0/g, ' '));
    m.orch.setTargetCat(TARGET);
    m.component.onSellerPaymentAddressChange(SELLER_PAYMENT_ADDRESS);
    m.component.onPriceSatsChange(String(PRICE));
    await m.until(() => !m.cta().disabled, 'an enabled button');
    m.cta().click();
    await m.until(() => m.q('place-bid-success') !== null, 'the next finished bid');
    expect(m.q('place-bid-post-orderbook-success')).toBeNull();
    expect(m.q('place-bid-post-orderbook-cta')?.textContent?.trim()).toBe('Or post it to the orderbook');
  });
});

/** A bid is only signed, so a wallet that fails has let nothing out. */
describe('PlaceBid: the wallet failed, then the fee is changed', () => {
  it('the button is off until the fee is changed, then the second click makes the bid', async () => {
    const coin = fundingCoin(200_000, 0x6e);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    provider = installFakeCat21Provider();
    await t.connect(testWallet(), 'auto');
    await t.until(() => !t.cta().disabled, 'an enabled button');

    provider.rejectWith(new Error('sign refused'));
    t.cta().click();
    await t.until(() => t.q('place-bid-error') !== null, 'the failure');
    expect(t.cta().disabled).toBe(true);

    const rate = t.q('fees-picker-manual-input') as HTMLInputElement;
    rate.value = '40';
    rate.dispatchEvent(new Event('input'));
    await t.until(() => !t.cta().disabled, 'an enabled button after the fee was changed');
    expect(t.q('place-bid-error')).toBeNull();

    t.cta().click();
    await t.until(() => t.q('place-bid-success') !== null, 'the finished bid');
    expect(provider.requests).toHaveLength(2);
  });
});
