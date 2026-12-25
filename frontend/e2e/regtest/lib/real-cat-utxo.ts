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
 * Let the page read ONE cat UTXO from the real regtest cat21-ord.
 *
 * Before a transfer, a bid or an accept, the SDK reads the cat UTXO
 * (`catUtxoContent` -> `inspectCatUtxoViaOrd`): `/output/<outpoint>` on both
 * ords, then `/inscription/<id>` for each cat's satpoint. On a `--scan stub`
 * lane both ord URLs are the fees stub, and the mint specs answer every
 * `/output` with a clean body, so the cat would read as absent and the SDK
 * would refuse it. This page route answers that outpoint with cat21-ord's own
 * `/output` (merged over the clean stock-ord body: no inscriptions, no runes)
 * and each of its cats' `/inscription` with cat21-ord's own answer. Every
 * other outpoint keeps the lane's mock; nothing here is invented. Answers the
 * numbers of the cats on it.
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
