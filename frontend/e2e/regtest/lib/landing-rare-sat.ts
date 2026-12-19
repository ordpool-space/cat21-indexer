import { assetDetailOfClassification, classifyOutpoint, Network, rareSatGroupInSentence } from 'ordpool-sdk/core';
import { regtestServiceUrls } from 'ordpool-sdk/e2e';

/**
 * The palindrome switch the lane's build scans with (`scripts/e2e-lane.sh`
 * exports it beside patching `content-scan.ts`). Required: a spec that scans
 * with another setting than the page names a different rare sat than the page.
 */
function rarePalindromes(): 'on' | 'off' {
  const v = process.env['E2E_RARE_PALINDROMES'];
  if (v !== 'on' && v !== 'off') throw new Error(`E2E_RARE_PALINDROMES must be 'on' or 'off' (scripts/e2e-lane.sh exports it), got ${String(v)}`);
  return v;
}

/**
 * Every rare sat on `outpoint` with its offset, read from the index through
 * the SDK's own scan, the way the SDK's regtest lanes read it (`landingRareOf`
 * in its `funding-reinscription.spec.ts`), never from the page under test.
 */
export async function rareSatsOnCoin(outpoint: string) {
  const urls = regtestServiceUrls();
  const c = await classifyOutpoint(outpoint, {
    ordApiUrl: urls.ordStock,
    cat21OrdApiUrl: urls.ord,
    contentScan: { network: Network.Regtest, rarePalindromes: rarePalindromes() },
  });
  if (!c.indexed || !c.rarityChecked) throw new Error(`the index has not checked ${outpoint} yet`);
  return c.clean ? [] : assetDetailOfClassification(c).rareSats;
}

/**
 * The rare sat `outpoint` opens on (offset 0, where a new cat or inscription
 * goes), named as the SDK's sentences name it ("the uncommon sat from block
 * 9"), or null when its first sat is common.
 */
export async function landingRareInSentence(outpoint: string): Promise<string | null> {
  return rareInSentenceAt(outpoint, 0);
}

/**
 * The rare sat at `offset` on `outpoint`, named once with every kind the scan
 * lists for it, as the SDK's sentences name it ("the uncommon sat from block
 * 9", "the rare sat 5000110005 (Paliblock palindrome, 3D palindrome)"), or
 * null when that sat is common.
 */
export async function rareInSentenceAt(outpoint: string, offset: number): Promise<string | null> {
  const entries = (await rareSatsOnCoin(outpoint)).filter((r) => r.offset === offset);
  return entries.length > 0 ? rareSatGroupInSentence(entries) : null;
}
