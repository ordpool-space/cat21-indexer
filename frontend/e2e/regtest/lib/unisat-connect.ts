import { BrowserContext, Page, expect } from '@playwright/test';
import {
  approvalGate,
  clickApprovalAndRequireClose,
  raceApprovalPopup,
  waitForApprovalPopup,
} from 'ordpool-sdk/e2e';

/** Unisat's connect approval: notification.html#/approval with a Connect button. */
const connectApproval = approvalGate({
  url: /notification\.html#\/approval/,
  control: (p) => p.getByText(/^Connect$/).first(),
});

async function approveConnectPopup(popup: Page): Promise<void> {
  await clickApprovalAndRequireClose(popup.getByText(/^Connect$/).first(), popup, { label: 'Unisat connect popup' });
}

/**
 * Connect Unisat on a cat21.space page that shows the connect button: pick
 * Unisat in the wallet dialog and approve its popup. Returns the one address
 * Unisat uses for payments and ordinals, read from the wallet popover.
 */
export async function connectUnisat(context: BrowserContext, page: Page): Promise<string> {
  const knownBeforeConnect = new Set(context.pages());
  await page.getByTestId('wallet-connect-btn').first().click();
  const pick = page.getByTestId('wallet-pick-unisat').first();
  await expect(pick).toBeVisible();
  await pick.click();
  await approveConnectPopup(await waitForApprovalPopup({ context, knownPages: knownBeforeConnect, isApproval: connectApproval }));
  await page.bringToFront();

  const connectedBtn = page.getByTestId('wallet-connected-btn');
  await expect(connectedBtn).toBeVisible();
  await connectedBtn.click();
  const payEl = page.getByTestId('wallet-payment-address-full');
  await expect(payEl).toHaveText(/^bcrt1/);
  const address = ((await payEl.textContent()) ?? '').trim();
  await connectedBtn.click();
  return address;
}

/**
 * Open `url` with Unisat already connected. The app may restore the wallet
 * from storage without asking Unisat, so the popup is approved only when
 * Unisat opens one.
 */
export async function openWithUnisat(context: BrowserContext, page: Page, url: string): Promise<void> {
  const knownBefore = new Set(context.pages());
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  const race = await raceApprovalPopup({
    context,
    knownPages: knownBefore,
    isApproval: connectApproval,
    noPopupState: page.getByTestId('wallet-connected-btn'),
  });
  if (race.outcome === 'popup') {
    await approveConnectPopup(race.page);
    await page.bringToFront();
  }
}
