/**
 * @test-kind unit
 * Real:   ordpool-parser's MooncatParser, frontend/public/waiting-cat.svg
 * Proves: the picture the pages show for a mint without a block is the parser's sleeping cat, byte for byte
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { MooncatParser } from 'ordpool-parser';

describe('waiting-cat.svg', () => {
  it('is what the parser draws for a cat that has no block yet', () => {
    const file = readFileSync(join(__dirname, '../../../../frontend/public/waiting-cat.svg'), 'utf8');
    expect(file).toBe(MooncatParser.parseAndGenerateSvg(null, 0).svg);
  });
});
