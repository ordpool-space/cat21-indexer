/**
 * @test-kind unit
 * Real:   package-lock.json of the backend
 * Faked:  nothing
 * Proves: the lockfile names the address and the hash of every package. npm checks a download against that hash, and asks
 *         the registry for one where the lockfile names none
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

interface Locked { resolved?: string; integrity?: string }

// Jest runs from the backend root.
const { '': _app, ...locked } = (JSON.parse(readFileSync(join(process.cwd(), 'package-lock.json'), 'utf8')) as
  { packages: Record<string, Locked> }).packages;

describe('package-lock.json', () => {
  it('names the address and the hash of every package', () => {
    expect(Object.keys(locked)).toContain('node_modules/ordpool-parser');
    const without = Object.entries(locked).filter(([, p]) => !p.resolved || !p.integrity?.startsWith('sha512-'));
    expect(without.map(([path]) => path)).toEqual([]);
  });
});
