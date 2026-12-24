# CAT-21 source-to-code mapping (cat21-indexer)

Binding. The code follows this mapping; a change to it, or a new deviation, needs the maintainer's explicit yes. Read it before changing the sync, the cat columns, the category or rarity endpoints, or the cat21-ord client of the frontend.

The same rows live as data in [`backend/src/mapping/cat21-mapping.ts`](../backend/src/mapping/cat21-mapping.ts). `backend/src/mapping/cat21-mapping.spec.ts` fails CI when the two disagree (IDs, network, deviation, code files, test files) and when a referenced code symbol or test title no longer exists.

Only rows whose code lives in this repo are here. Trait, colour, category and rarity rules live in the frozen parser and its lore doc (`ordpool-parser/CAT21-RARITY-SCORE.md`); this repo consumes them and never derives them again.

## Sources

| Source | Where | Version |
|---|---|---|
| CAT-21 spec | `ordpool-space/cat21` `README.md` | `f17b5af` |
| Protocol indexer and its JSON API | `ordpool-space/cat21-ord` (`src/index.rs`, `src/index/updater/inscription_updater.rs`, `src/subcommand/server.rs`) | `f11b6073` |
| Traits, SVG, category bands | `ordpool-space/ordpool-parser` (`src/cat21/`, `deriveCategory`) | backend pin `8f2dbd6bd4e98de4546ea5a1ca0fb90378f8c432` |
| Mint transaction outputs | Esplora `GET /tx/<txid>` of our rbitcoin | `ELECTRS_SOCKET_PATH` |

The code column names files; the code table names the exact symbol in each file, so no line number can go stale.

## Rows

