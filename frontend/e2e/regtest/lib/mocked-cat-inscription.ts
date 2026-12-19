import type { Page } from '@playwright/test';
import { cat21OrdKeyOfCat, parseCatId } from 'ordpool-sdk/core';
import { cat21OrdCatAnswerFixture, catOutputFixture } from 'ordpool-sdk/testing';

/** The cat id (a mint txid) the mint specs put on their mocked `/output` answer. */
export const MOCKED_CAT_ID = parseCatId('b'.repeat(64));

/**
 * The mint specs' mocked cat coin, from one SDK fixture: the ord and cat21-ord
 * `/output` answers plus cat21-ord's `/inscription/<id>` answer for the same
 * cat (`catInscription`, carrying its number), so the three cannot disagree.
 */
export const MOCKED_CAT = catOutputFixture(MOCKED_CAT_ID);

/**
 * Answer cat21-ord's `GET /inscription/<key>` for `MOCKED_CAT_ID`, beside a
 * spec's mocked `/output` for the coin `coin` that carries it. The SDK reads
 * the cat's number AND its satpoint there, and places the cat only when the
 * satpoint is on the coin it read. The answer is the SDK's captured cat21-ord
 * record (`cat21OrdCatAnswerFixture`, ordpool-sdk coin-answers fixtures,
 * capture run 50396667599) with only the key, the number and the satpoint
 * set: the satpoint is the coin's LAST sat (`value - 1`), away from the sat a
 * new cat goes onto, so the cat leaves with the coin as the spec intends. On a
 * `--scan stub` lane (`scripts/e2e-lane.sh`) the scanner's cat21-ord URL is
 * the SDK's fees stub, which serves `/output` but not `/inscription`, and the
 * mocked id exists on no chain anyway. Any other id is not intercepted.
 */
export async function routeMockedCatInscription(page: Page, coin: { txid: string; vout: number; value: number }): Promise<void> {
  const key = cat21OrdKeyOfCat(MOCKED_CAT_ID);
  const answer = cat21OrdCatAnswerFixture(key, MOCKED_CAT.catInscription.number, `${coin.txid}:${coin.vout}:${coin.value - 1}`);
  await page.route(`**/inscription/${key}`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'access-control-allow-origin': '*' },
      body: JSON.stringify(answer),
    });
  });
}
