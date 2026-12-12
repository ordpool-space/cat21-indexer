/**
 * @test-kind unit
 * Real:   environment.prod.ts and environment.ts as the build ships them
 * Faked:  nothing
 * Proves: every base URL cat21.space calls or links to sits on our own
 *         infrastructure (HQ CLAUDE.md, the rules against a mainnet
 *         dependency on the competitor's explorer and against a closed-source
 *         backend behind our products).
 *         The family host guard (scripts/check-mempool-space.sh) sees only a
 *         host written out literally; this pins the base URLs themselves, so a
 *         URL assembled from parts or a third-party host fails here too.
 */
import { environment as dev } from './environment';
import { environment as prod } from './environment.prod';

/** Our hosts: the cat21.space and ordpool.space zones. */
const OWN_HOST = /^(?:[a-z0-9-]+\.)*(?:cat21\.space|ordpool\.space)$/;

function urls(env: Record<string, unknown>): [string, string][] {
  return Object.entries(env).filter((e): e is [string, string] => typeof e[1] === 'string' && /^https?:\/\//.test(e[1]));
}

describe('environment base URLs', () => {
  it('production calls and links only our own hosts, over https', () => {
    const offHost = urls(prod).filter(([, url]) => {
      const u = new URL(url);
      return u.protocol !== 'https:' || !OWN_HOST.test(u.hostname);
    });
    expect(offHost).toEqual([]);
    expect(urls(prod).map(([key]) => key).sort()).toEqual(['api', 'mempoolApiUrl', 'ordExplorer', 'ordFullExplorer', 'ordpoolExplorer']);
  });

  it('development reaches remote hosts only on our own infrastructure (localhost is the local backend)', () => {
    const offHost = urls(dev).filter(([, url]) => {
      const host = new URL(url).hostname;
      return host !== 'localhost' && host !== '127.0.0.1' && !OWN_HOST.test(host);
    });
    expect(offHost).toEqual([]);
  });
});
