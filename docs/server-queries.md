# Server queries of cat21.space

Every query the frontend and the backend send to a server, what the server answers for a known, an unknown and an invalid item, and the regtest test that proves our code reads that answer. "open" means no regtest test asks for that case.

The answers were read from our own production servers on 2026-12-22 (GET only, plus one refused `POST /api/tx`). "not read" means the answer was not asked for.

## Two Esplora servers

Production reads rbitcoin's Esplora, regtest runs electrs. They differ for an unknown transaction:

| Query | rbitcoin (production) | electrs (regtest) |
|---|---|---|
| `GET /tx/<unknown>/outspend/<n>` | 404 `Transaction not found` | 200 `{"spent":false}` |
| `GET /tx/<known>/outspend/<vout out of range>` | 200 `{"spent":false}` | not read |
| `GET /tx/<unknown>/status` | 200 `{"confirmed":false}` | not read |
| `GET /tx/<no txid>`, `GET /tx/<no txid>/outspend/<n>` | 404, empty body | 400 |

A regtest test against electrs alone does not prove how our code reads rbitcoin.

## Frontend

| Query | Called from | Known | Unknown | Invalid | Regtest test |
|---|---|---|---|---|---|
| cat21-ord `GET /cat/<n>` | `OrdApiService.getCurrentOwner` | 200 | 404 `null` | 404 `null`, 400 text for `NaN` | known: cat page in the e2e lanes; unknown: gallery lane; invalid: open |
| cat21-ord `GET /inscriptions/block/<h>[/<page>]` | `OrdApiService.getBlock` | 200 | 200, empty lists | 400 text | known, block without cats, unknown, invalid, second page: gallery lane |
| cat21-ord `GET /address/<a>` | `OrdApiService.getAddress`, `getAddressPolled` | 200 | not read | 400 text | known, address without cats, invalid: gallery lane |
| cat21-ord `GET /sat/<n>` | `OrdApiService.getSat` | 200 | 200, `address: null` | 400 text | known: sat unit lane; unknown, invalid: gallery lane |
| ord `GET /sat/<n>` | `OrdApiService.getSatInscriptions` | 200 | 200, empty `inscriptions` | 400 text | all: gallery lane |
| cat21-ord `GET /inscription/<key>` | `OrdApiService.getCat` | 200 | 404 `null` | 404 `null` | known: transfer, bid lanes; unknown, invalid: never asked, the cat id comes from cat21-ord or our backend |
| cat21-ord `GET /output/<outpoint>` | `OrdApiService.getOutput`, `getCatsAtOutput` | 200 | 404 text | 400 text | known: bid lanes; unknown, invalid: open |
| Esplora `GET /tx/<txid>` | `CatUtxoLookupService.fetchEsploraTx` | 200 | 404 text | 404, empty body | known: transfer, bid lanes; unknown: watch-only spec of the gallery lane (electrs only); invalid: never asked, the link reader takes 64 hex digits only |
| ordpool backend `GET /api/v1/prices` | `PriceService` | 200 | does not apply | does not apply | stub only: regtest has no price source |
| own backend `GET /api/status` | start, details, SDK | 200, empty database: `lastSyncedCatNumber: -1` | does not apply | does not apply | with cats, empty database: `cats.http.regtest.spec.ts` |
| own backend `GET /api/cats/numbers/<per>/<page>` | SDK | 200, empty database: empty `catNumbers` | does not apply | size out of range: 200 with 1 to 100; no number: 400 JSON | all: `cats.http.regtest.spec.ts` |
| own backend `GET /api/cat/<n>` | details, `CatUtxoLookupService` | 200 | 404 JSON | 400 JSON | all: `cats.http.regtest.spec.ts` |
| own backend `GET /api/cat/<n>/image.webp`, `image.svg` | gallery, viewer, orderbook | 200 | 404 JSON | 400 JSON | all: `cats.http.regtest.spec.ts` |
| own backend `GET /api/cats/search/<per>/<page>` | start, search | 200 | 200, empty `catNumbers` | 400 JSON | all: `cats.http.regtest.spec.ts` |
| own backend `GET /api/cats/search/random` | search | 200 | 404 JSON | 400 JSON | all: `cats.http.regtest.spec.ts` |
| own backend `GET /api/cats/debug/samples-by-feerate` | debug colours | 200 | 200, `catNumber: null` | 200, left out of the list | all: `cats.http.regtest.spec.ts` |
| own backend `GET /api/v1/asks/<per>/<page>` | orderbook | 200, without asks: `total: 0` | does not apply | no number: 400 JSON | all: `asks.http.regtest.spec.ts` |
| own backend `GET /api/v1/asks/cat/<n>` | `Cat21AskService.getAskForCat` | 200 | 200 `null` | 400 JSON | all: `asks.http.regtest.spec.ts` |
| own backend `POST /api/v1/asks`, `DELETE /api/v1/asks/cat/<n>` | `Cat21AskService` | 201, 204 | coin nobody knows: 400 `cat-not-found` | not the holder: `POST` 400 `not-current-owner`, `DELETE` 204 and the ask stays | all: `asks.http.regtest.spec.ts` |
| own backend `GET /api/v1/bids/outpoint/<txid>/<vout>` | `Cat21BidsService` | 200 | 200 `[]` | 400 JSON | all: `bids.http.regtest.spec.ts` |
| own backend `POST /api/v1/bids`, `DELETE /api/v1/bids/...` | `Cat21BidsService` | 201, 204 | buyer's coin nobody knows: 400 `psbt-buyer-input-unspendable` | coin worth less than the bid says: 400 `psbt-prevout-amount-mismatch`; `DELETE` by a stranger: 401 `session-address-mismatch` | all: `bids.http.regtest.spec.ts` |

