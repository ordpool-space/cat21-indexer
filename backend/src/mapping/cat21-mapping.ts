/**
 * The cat21 source-to-code mapping as data: one entry per row of
 * `docs/cat21-mapping.md`. `cat21-mapping.spec.ts` holds the two in step
 * (same IDs, same deviation, same code and test references) and checks that
 * every referenced symbol and test exists, so a row cannot point at code or a
 * test that is gone.
 *
 * Paths are relative to the repo root. `symbol` is a string that occurs in
 * `file` and marks the code the row maps; it stands in for a line number,
 * which moves with every edit.
 */

/**
 * - `none`: our code does what the source prescribes.
 * - `fixed`: it did not, and the code now follows the source.
 * - `deliberate`: our code differs on purpose; the row says why and a test
 *   pins today's behaviour.
 */
export type MappingDeviation = 'none' | 'fixed' | 'deliberate';

export interface MappingCodeRef {
  file: string;
  symbol: string;
}

export interface MappingTestRef {
  file: string;
  /** The `it(...)` title, verbatim. */
  name: string;
}

export interface Cat21MappingRow {
  id: string;
  /** Networks the row holds for. */
  network: string;
  deviation: MappingDeviation;
  code: MappingCodeRef[];
  tests: MappingTestRef[];
}

const SYNC = 'backend/src/modules/sync/sync.service.ts';
const SYNC_SPEC = 'backend/src/modules/sync/sync.service.spec.ts';
const SYNC_REGTEST = 'backend/src/modules/sync/sync.service.mint-value.regtest.spec.ts';
const ORD_API = 'frontend/src/app/shared/ord-api.service.ts';

