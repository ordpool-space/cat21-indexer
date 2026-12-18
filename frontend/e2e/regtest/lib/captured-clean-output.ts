import { readFileSync } from 'node:fs';
import * as path from 'node:path';

const DIR = path.resolve(__dirname, '../fixtures/clean-output');
const read = (file: string): Record<string, unknown> => JSON.parse(readFileSync(path.join(DIR, file), 'utf8'));

const ORD = read('ord-output.json');
const CAT21_ORD = read('cat21-ord-output.json');

/**
 * The fields only the full ord answers. cat21-ord sends `runes: null`, and a
 * full ord answering `runes` or `inscriptions` as null or missing reads as not
 * indexed (the SDK's scanner fails the coin), so a body that serves both reads
 * takes these from the full ord, whatever else it merges.
 */
export const FULL_ORD_FIELDS = { inscriptions: ORD['inscriptions'], runes: ORD['runes'] };

/**
 * One `/output` body for a coin that carries nothing, merged from two real
 * answers for the same mainnet outpoint (captured 2026-12-09, provenance in
 * `fixtures/clean-output/README.md`): our ord instance (inscriptions, runes,
 * sat ranges) and cat21-ord (cats). The mint specs answer the scanner's
 * `/output` with it; on a `--scan stub` lane both ord URLs are the fees stub,
 * so one body serves both reads.
 */
export const CAPTURED_CLEAN_OUTPUT_BODY: Record<string, unknown> = {
  ...ORD,
  ...CAT21_ORD,
  ...FULL_ORD_FIELDS,
};
