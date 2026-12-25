/**
 * @test-kind unit
 * Real:   every file in .github/workflows
 * Faked:  nothing
 * Proves: the token of a run can only read this repository, and no checkout leaves it on disk for the steps after it
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const DIR = join(__dirname, '../../.github/workflows');
const WORKFLOWS = readdirSync(DIR).map((name): [string, string] => [name, readFileSync(join(DIR, name), 'utf8')]);

/** The steps of a workflow that check a repository out, each up to the next step. */
const checkouts = (text: string): string[] => text.split(/^ +- (?=\w+:)/m).filter((step) => /^ *uses: actions\/checkout@/m.test(step));

describe.each(WORKFLOWS)('%s', (_name, text) => {
  it('may read the contents of this repository and nothing else', () => {
    expect(text.match(/^permissions:\n(?: +.*\n)+/m)?.[0]).toBe('permissions:\n  contents: read\n');
    expect(text.match(/^ *permissions:/gm)).toHaveLength(1);
  });

  it('keeps the token of a checkout off the disk', () => {
    const steps = checkouts(text);
    expect(steps.length).toBe(text.match(/uses: actions\/checkout@/g)?.length);
    expect(steps.filter((step) => !/^ +with:\n(?: +.*\n)*? +persist-credentials: false$/m.test(step))).toEqual([]);
  });
});
