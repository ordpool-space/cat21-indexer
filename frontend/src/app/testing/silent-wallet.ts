import { jest } from '@jest/globals';
import { KnownOrdinalWalletType, Network, WALLET_WAITING_AFTER_MS, WalletService } from 'ordpool-sdk';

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
