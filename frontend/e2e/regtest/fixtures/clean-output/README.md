# Captured `/output` answers for a clean coin

Real answers, captured 2026-12-09 09:52 UTC with a plain GET (`Accept: application/json`), unedited. They give the mint specs' "this funding coin carries nothing" mock a shape that a real index produced.

| File | Request |
|---|---|
| `cat21-ord-output.json` | `GET https://ord.cat21.space/output/4c6f937fd7121f84527b7b963d1f19c54a442b29800f8780f9ea6f882b5e5a44:0` (cat21-ord, `--index-cat21`): `indexed: true`, `cats: []`, one sat range |
| `ord-output.json` | `GET https://ord.ordpool.space/output/4c6f937fd7121f84527b7b963d1f19c54a442b29800f8780f9ea6f882b5e5a44:0` (our ord instance): `indexed: true`, `inscriptions: []`, `runes: {}`, the same sat range |

A mainnet P2WPKH output, unspent at capture, three confirmations. The SDK's `classifyUtxoContent` over the pair answers `clean: true`, `indexed: true`, `rarityChecked: true`, no rare sat.
