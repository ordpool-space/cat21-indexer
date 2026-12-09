import { readFileSync } from 'node:fs';
import * as path from 'node:path';

const DIR = path.resolve(__dirname, '../fixtures/clean-output');
const read = (file: string): Record<string, unknown> => JSON.parse(readFileSync(path.join(DIR, file), 'utf8'));

/**
 * One `/output` body for a coin that carries nothing, merged from two real
 * answers for the same mainnet outpoint (captured 2026-12-09, provenance in
 * `fixtures/clean-output/README.md`): our ord instance (inscriptions, runes,
 * sat ranges) and cat21-ord (cats). The mint specs answer the scanner's
 * `/output` with it; on a `--scan stub` lane both ord URLs are the fees stub,
 * so one body serves both reads.
 */
export const CAPTURED_CLEAN_OUTPUT_BODY: Record<string, unknown> = {
  ...read('ord-output.json'),
  ...read('cat21-ord-output.json'),
};
