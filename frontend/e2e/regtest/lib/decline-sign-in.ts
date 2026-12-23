import { expect, type BrowserContext, type Page } from '@playwright/test';
import { approvalGate, clickApprovalAndRequireClose, waitForApprovalPopup } from 'ordpool-sdk/e2e';

/** What the page says after the visitor declined to sign in; the wallet's own reason stands in the brackets. */
export const SIGN_IN_DECLINED = /The sign-in with your wallet did not work \(.+\)\. Try again and it asks you once more\./;

const cancelIn = (p: Page) => p.getByRole('button', { name: /^(deny|cancel|reject)$/i }).first();

/**
 * Presses the button that posts to the orderbook, checks that the Cat21 Wallet
 * shows the sign-in text for `address`, and declines it there.
 */
export async function declineSignIn(args: {
  context: BrowserContext; press: () => Promise<void>; address: string; screenshot?: (popup: Page) => Promise<void>;
}): Promise<void> {
  const knownPages = new Set(args.context.pages());
  await args.press();
  const popup = await waitForApprovalPopup({
    context: args.context,
    knownPages,
    isApproval: approvalGate({ url: /^chrome-extension:\/\//, control: cancelIn }),
  });
  await expect(popup.locator('body')).toContainText(`Sign in to the CAT-21 orderbook at cat21.space with ${args.address} until `);
  await args.screenshot?.(popup);
  await clickApprovalAndRequireClose(cancelIn(popup), popup, { label: 'Cat21 Wallet sign-in popup (deny)' });
}
