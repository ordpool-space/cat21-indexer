import { catAssetLinks } from './cat-asset-links';

// A cat's id is its mint txid (HQ FAMILY_UX): 64 hex, no `i<n>` suffix.
const ID_A = 'a'.repeat(64);
const ID_B = 'b'.repeat(64);

describe('catAssetLinks', () => {
  it('names each numbered cat as "Cat #N", linked to its page on this site', () => {
    expect(catAssetLinks({ catIds: [ID_A, ID_B], cats: [{ catId: ID_A, number: 42 }, { catId: ID_B, number: 7 }], catSat: 123 }))
      .toEqual([
        { key: ID_A, label: 'Cat #42', href: '/cat/42' },
        { key: ID_B, label: 'Cat #7', href: '/cat/7' },
      ]);
  });

  it('keeps a numbered cat and folds the unnumbered one into the sat-link fallback', () => {
    expect(catAssetLinks({ catIds: [ID_A, ID_B], cats: [{ catId: ID_A, number: 0 }, { catId: ID_B, number: null }], catSat: 555 }))
      .toEqual([
        { key: ID_A, label: 'Cat #0', href: '/cat/0' },
        { key: ID_B, label: 'A cat, number unknown', href: 'https://cat21.space/sat/555' },
      ]);
  });

  it('treats a scan without `cats` as all unnumbered: one sat-linked entry with the count', () => {
    expect(catAssetLinks({ catIds: [ID_A, ID_B], catSat: 9 }))
      .toEqual([{ key: `${ID_A},${ID_B}`, label: '2 cats, numbers unknown', href: 'https://cat21.space/sat/9' }]);
  });

  it('without a sat (notice / warnings), the unnumbered cats are the count as plain text, never their id', () => {
    expect(catAssetLinks({ catIds: [ID_A, ID_B], cats: [{ catId: ID_A, number: 3 }, { catId: ID_B, number: null }] }))
      .toEqual([
        { key: ID_A, label: 'Cat #3', href: '/cat/3' },
        { key: ID_B, label: 'A cat, number unknown', href: null },
      ]);
    const labels = catAssetLinks({ catIds: [ID_A, ID_B] }).map((l) => l.label);
    expect(labels).toEqual(['2 cats, numbers unknown']);
    expect(labels.join(' ')).not.toContain(ID_A);
  });

  it('returns nothing for a coin without cats', () => {
    expect(catAssetLinks({ catIds: [], cats: [], catSat: null })).toEqual([]);
  });
});