The SDK sends the rest on the frontend's behalf, and its own list covers them: `/api/v1/fees/precise`, `/api/address/<a>/utxo`, `/api/address/<a>/txs/mempool`, `/api/tx/<txid>/hex`, `/api/tx/<txid>/outspend/<n>`, `POST /api/tx`, `/output` on both ords, cat21-ord `/inscription`, ord `/rune/<name>`. Fees are stub only on regtest.

## Backend

| Query | Called from | Known | Unknown | Invalid | Regtest test |
|---|---|---|---|---|---|
| cat21-ord `GET /cats` | `OrdClientService.getLatestCatNumber` | not read | does not apply | does not apply | known: `ord-client.service.regtest.spec.ts` |
| cat21-ord `GET /cat/<n>` | `OrdClientService.getCat` | 200 | 404 `null` | below zero: 404 `null`; no number: 400 text | known: `sync.service.mint-value.regtest.spec.ts`; unknown, invalid: `ord-client.service.regtest.spec.ts` |
| cat21-ord `GET /inscription/<key>` | `OrdClientService.getCatCurrentLocation` | 200 | 404 `null` | 404 `null` | known: `ord-client.service.regtest.spec.ts`, archiver specs; unknown, invalid: never asked, `/cat/<n>` answers first (`ord-client.service.regtest.spec.ts`) |
| cat21-ord `GET /output/<outpoint>` | `OrdClientService.getCatsAtOutput` | 200 | 404 text | 400 text | known, unknown: `ord-client.service.regtest.spec.ts`; invalid: never asked, the SDK refuses the txid (`ord-client.service.regtest.spec.ts`) |
| cat21-ord `GET /r/blockheight` | `OrdClientService.getBlockHeight` | 200 | does not apply | does not apply | known: `ord-client.service.regtest.spec.ts` |
| cat21-ord `GET /r/blockhash/<height>` | `OrdClientService.getBlockHash` | 200 | 404 text, read as `'unknown'` | never asked, the height comes from the table | known, unknown: `ord-client.service.regtest.spec.ts` |
| Esplora `GET /tx/<txid>/outspend/<n>` | `ElectrsClientService.getOutpointStatus`, `getSpendingTx` | 200 | see above | 404, empty body | all: `electrs-client.service.regtest.spec.ts` (electrs only); rbitcoin's recorded answers: `electrs-client.socket.spec.ts` |
| Esplora `GET /tx/<txid>` | `ElectrsClientService.getTxIo`, `getPrevout`, `txExists` | 200 | 404 text | 404, empty body | all: `electrs-client.service.regtest.spec.ts` (electrs only); rbitcoin's recorded answers: `electrs-client.socket.spec.ts` |
| Esplora `GET /blocks/tip/height` | `ElectrsClientService.getTipHeight` | 200, the height as text | does not apply | does not apply | known: archiver specs (electrs only); rbitcoin's recorded answer: `electrs-client.socket.spec.ts` |

## `funding-fetch.fixtures.ts` against the real answers

| Query | Fixture | Real server | Agrees |
|---|---|---|---|
| `outspend`, unspent coin | 200 `OUTSPEND_ANSWERS.unspent` | 200 `{"spent":false}` | yes |
| `outspend`, unknown transaction | 404 | rbitcoin 404, electrs 200 | yes, with production |
| `address/<a>/utxo`, address nobody set | 200 `[]`, invalid address 400 text | 200 `[]`, invalid address 400 text | yes |
| `output`, unknown | 404 text | 404 text | yes, the wording differs |
| cat21-ord `inscription`, unknown | 404 text | 404 `null` as JSON | status yes, body no |
| `POST /api/tx`, refused | 400 text | 400 text | yes |
| `fees/precise` | `preciseFeesFixture`, a recorded answer of the ordpool backend | 200, the same five fields | yes |
