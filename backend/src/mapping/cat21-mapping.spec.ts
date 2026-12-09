/**
 * @test-kind unit
 * Real:   docs/cat21-mapping.md, CAT21_MAPPING, the referenced source and spec files
 * Proves: the binding mapping doc and its code table name the same rows with the same
 *         network, deviation, code files and test files; every code symbol and test title
 *         the table references exists in the repo
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { CAT21_MAPPING } from './cat21-mapping';

const REPO = join(__dirname, '../../..');
const DOC = 'docs/cat21-mapping.md';

interface DocRow {
  id: string;
  network: string;
  deviation: string;
  codeFiles: string[];
  testFiles: string[];
}

/** Repo paths quoted in a table cell: backticked tokens under backend/ or frontend/. */
function pathsIn(cell: string): string[] {
  return [...cell.matchAll(/`((?:backend|frontend)\/[^`]+)`/g)].map((m) => m[1]).sort();
}

/** The rows of the doc's main table: lines whose first cell is a row ID. */
function readDocRows(): DocRow[] {
  const rows: DocRow[] = [];
  for (const line of readFileSync(join(REPO, DOC), 'utf8').split('\n')) {
    const cells = line.split('|').slice(1, -1).map((c) => c.trim());
    if (cells.length !== 6 || !/^[A-Z]+-\d+$/.test(cells[0])) continue;
    rows.push({
      id: cells[0],
      network: cells[3],
      deviation: cells[4].split(':')[0].trim(),
      codeFiles: pathsIn(cells[2]),
      testFiles: pathsIn(cells[5]),
    });
  }
  return rows;
}

const read = (file: string) => readFileSync(join(REPO, file), 'utf8');
const unique = (xs: string[]) => [...new Set(xs)].sort();

describe('cat21 mapping: doc and code table', () => {
  const docRows = readDocRows();

  it('the doc and the code table list the same row IDs, each once', () => {
    const tableIds = CAT21_MAPPING.map((r) => r.id);
    expect(unique(tableIds)).toHaveLength(tableIds.length);
    expect(docRows.map((r) => r.id)).toEqual(tableIds);
  });

  it.each(CAT21_MAPPING.map((r) => [r.id, r] as const))(
    '%s: the doc row has the same network, deviation, code files and test files',
    (id, row) => {
      const doc = docRows.find((d) => d.id === id);
      expect(doc).toEqual({
        id,
        network: row.network,
        deviation: row.deviation,
        codeFiles: unique(row.code.map((c) => c.file)),
        testFiles: unique(row.tests.map((t) => t.file)),
      });
    },
  );

  it.each(CAT21_MAPPING.flatMap((r) => r.code.map((c) => [r.id, c.file, c.symbol] as const)))(
    '%s: %s contains its mapped code',
    (_id, file, symbol) => {
      expect(existsSync(join(REPO, file))).toBe(true);
      expect(read(file)).toContain(symbol);
    },
  );

  it.each(CAT21_MAPPING.flatMap((r) => r.tests.map((t) => [r.id, t.file, t.name] as const)))(
    '%s: %s has the test it names',
    (_id, file, name) => {
      expect(existsSync(join(REPO, file))).toBe(true);
      const src = read(file);
      expect(["'", '"', '`'].some((q) => src.includes(`it(${q}${name}${q}`))).toBe(true);
    },
  );

  it('every deliberate deviation is listed in the doc section of that name', () => {
    const doc = read(DOC);
    const section = doc.slice(doc.indexOf('## Deliberate deviations'));
    for (const row of CAT21_MAPPING.filter((r) => r.deviation === 'deliberate')) {
      expect(section).toContain(`- ${row.id}:`);
    }
  });
});
