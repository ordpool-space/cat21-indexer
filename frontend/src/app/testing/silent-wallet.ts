import { jest } from '@jest/globals';
import { KnownOrdinalWalletType, Network, WALLET_NOT_CONNECTED, WALLET_WAITING_AFTER_MS, WalletInfo, WalletService } from 'ordpool-sdk';

import { makeWallet } from './wallet.fixtures';

/** The SDK's sentence for a message signature Unisat has not answered. */
export const SILENT_WALLET_TEXT = 'Still waiting for UniSat. If no UniSat window is open, reload this page and start again.';

/**
 * Asks the real SDK wallet service for a signature from a wallet that does not
 * answer, and lets the SDK's waiting time pass. `answer` lets the wallet
 * decline after all, which ends the request.
 */
export function silentWallet(): { answer: () => Promise<void> } {
  let decline: (e: Error) => void = () => undefined;
  const w = window as unknown as { unisat?: unknown };
  w.unisat = { signMessage: () => new Promise((_, reject) => { decline = reject; }) };
  const service = new WalletService({
    storage: { getValue: () => null, setValue: () => undefined, removeItem: () => undefined },
    network: Network.Mainnet,
  });
  const wallet = makeWallet({ type: KnownOrdinalWalletType.unisat });
  service.connectedWallet$.next(wallet);
  jest.useFakeTimers();
  try {
    service.signMessage({ address: wallet.ordinalsAddress, message: 'm', network: Network.Mainnet })
      .subscribe({ error: () => undefined });
    jest.advanceTimersByTime(WALLET_WAITING_AFTER_MS);
  } finally {
    jest.useRealTimers();
  }
  return {
    answer: async () => {
      decline(new Error('declined'));
      await new Promise((r) => setTimeout(r, 0));
      delete w.unisat;
    },
  };
}

export const ASKED_TEXT = 'Waiting for your wallet. To cancel, reject the request in your wallet.';

