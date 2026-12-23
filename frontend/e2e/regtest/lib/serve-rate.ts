import { regtestServiceUrls } from 'ordpool-sdk/e2e';

/** When the fee stub's rates were captured: far too long ago to count. */
export const LONG_AGO = Date.parse('2026-11-29T18:14:03Z') / 1000;

/**
 * Has the fee stub answer /api/v1/prices with rates read just now, or at
 * `time` (unix seconds). By default it answers a captured response with the
 * time of its capture, and the page takes a rate older than three hours for
 * none: no amount would show dollars.
 */
export async function serveRate(rates: { USD?: number; time?: number } = {}): Promise<void> {
  const stub = regtestServiceUrls().feesStub;
  const wanted = { time: Math.floor(Date.now() / 1000), ...rates };
  const set = await fetch(`${stub}/admin/prices`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(wanted) });
  if (!set.ok) throw new Error(`fee stub refused POST /admin/prices: ${set.status}`);
  const served = (await (await fetch(`${stub}/api/v1/prices`)).json()) as { USD?: number; time?: number };
  if (served.time !== wanted.time || !served.USD || (rates.USD !== undefined && served.USD !== rates.USD)) {
    throw new Error(`fee stub serves ${JSON.stringify(served)}, expected ${JSON.stringify(wanted)}`);
  }
}

/** Playwright's globalSetup: once before the specs of a lane. */
export default function setup(): Promise<void> {
  return serveRate();
}
