import { rareSatLabel } from './rare-sat-label';

// HQ FORM-CONCEPT.md 86edf13: no separator glyph; the rare sat reads as a
// plain phrase. The sat number, its identity, rides in the line's title
// (funding-asset-list.spec.ts).
describe('rareSatLabel', () => {
  it('renders "<Rarity> sat from block <block>", the number joined to "block" with a no-break space', () => {
    expect(rareSatLabel({ sat: '1968712300000005', block: 210000, rarity: 'uncommon' })).toBe(
      'Uncommon sat from block 210000',
    );
  });

  it('keeps the block number ungrouped, as the explorer beside it shows it', () => {
    expect(rareSatLabel({ sat: '2099999997689999', block: 6929999, rarity: 'mythic' })).toBe(
      'Mythic sat from block 6929999',
    );
  });
});