/** The sentence is on the page exactly once, before `button`. */
export function expectWaitingBefore(root: ParentNode, button: Element | null): void {
  const shown = [...root.querySelectorAll('[data-testid="wallet-waiting"]')];
  expect(shown.map((e) => e.textContent)).toEqual([SILENT_WALLET_TEXT]);
  expect(button).not.toBeNull();
  expect(shown[0].compareDocumentPosition(button!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
}

/** What `expectWalletLeft` needs of a page with the real orchestrator and the fake cat21-wallet. */
export interface AskedPage {
  el: ParentNode;
  /** Lets the wallet and the orchestrator go on until nothing is left to do. */
  settle: () => Promise<void>;
  changeWallet: (wallet: WalletInfo | null) => void;
  /** Lets the wallet sign the open request after all; `request` counts from 0. */
  sign: (request?: number) => void;
  /** How often the wallet was asked to sign. */
  requests: () => number;
  /** The action button, null while the page shows another in its place. */
  cta: () => HTMLButtonElement | null;
  /** Fills in again what a disconnect empties, up to an enabled button. */
  refill: () => Promise<void>;
  askingWallet: () => boolean;
  /** The page's own error line above the button. */
  errorId: string;
}

const text = (el: ParentNode, id: string) => el.querySelector(`[data-testid="${id}"]`)?.textContent?.trim() ?? null;

/**
 * The page asked a wallet, and the wallet is gone (`now`): the SDK's sentence
 * stands with the button that gives up, and the line that only the wallet can
 * cancel is gone. Then the request ends, by the button or by a late signature,
 * and the page says once that nothing went out.
 */
export async function expectWalletLeft(
  page: AskedPage, now: WalletInfo | null, end: 'stop' | 'late signature', sentences: { open: string; ended: string },
): Promise<void> {
  expect(text(page.el, 'wallet-asked')).toBe(ASKED_TEXT);
  expect(text(page.el, 'request-left-open')).toBeNull();
  page.changeWallet(now);
  await page.settle();
  expect(page.askingWallet()).toBe(true);
  expect(page.el.querySelector('[data-testid="request-left-open"] p')?.textContent).toBe(sentences.open);
  expect(text(page.el, 'wallet-asked')).toBeNull();
  if (end === 'stop') (page.el.querySelector('[data-testid="request-left-open-stop"]') as HTMLButtonElement).click();
  else page.sign();
  await page.settle();
  expect(page.askingWallet()).toBe(false);
  expect(text(page.el, 'request-left-open')).toBeNull();
  expect([text(page.el, 'wallet-left'), text(page.el, page.errorId)].filter((t) => t !== null)).toEqual([sentences.ended]);
}

/** Whether the page hears that its wallet is gone before or after the request failed; in a browser both happen. */
export const WALLET_GONE_ORDERS = ['before the error', 'after the error'] as const;

/**
 * The wallet answers that it does not know this site, and the SDK forgets it.
 * The page stands without a wallet, says so once, and stops saying it when
 * `again` connects.
 */
export async function expectNotConnected(
  page: AskedPage, refuse: () => void, heard: typeof WALLET_GONE_ORDERS[number], again: WalletInfo,
): Promise<void> {
  const sentences = () => [text(page.el, 'wallet-left'), text(page.el, page.errorId)].filter((t) => t !== null);
  expect(page.askingWallet()).toBe(true);
  if (heard === 'before the error') {
    page.changeWallet(null);
    await page.settle();
    refuse();
  } else {
    refuse();
    // The refusal reaches the snapshot before the page's next render.
    await new Promise((r) => setTimeout(r, 0));
    page.changeWallet(null);
  }
  await page.settle();
  expect(page.askingWallet()).toBe(false);
  expect(text(page.el, 'request-left-open')).toBeNull();
  expect(sentences()).toEqual([WALLET_NOT_CONNECTED]);
  expect(page.requests()).toBe(1);
  page.changeWallet(again);
  await page.settle();
  expect(sentences()).toEqual([]);
}

/**
 * The visitor declines in the wallet: the sentence stands, the button works
 * again with everything still filled in, and the next click asks the wallet
 * once more and goes through.
 */
export async function expectDeclinedThenSigned(page: AskedPage, decline: () => void, out: () => number): Promise<void> {
  decline();
  await page.settle();
  expect(text(page.el, page.errorId)).toBe('The signature was declined in the wallet. Nothing was sent.');
  expect(out()).toBe(0);
  expect(page.cta()?.disabled).toBe(false);
  page.cta()!.click();
  await page.settle();
  expect(page.requests()).toBe(2);
  expect(text(page.el, page.errorId)).toBeNull();
  page.sign(1);
  await page.settle();
  expect(out()).toBe(1);
}

/**
 * Somebody connects again (`now`) while the request is still open. The action
 * button stays off, and a click asks no wallet a second time.
 */
export async function expectNoSecondRequest(page: AskedPage, now: WalletInfo): Promise<void> {
  expect(page.requests()).toBe(1);
  page.changeWallet(null);
  await page.settle();
  page.changeWallet(now);
  await page.settle();
  expect(page.askingWallet()).toBe(true);
  expect(page.cta()?.disabled).toBe(true);
  page.cta()?.click();
  await page.settle();
  expect(page.requests()).toBe(1);
}

/**
 * "Stop waiting", then a new request. The first signature arrives while the
 * new request is open and ends nothing; only the second one counts.
 */
export async function expectOnlyTheNewSignatureCounts(page: AskedPage, wallet: WalletInfo, out: () => number): Promise<void> {
  page.changeWallet(null);
  await page.settle();
  (page.el.querySelector('[data-testid="request-left-open-stop"]') as HTMLButtonElement).click();
  await page.settle();
  page.changeWallet(wallet);
  await page.refill();
  page.cta()!.click();
  await page.settle();
  expect(page.requests()).toBe(2);
  page.sign(0);
  await page.settle();
  expect(out()).toBe(0);
  expect(page.askingWallet()).toBe(true);
  page.sign(1);
  await page.settle();
  expect(out()).toBe(1);
  expect(page.askingWallet()).toBe(false);
}
