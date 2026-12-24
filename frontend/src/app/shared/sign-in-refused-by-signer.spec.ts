/**
 * @test-kind unit
 * Real:   Cat21AskService, Cat21BidsService, Cat21SessionService, OpenPublish, the SDK's WalletService and its signers
 * Faked:  the provider each wallet puts on the page, it answers with a refusal (shapes: the SDK's docs/wallet-providers-mapping.md, ERR-01, ERR-02 and ERR-04);
 *         HttpClient -> HttpTestingController
 * Proves: whichever wallet refuses the sign-in, both dialogs quote its words and nothing else, never JSON or a bare code, and post nothing;
 *         a refusal of a wallet that was left meanwhile is told as that, and a CAT-21 wallet that does not know the site any more too
 */
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { firstValueFrom } from 'rxjs';
import { KnownOrdinalWalletType, Network, WALLET_LEFT_UNPUBLISHED, WALLET_NOT_CONNECTED, WalletService } from 'ordpool-sdk';

import { CAT21_WALLET_NOT_CONNECTED } from '../testing/test-wallet.fixtures';
import { makeWallet } from '../testing/wallet.fixtures';
import { Cat21AskService } from './cat21-ask.service';
import { Cat21BidsService } from './cat21-bids.service';

interface Refusal { code: number; message?: string }

const COIN = { catTxid: 'aa'.repeat(32), catVout: 0, cats: [1385] };
const page = window as unknown as Record<string, unknown>;
const rpc = (error: Refusal) => ({ jsonrpc: '2.0', id: 'x', error });

const WALLETS: { type: KnownOrdinalWalletType; key: string; provider: (refuse: () => Promise<never>) => unknown; answer: (r: Refusal) => unknown; rejection: number }[] = [
  // sats-connect asks for `getInfo` first, which opens no window in the wallet.
  { type: KnownOrdinalWalletType.xverse, key: 'BitcoinProvider', provider: (refuse) => ({ request: async (method: string) => method === 'getInfo' ? rpc({ code: -32601, message: 'Method not found' }) : refuse().catch((e: unknown) => e) }), answer: rpc, rejection: -32000 },
  { type: KnownOrdinalWalletType.leather, key: 'LeatherProvider', provider: (refuse) => ({ request: refuse }), answer: rpc, rejection: 4001 },
  { type: KnownOrdinalWalletType.cat21wallet, key: 'Cat21Provider', provider: (refuse) => ({ isCat21: true, request: refuse }), answer: rpc, rejection: 4001 },
  { type: KnownOrdinalWalletType.unisat, key: 'unisat', provider: (refuse) => ({ signMessage: refuse }), answer: (r) => r, rejection: 4001 },
];

const sentence = (reason: string) => `The sign-in with your wallet did not work${reason}. Try again and it asks you once more.`;

describe.each(WALLETS)('$type refuses the sign-in', ({ type, key, provider, answer, rejection }) => {
  const wallet = makeWallet({ type });
  let asked: number;
  let wallets: WalletService;
  const POSTS: [string, () => Promise<unknown>][] = [
    ['an ask', () => firstValueFrom(TestBed.inject(Cat21AskService).publishAsk({ ...COIN, catNumber: 1385, askSats: 21_000 }))],
    ['a bid', () => firstValueFrom(TestBed.inject(Cat21BidsService).postBid({
      ...COIN, headlineCatNumber: 1385, bidSats: 21_000, buyerOrdinalsAddress: wallet.ordinalsAddress, buyerPaymentAddress: wallet.paymentAddress, sellerPaymentAddress: wallet.paymentAddress, psbtBase64: 'AA==',
    }))],
  ];

  function refuseWith(refusal: Refusal, before: () => void = () => undefined): void {
    page[key] = provider(async () => { asked++; before(); throw answer(refusal); });
  }

  beforeEach(() => {
    localStorage.clear();
    asked = 0;
    wallets = new WalletService({ storage: { getValue: () => null, setValue: () => undefined, removeItem: () => undefined }, network: Network.Mainnet });
    wallets.connectedWallet$.next(wallet);
    TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting(), { provide: WalletService, useValue: wallets }] });
  });

  afterEach(() => {
    delete page[key];
    TestBed.inject(HttpTestingController).verify();
    expect(localStorage.length).toBe(0);
  });

  describe.each(POSTS)('%s', (_what, post) => {
    it.each<[string, Refusal, string]>([
      ['declined with words', { code: rejection, message: 'User rejected request.' }, ' (User rejected request)'],
      ['declined with a code alone', { code: rejection }, ''],
      ['another reason', { code: -32603, message: 'Wallet is locked' }, ' (Wallet is locked)'],
      ['another code without words', { code: -32603 }, ''],
    ])('%s', async (_how, refusal, reason) => {
      refuseWith(refusal);
      await expect(post()).rejects.toMatchObject({ code: 'wallet-signature-failed', detail: sentence(reason) });
      expect(asked).toBe(1);
    });

    it('does not know this site any more: only the CAT-21 wallet says so, and it is forgotten', async () => {
      const { error } = CAT21_WALLET_NOT_CONNECTED;
      refuseWith(error);
      const gone = type === KnownOrdinalWalletType.cat21wallet;
      await expect(post()).rejects.toMatchObject(gone
        ? { code: 'wallet-not-connected', detail: WALLET_NOT_CONNECTED }
        : { code: 'wallet-signature-failed', detail: sentence(` (${error.message})`) });
      expect(wallets.connectedWallet$.getValue()).toEqual(gone ? null : wallet);
      expect(asked).toBe(1);
    });

    it.each<[string, Refusal]>([
      ['with words', { code: rejection, message: 'User rejected request' }],
      ['with a code alone', { code: rejection }],
      ['for another reason', { code: -32603, message: 'Wallet is locked' }],
    ])('refused %s after the visitor switched the wallet: told as left, not as a reason to try again', async (_how, refusal) => {
      refuseWith(refusal, () => wallets.connectedWallet$.next(makeWallet({ type, ordinalsAddress: 'bc1p-other' })));
      await expect(post()).rejects.toEqual({ code: 'wallet-left-unpublished', detail: WALLET_LEFT_UNPUBLISHED });
      expect(asked).toBe(1);
    });
  });

  it.each<[string, () => Promise<unknown>]>([
    ['the ask', () => firstValueFrom(TestBed.inject(Cat21AskService).deleteAskForCat(1385))],
    ['the bid', () => firstValueFrom(TestBed.inject(Cat21BidsService).deleteBid(COIN.catTxid, COIN.catVout, wallet.ordinalsAddress))],
  ])('deleting %s with a wallet that does not know this site any more says the same', async (_what, remove) => {
    refuseWith(CAT21_WALLET_NOT_CONNECTED.error);
    await expect(remove()).rejects.toMatchObject({
      message: type === KnownOrdinalWalletType.cat21wallet ? WALLET_NOT_CONNECTED : sentence(` (${CAT21_WALLET_NOT_CONNECTED.error.message})`),
    });
    expect(asked).toBe(1);
  });
});
