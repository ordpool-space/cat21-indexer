import { regtestServiceUrls } from 'ordpool-sdk/e2e';

/** When the fee stub's rates were captured: far too long ago to count. */
export const LONG_AGO = Date.parse('2026-11-29T18:14:03Z') / 1000;

/**
 * Has the fee stub answer /api/v1/prices with another rate, or with rates read
 * at `time` (unix seconds): the page takes a rate older than three hours for
 * none. Without either it answers its own rates again, read just now.
 */
export async function serveRate(rates: { USD?: number; time?: number } = {}): Promise<void> {
  const stub = regtestServiceUrls().feesStub;
  const post = async (path: string, body?: string) => {
    const set = await fetch(`${stub}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    if (!set.ok) throw new Error(`fee stub refused POST ${path}: ${set.status}`);
  };
  await post('/admin/prices/reset');
  if (Object.keys(rates).length > 0) await post('/admin/prices', JSON.stringify(rates));
  const served = (await (await fetch(`${stub}/api/v1/prices`)).json()) as { USD?: number; time?: number };
  const timeIsRight = rates.time === undefined ? Math.abs(Date.now() / 1000 - (served.time ?? 0)) < 60 : served.time === rates.time;
  if (!timeIsRight || !served.USD || (rates.USD !== undefined && served.USD !== rates.USD)) {
    throw new Error(`fee stub serves ${JSON.stringify(served)}, expected ${JSON.stringify(rates)}`);
  }
}