| ID | Source prescribes | Our code | Network | Deviation | Test |
|---|---|---|---|---|---|
| CAT-01 | One category per cat, the smallest band its number falls under: `deriveCategory(catNumber)` (parser `cat21-category.ts`, lore in `CAT21-RARITY-SCORE.md`) | `backend/src/modules/sync/sync.service.ts` | all | none | `backend/src/modules/sync/sync.service.spec.ts` |
| IDX-01 | Traits are the parser's output for (txid, block hash, fee, weight) | `backend/src/modules/sync/sync.service.ts` | all | none | `backend/src/modules/sync/sync.service.spec.ts` |
| IDX-02 | Fee rate = fee / (weight / 4), the input the parser colours with | `backend/src/modules/sync/sync.service.ts` | all | none | `backend/src/modules/sync/sync.service.spec.ts` |
| IDX-03 | The mint assigns the cat to the first sat of the first output of the mint transaction (README.md:45). ord's JSON `value` is the value of the output at the cat's CURRENT satpoint (`index.rs` `get_inscription_info`, `value: output.as_ref().map(...)`), which changes whenever the cat moves | `value` is vout[0] of the mint tx, read from electrs at sync; migration 0015 resets the column and the boot-time backfill refills it; a cat with `value` null is never cached immutably; cat21.space shows Mint Price = `value` + fee and hides it while `value` is null: `backend/src/modules/sync/sync.service.ts`, `backend/src/modules/cats/cats.controller.ts`, `frontend/src/app/cat21-viewer/cat21-viewer.ts` | all | fixed: ord's current-output value is never stored (for cat #68 it is 3 079 999 884 264 sats, the mint output 2 312) | `backend/src/modules/sync/sync.service.spec.ts`, `backend/src/modules/sync/sync.service.mint-value.regtest.spec.ts`, `backend/src/modules/cats/cats.controller.spec.ts`, `frontend/src/app/cat21-viewer/cat21-viewer.spec.ts`, `frontend/src/app/details/details.spec.ts` |
| IDX-04 | README.md:45 puts the cat on the first sat of output 0. ord's `minted_by` is the address of output 0 (`index.rs`, `transaction.output.first()`), null when its script has no address | `mintedBy` = ord's `minted_by`: `backend/src/modules/sync/sync.service.ts` | all | deliberate: the indexer mirrors ord. With a zero-value output 0, ord puts the cat on the first sat of the next non-empty output while `minted_by` still names output 0; null means "no address" (OP_RETURN, P2PK, bare multisig), not "the cat is free". No mainnet occurrence is known | `backend/src/modules/sync/sync.service.spec.ts` |
| IDX-05 | ord's `sat`, `height`, `block_hash`, `fee`, `weight`, `size`, `timestamp`, `number` | copied field by field: `backend/src/modules/sync/sync.service.ts` | all | none | `backend/src/modules/sync/sync.service.spec.ts` |
| IDX-06 | Cat numbers are contiguous (ord's blessed counter, README.md:59 "lower numbers can never be assigned again") | the sync stops at the first cat ord cannot resolve and retries it: `backend/src/modules/sync/sync.service.ts` | all | none | `backend/src/modules/sync/sync.service.spec.ts` |
| IDX-07 | The cat image is the parser's `getImage()` | `backend/src/modules/cats/cats.service.ts` | all | none | `backend/src/modules/cats/cats.service.spec.ts` |
| MISS-02 | ord's `sat` is an `Option`: an unbound cat (input 0 of value 0, `inscription_updater.rs` `unbound: input_value == 0`) has none | `sat` nullable in the schema, migration 0015 and the ord types; the cat page shows "none" without a sat link: `backend/src/modules/shared/drizzle/schema/cats.ts`, `backend/migrations/0015_mint_value_and_nullable_sat.sql`, `frontend/src/app/cat21-viewer/cat21-viewer.html` | all | fixed: a cat without a sat is stored with `sat` null | `backend/src/modules/sync/sync.service.spec.ts`, `backend/src/modules/sync/sync.service.mint-value.regtest.spec.ts`, `frontend/src/app/cat21-viewer/cat21-viewer.spec.ts` |
| PROTO-05 | ord numbers a cursed cat (a recat before the network's jubilee height) negatively, `-(n+1)` (`inscription_updater.rs`) | the sync walks `localMax + 1 .. remoteMax` and never requests a negative number: `backend/src/modules/sync/sync.service.ts` | mainnet: no cursed cat; regtest: recats below height 110 | deliberate: cursed cats are not indexed. Mainnet ord reports `cursed_cats: 0` | `backend/src/modules/sync/sync.service.spec.ts` |
| RAR-11 | `GET /api/cats/numbers?sort=rarity` orders by the per-category `rarityRank`, NULL last, ties by `catNumber`, so the categories interleave | `backend/src/modules/cats/cats.service.ts`, and its Swagger text in `backend/src/modules/cats/cats.controller.ts` | all | fixed: the Swagger text describes the per-category order | `backend/src/modules/cats/cats.service.spec.ts` |
| RAR-12 | The search filter `genesis` matches the genesis trait (parser: `catHash[0] === 79`), which many cats carry; the Genesis Cat is cat #0 alone | `backend/src/modules/cats/dto/cat.dto.ts` | all | fixed: the comment names the trait | `backend/src/modules/cats/cats.service.search.spec.ts` |
| ORD-01 | cat21-ord routes a block page as a path segment, `/inscriptions/block/{height}/{page}` (`server.rs`); a `?page=` query is ignored | `frontend/src/app/shared/ord-api.service.ts` | all | fixed: the page goes into the path | `frontend/src/app/shared/ord-api.service.spec.ts`, `frontend/src/app/block/block.spec.ts` |
| ORD-02 | cat21-ord sends `Option` fields as null: `cat_numbers` without `--index-cat21`, `sat_ranges` for a spent or unindexed output, `sat` for an unbound cat (`server.rs`, `index.rs`) | the response types say so: `frontend/src/app/shared/ord-api.service.ts`, `backend/src/modules/sync/ord-client.service.ts` | all | fixed: the types are nullable where ord's are | `frontend/src/app/block/block.spec.ts` |
| ORD-03 | `/cats` lists inscription ids newest first; cat21-ord rewrites `/cats` onto `/inscriptions` (`server.rs`) | the sync's remote tip is the number of `ids[0]`: `backend/src/modules/sync/ord-client.service.ts` | all | none | `backend/src/modules/sync/ord-client.service.spec.ts` |

## Branches per variant

- Network: the sync, the category and the rarity code do not branch on the network. `BACKEND_NETWORK` is read by the bids module only.
- A cat with or without a sat (MISS-02): the cat page links the sat or shows "none".
- A cat whose mint value is known or not yet read (IDX-03): the cat page shows Mint Price or hides the row; the sell modal pre-fills the ask or leaves it empty.
- The Genesis Cat (#0): the cat page shows its lore price of 21 BTC and no Mint Price.
- Block page 0 or a later page (ORD-01): the bare route or the page segment.

## Deliberate deviations

- IDX-04: `mintedBy` follows ord's `minted_by`, including the zero-value output 0 edge case.
- PROTO-05: cursed (negative-numbered) cats are not indexed.
