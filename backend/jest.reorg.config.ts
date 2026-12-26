import type { Config } from 'jest';

import regtest from './jest.regtest.config';

/**
 * `*.reorg.spec.ts`: specs that replace blocks of the regtest chain. They run after the regtest lane's other specs and never
 * beside them, because every spec there reads the one chain of the stack.
 */
const config: Config = {
  ...regtest,
  testRegex: '.*\\.reorg\\.spec\\.ts$',
  // Several mined blocks, each waited for until cat21-ord and rbitcoin have it.
  testTimeout: 180_000,
};

export default config;
