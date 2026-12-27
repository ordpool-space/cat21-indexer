import type { Page } from '@playwright/test';
import { regtestServiceUrls } from 'ordpool-sdk/e2e';

import { CAPTURED_CLEAN_OUTPUT_BODY, FULL_ORD_FIELDS } from './captured-clean-output';

const CAT21_ORD_URL = regtestServiceUrls().ord;

async function cat21Ord<T>(path: string): Promise<T> {
  const res = await fetch(`${CAT21_ORD_URL}${path}`, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`cat21-ord ${path} answered ${res.status}`);
  return res.json() as Promise<T>;
}

/**
 * Freeze what cat21-ord says about ONE cat UTXO right now, for one page.
 *
 * A spec that moves the cat afterwards then shows the page an index that lags
 * behind the chain: `/output/<outpoint>` is answered with cat21-ord's own
 * answer of this moment (merged over the clean stock-ord body: no
 * inscriptions, no runes) and each of its cats' `/inscription` with
 * cat21-ord's own answer. Every other outpoint goes to the lane's ords;
 * nothing here is invented. Not for a page that signs: the wallet reads the
 * coin itself. Answers the numbers of the cats on it.
 */
export async function routeRealCatUtxo(page: Page, outpoint: string): Promise<number[]> {
  // A fresh mint may not be indexed yet: wait for cat21-ord to list the cat,
  // bounded like a Playwright wait (60 polls, one per second).
  let output: { cats: string[] } & Record<string, unknown> = { cats: [] };
  for (let i = 0; i < 60 && output.cats.length === 0; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, 1_000));
    const res = await fetch(`${CAT21_ORD_URL}/output/${outpoint}`, { headers: { Accept: 'application/json' } });
    if (res.status === 404) continue; // not indexed yet
    if (!res.ok) throw new Error(`cat21-ord /output/${outpoint} answered ${res.status}`);
    output = await res.json() as { cats: string[] } & Record<string, unknown>;
  }
  if (output.cats.length === 0) throw new Error(`routeRealCatUtxo: cat21-ord lists no cat on ${outpoint} after 60 s`);
  const body = { ...CAPTURED_CLEAN_OUTPUT_BODY, ...output, ...FULL_ORD_FIELDS };
  const cors = { 'access-control-allow-origin': '*' };
  await page.route(`**/output/${outpoint}`, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify(body) }));
  const catNumbers: number[] = [];
  for (const id of output.cats) {
    const inscription = await cat21Ord<{ number: number }>(`/inscription/${id}`);
    catNumbers.push(inscription.number);
    await page.route(`**/inscription/${id}`, (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify(inscription) }));
  }
  return catNumbers;
}