export const CAT21_MAPPING: readonly Cat21MappingRow[] = [
  {
    id: 'CAT-01',
    network: 'all',
    deviation: 'none',
    code: [{ file: SYNC, symbol: 'category: deriveCategory(detail.number)' }],
    tests: [
      { file: SYNC_SPEC, name: 'copies ord fields, renders traits with the parser and bands with deriveCategory (cat #68; cat21 mapping IDX-01, IDX-02, IDX-04, IDX-05, CAT-01)' },
      { file: SYNC_SPEC, name: 'should return sub1 for the Genesis Cat (cat #0) only' },
    ],
  },
  {
    id: 'IDX-01',
    network: 'all',
    deviation: 'none',
    code: [{ file: SYNC, symbol: 'Cat21ParserService.parse({' }],
    tests: [{ file: SYNC_SPEC, name: 'copies ord fields, renders traits with the parser and bands with deriveCategory (cat #68; cat21 mapping IDX-01, IDX-02, IDX-04, IDX-05, CAT-01)' }],
  },
  {
    id: 'IDX-02',
    network: 'all',
    deviation: 'none',
    code: [{ file: SYNC, symbol: 'const feeRate = detail.fee / (detail.weight / 4);' }],
    tests: [{ file: SYNC_SPEC, name: 'copies ord fields, renders traits with the parser and bands with deriveCategory (cat #68; cat21 mapping IDX-01, IDX-02, IDX-04, IDX-05, CAT-01)' }],
  },
  {
    id: 'IDX-03',
    network: 'all',
    deviation: 'fixed',
    code: [
      { file: SYNC, symbol: 'private async readMintOutputValue(' },
      { file: SYNC, symbol: 'async backfillMintValue()' },
      { file: 'backend/src/modules/cats/cats.controller.ts', symbol: 'cat.value !== null &&' },
      { file: 'frontend/src/app/cat21-viewer/cat21-viewer.ts', symbol: 'readonly mintPrice = computed(' },
    ],
    tests: [
      { file: SYNC_SPEC, name: 'stores the mint output value, not the value of the output the cat sits on now (cat #68)' },
      { file: SYNC_SPEC, name: 'refuses to advance past a cat whose mint tx electrs cannot read' },
      { file: SYNC_SPEC, name: 'fills each NULL row with its mint tx first-output value' },
      { file: SYNC_SPEC, name: 'leaves a row electrs cannot answer NULL, warns, and fills the rest' },
      { file: SYNC_REGTEST, name: 'stores the mint output value while ord reports the grown output' },
      { file: SYNC_REGTEST, name: 'the boot-time backfill refills a NULL value from the mint tx' },
      { file: 'backend/src/modules/cats/cats.controller.spec.ts', name: 'keeps the short TTL while the mint value is not backfilled (value null, cat21 mapping IDX-03)' },
      { file: 'frontend/src/app/cat21-viewer/cat21-viewer.spec.ts', name: 'hides the mint price while the mint output value is unknown (value null, cat21 mapping IDX-03)' },
      { file: 'frontend/src/app/details/details.spec.ts', name: 'prefills the ask with the mint output value plus the mint fee' },
    ],
  },
  {
    id: 'IDX-04',
    network: 'all',
    deviation: 'deliberate',
    code: [{ file: SYNC, symbol: 'mintedBy: detail.minted_by' }],
    tests: [{ file: SYNC_SPEC, name: 'copies ord fields, renders traits with the parser and bands with deriveCategory (cat #68; cat21 mapping IDX-01, IDX-02, IDX-04, IDX-05, CAT-01)' }],
  },
  {
    id: 'IDX-05',
    network: 'all',
    deviation: 'none',
    code: [{ file: SYNC, symbol: 'blockHeight: detail.height' }],
    tests: [{ file: SYNC_SPEC, name: 'copies ord fields, renders traits with the parser and bands with deriveCategory (cat #68; cat21 mapping IDX-01, IDX-02, IDX-04, IDX-05, CAT-01)' }],
  },
  {
    id: 'IDX-06',
    network: 'all',
    deviation: 'none',
    code: [{ file: SYNC, symbol: 'refusing to advance past this gap' }],
    tests: [{ file: SYNC_SPEC, name: 'stops at the first gap and refuses to insert past it (contiguity invariant)' }],
  },
  {
    id: 'IDX-07',
    network: 'all',
    deviation: 'none',
    code: [{ file: 'backend/src/modules/cats/cats.service.ts', symbol: 'parsed?.getImage()' }],
    tests: [{ file: 'backend/src/modules/cats/cats.service.spec.ts', name: 'serves the Genesis Cat byte-identical to the parser reference SVG' }],
  },
  {
    id: 'MISS-02',
    network: 'all',
    deviation: 'fixed',
    code: [
      { file: 'backend/src/modules/shared/drizzle/schema/cats.ts', symbol: "sat: bigint('sat', { mode: 'number' })," },
      { file: 'backend/migrations/0015_mint_value_and_nullable_sat.sql', symbol: 'MODIFY `sat` bigint NULL' },
      { file: 'frontend/src/app/cat21-viewer/cat21-viewer.html', symbol: 'cat-sat-none' },
    ],
    tests: [
      { file: SYNC_SPEC, name: 'stores a null sat for an unbound cat (cat21 mapping MISS-02)' },
      { file: SYNC_REGTEST, name: 'the migrated cats table accepts NULL in sat and value' },
      { file: 'frontend/src/app/cat21-viewer/cat21-viewer.spec.ts', name: 'names no sat and links nowhere for a cat without a sat (unbound, cat21 mapping MISS-02)' },
    ],
  },
  {
    id: 'PROTO-05',
    network: 'mainnet: no cursed cat; regtest: recats below height 110',
    deviation: 'deliberate',
    code: [{ file: SYNC, symbol: 'if (remoteMax <= this.localMax)' }],
    tests: [{ file: SYNC_SPEC, name: 'never fetches a cursed (negative-numbered) cat, a deliberate deviation (cat21 mapping PROTO-05)' }],
  },
  {
    id: 'RAR-11',
    network: 'all',
    deviation: 'fixed',
    code: [
      { file: 'backend/src/modules/cats/cats.service.ts', symbol: 'export const RARITY_ORDER = [cats.rarityUnranked, cats.rarityRank, cats.catNumber] as const;' },
      { file: 'backend/src/modules/cats/cats.controller.ts', symbol: 'It is not a global rarityBits order.' },
    ],
    tests: [{ file: 'backend/src/modules/cats/cats.service.spec.ts', name: 'orders by rarityRank (NULL last), then catNumber, never by rarityBits' }],
  },
  {
    id: 'RAR-12',
    network: 'all',
    deviation: 'fixed',
    code: [{ file: 'backend/src/modules/cats/dto/cat.dto.ts', symbol: "'genesis' = every cat with the" }],
    tests: [{ file: 'backend/src/modules/cats/cats.service.search.spec.ts', name: "'genesis' alone -> `genesis` = true" }],
  },
  {
    id: 'ORD-01',
    network: 'all',
    deviation: 'fixed',
    code: [{ file: ORD_API, symbol: '/inscriptions/block/${path}' }],
    tests: [
      { file: 'frontend/src/app/shared/ord-api.service.spec.ts', name: 'getBlock asks for page 0 on the bare route and for page N as a path segment (cat21 mapping ORD-01)' },
      { file: 'frontend/src/app/block/block.spec.ts', name: 'asks ord for the page in the route and steps to the next page ord reports (cat21 mapping ORD-01)' },
    ],
  },
  {
    id: 'ORD-02',
    network: 'all',
    deviation: 'fixed',
    code: [
      { file: ORD_API, symbol: 'cat_numbers: number[] | null;' },
      { file: ORD_API, symbol: 'sat_ranges: [number, number][] | null;' },
      { file: 'backend/src/modules/sync/ord-client.service.ts', symbol: 'sat: number | null;' },
    ],
    tests: [{ file: 'frontend/src/app/block/block.spec.ts', name: 'reads no cats when ord sends cat_numbers null (cat21 mapping ORD-02)' }],
  },
  {
    id: 'ORD-03',
    network: 'all',
    deviation: 'none',
    code: [{ file: 'backend/src/modules/sync/ord-client.service.ts', symbol: '`${this.baseUrl}/cats`' }],
    tests: [{ file: 'backend/src/modules/sync/ord-client.service.spec.ts', name: 'should return the number of the newest cat' }],
  },
];
