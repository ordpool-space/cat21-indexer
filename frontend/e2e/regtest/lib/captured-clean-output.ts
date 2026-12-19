import { cleanOutputFixture } from 'ordpool-sdk/testing';

/**
 * The SDK's captured regtest coin that carries nothing (`cleanOutputFixture`:
 * real ord and cat21-ord answers for one regtest output, a bcrt1 address). The
 * scan checks that an answer's address is on the network it scans, so a
 * regtest lane needs a regtest capture; with rare palindromes off (the lanes'
 * default, scripts/e2e-lane.sh) the coin is clean.
 */
const CLEAN = cleanOutputFixture();
const ORD = CLEAN.ord as unknown as Record<string, unknown>;
const CAT21_ORD = CLEAN.cat21Ord as unknown as Record<string, unknown>;

/**
 * The fields only the full ord answers. cat21-ord sends `runes: null`, and a
 * full ord answering `runes` or `inscriptions` as null or missing reads as not
 * indexed (the SDK's scanner fails the coin), so a body that serves both reads
 * takes these from the full ord, whatever else it merges.
 */
export const FULL_ORD_FIELDS = { inscriptions: ORD['inscriptions'], runes: ORD['runes'] };

/**
 * One `/output` body for a coin that carries nothing, merged from the two
 * answers of that capture: the full ord (inscriptions, runes, sat ranges) and
 * cat21-ord (cats). The mint specs answer the scanner's `/output` with it; on
 * a `--scan stub` lane both ord URLs are the fees stub, so one body serves
 * both reads.
 */
export const CAPTURED_CLEAN_OUTPUT_BODY: Record<string, unknown> = {
  ...ORD,
  ...CAT21_ORD,
  ...FULL_ORD_FIELDS,
};
