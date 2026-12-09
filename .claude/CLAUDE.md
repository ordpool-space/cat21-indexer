# CLAUDE.md

Guidance for Claude Code in this repo. Two independent projects (no shared root install):

- **`backend/`**: NestJS 11 + Fastify + Drizzle ORM. Syncs cats from `ord.cat21.space`, computes traits via `ordpool-parser`, stores in MariaDB, serves a public REST API. Live at `backend2.cat21.space` (Cloudflare Tunnel to happysrv `127.0.0.1:3333`).
- **`frontend/`**: Angular 21 (zoneless, signal-first). The `cat21.space` public website: gallery, cat detail, SVG rendering, trait display.

E2E rules (data-testid first, click not `goto`, wait on states, regtest / wallet-load) live at [`~/Work/ordpool/E2E_BEST_PRACTICES.md`](../../E2E_BEST_PRACTICES.md). Read it before touching a spec.

## RULE: The source-to-code mappings are binding

- These mappings are binding. Code follows them. Deviations and changes only with the maintainer's explicit yes. Read the mapping before any change in its area.
- [`docs/cat21-mapping.md`](../docs/cat21-mapping.md): the sync from cat21-ord (fields, mint value, sat, numbering), category via the parser's `deriveCategory`, the cat image, the rarity order of `/api/cats/numbers`, and the frontend's cat21-ord client (block pages, nullable fields).
- The same rows are data in `backend/src/mapping/cat21-mapping.ts`; `cat21-mapping.spec.ts` fails CI when the doc and the table disagree or a referenced symbol or test is gone. Change both in one commit.

## Quick Start

```bash
# Backend (needs MariaDB; deploy-happyserver/HOWTO.md bootstraps the cat21 db+user; dev uses cat21/cat21/cat21)
cd backend && npm install && npm run start:dev  # port 3333, Swagger at /docs
# Frontend
cd frontend && npm install && npm start          # port 4221
```

## Backend reference

Tech: NestJS 11 + Fastify + `@fastify/helmet`; Drizzle ORM (schema-as-code in `src/modules/shared/drizzle/schema/`); MariaDB via `mysql2`; `ordpool-parser` for `Cat21ParserService.parse()`; Swagger at `/docs`. JSON columns use the local `jsonColumn<T>()` customType (`schema/json-column.ts`), NOT Drizzle's `json()`, which stringifies on write but does not parse on read under mysql2's prepared-statement protocol.

Config via `.env` (see `.env.example`): `DATABASE_URL` (`mysql://cat21:cat21@127.0.0.1:3306/cat21`), `ORD_API_URL` (default `https://ord.cat21.space`; prod loopback `http://127.0.0.1:8080`).

```bash
cd backend
npm run start:dev    # watch, port 3333
npm run build        # compile to dist/
npm run typecheck    # type check, no emit
npm run drizzle:gen  # generate a migration from the schema diff
npm run test         # Jest
```

Modules: `modules/shared/drizzle/` (connection + schema: cats, bids, listings, bids_archive, listings_archive), `modules/sync/` (polls ord, computes traits, inserts), `modules/cats/` (REST), `modules/bids/` + `modules/listings/` (marketplace).

Endpoints: `GET /api/status`, `/api/cat/:catNumber`, `/api/tx/:txHash`, `/api/cats/:itemsPerPage/:currentPage`, `/api/cat/:catNumber/image.svg`, `/api/cat/:catNumber/image.webp`, `/api/health`. Bids/listings under `/api/v1/`.

## RULE: Schema changes go through generated migrations, applied on boot

- Generate with `npm run drizzle:gen`; never use a `drizzle:push` flow.
- `DrizzleService.onModuleInit()` applies `migrations/` (`./migrations` in the build artifact, `../migrations` in dev) on boot and fails the process when a migration errors; with no migrations folder present it logs a warning and skips.
- A backend deploy that adds a migration runs DDL against prod on restart. Diff `backend/migrations` before shipping and state code-only vs schema-change.
Why: prod and dev stay in lock-step; a schema change is a deliberate step.

## RULE: Every endpoint and DTO field carries full Swagger docs

- `@Get`/`@Post`: `@ApiOperation`, `@ApiOkResponse`, `@ApiNotFoundResponse`, `@ApiParam` with examples.
- Every DTO field: `@ApiProperty({ description, example })`, real genesis-cat data preferred. Enums list values via `enum:`. Optionals use `@ApiPropertyOptional` and say when null.
Why: the API is public; third parties depend on it. The frontend's OpenAPI client is generated from it.

## RULE: Every backend route sets its own Cache-Control

Cloudflare respects origin headers (edge: use header if present else bypass; browser: respect origin TTL). Per response:
- Immutable (single cat, images): `public, max-age=86400, s-maxage=31536000, immutable` (browser 1 day, edge 1 year purgeable, no revalidation).
- Dynamic (status, lists, health): no header, so Cloudflare bypasses.
- Errors (404, 500): `no-store`.
Why: a missing header on a 404 is a cache-poisoning hole (a not-yet-synced cat's 404 cached at the edge). Never expose a route without setting this.

## RULE: The backend imports the SDK's lean server-facing subpaths, never `/core`

- `validateCat21BuyOfferPsbt`, `verifyBip322Signature`, `MAX_ASK_SATS` from `ordpool-sdk/cat21-validation`; `buildCat21SessionMessage`, `checkSessionValidity` from `ordpool-sdk/cat21-session`; `Network` from `ordpool-sdk/network`.
- tsconfig `paths` aliases point at the subpath `dist/*.d.ts` (compile-time types); Node and jest resolve the runtime `require` condition to `dist-cjs`.
- Do NOT import `ordpool-sdk/core`: its graph reaches the wallet signers and pulls `sats-connect`, which the backend does not install, and it is ESM (`nest build` TS2307, `require` ERR_MODULE_NOT_FOUND).
Why: the SDK ships a CJS emit only behind its `require`-conditioned subpaths (`cat21-validation`, `cat21-session`, `network`, `funding-view`, `testing`); the backend uses the first three at runtime and `testing` in specs. Ref: pins `77a7633`+ (SDK), `51f3c8a` (backend).

## RULE: Bumping the `github:` SDK/parser sha needs a forced clean re-resolution

- `npm pkg set` the sha (and the `@scure/btc-signer` version if the peer range moved) in the SAME change; a `package.json` edit alone does not move the lockfile.
- `npm install github:ordpool-space/ordpool-sdk#<sha>` to force it, then `rm -rf node_modules/ordpool-sdk .angular/cache`.
- Verify ON DISK, never from package.json: lockfile resolved sha, installed `@scure/btc-signer` version, the INSTALLED sdk's peer range, and diff one known file against the sha. `node_modules/ordpool-sdk/package.json` carries a fixed `"version": "0.1.0"` and no `_resolved`, so it cannot tell you the sha.
- Frontend and backend pin the sha separately and can dedupe `@scure/btc-signer` down a shared range; pin it exactly (`1.6.0`) to stop that.
- Pin the FULL 40-char sha, never the short form: short resolves on npm but pnpm cannot see an ancestor sha (it fails `git ls-remote`). Both cat21-indexer package.jsons pin the full sha.
Why: npm serves stale git resolutions from cache; the on-disk check is the only proof. Full rule: workspace HQ "Pinning a sha pins neither what it runs against nor, sometimes, itself" + the full-sha ruling `5c6e915`.

## Frontend reference

Tech: Angular 21 (zoneless, signal-first, standalone); Bootstrap 5.3 + ng-bootstrap; OpenAPI client generated from the backend Swagger. No direct `ordpool-parser` dep: cat SVGs come from `GET /api/cat/:catNumber/image.svg` (backend computes once at sync, edge-cached a year).

```bash
cd frontend
npm start                     # dev, port 4221
npm run build                 # production build
npm run generate:api-client   # regenerate the API client from the backend Swagger
```

Components: `start/` (homepage + gallery), `details/` (single cat), `cat21-viewer/` (SVG + trait table), `layout/header/`, `layout/family-footer/`, plus one directory per route below. Routes (`app.routes.ts`): `/`, `/cats/:itemsPerPage/:currentPage`, `/cat/:catNumber`, `/address/:address`, `/block/:blockHeight[/:page]`, `/sat/:sat`, `/search[/:currentPage]`, `/orderbook[/:itemsPerPage/:currentPage]`, `/about`, `/debug/colors`, and `/dashboard` with `cats`, `mint`, `transfer`, `trade`, `trade/make`, `trade/accept`.

## RULE: Keep useful comments (JSDoc and "why" inline)

- Trim bombast/LLM-speak/before-after history INSIDE a comment; the block stays.
- Category-band sourcing, rarity citations to `CAT21-RARITY-SCORE.md`, and sync-loop fire-and-forget rationale are not reconstructable from code.
Ref: workspace HQ "Keep JSDoc and "why" comments in every cleanup pass".

## RULE: cat21.space is a custom orange theme with dark body text

Palette: Bitcoin orange `#FF9900` (`$bitcoin`/`$body-bg`, page background), ink `#282828` (`$body-color`, body text AND headings on orange; also the dark popup surface), white `#fff` (header nav+logo, pixel-button chrome, all text inside dark popups), danger `#dc3545`/`#f8d7da`.

- ALL text on the orange ground is dark ink, headings included (`h1`-`h4` take `color: inherit`), because white on `#FF9900` is 2.14:1 (fails WCAG AA at any size, below the 3.0 large-text bar) and `#282828` on it is 6.89:1. Do NOT restore white headings on orange.
- Mechanism: `$body-color: #282828` (`_adjust-bootstrap.scss`); `h1,h2,h3,h4 { color: inherit }` (`styles.scss`); surface-aware `color: inherit` on anything rendered on BOTH orange and a dark popup (`strong`, `a`, `.tool-card`, `pending-cats`). Never hardcode `color: white` on a shared/body element.
- White stays white: pixel headings, header nav+logo, pixel-button chrome (`.category-tab`, `.page-link`, `.pixel-select`, `.wallet-button`, `.trait`, fee tiles), everything inside dark popups. Dark popups (connect modal, connected-wallet popover) set `#282828` via `--bs-modal-*`/`--bs-popover-*`, not `$body-color`.
- Active/selected: white fill, orange text for nav/tabs/buttons, but dark `#282828` where a value must be read precisely (selected fee tier), since orange-on-white is also 2.14:1.
Known residual (by choice, not a bug): inactive fee-tier rates + manual input are white control-chrome; only the selected tier is dark-on-white.
<!-- long-rule: load-bearing colour decision table + don't-revert list -->

## RULE: Don't use Bootstrap semantic surface vars for normal-site panels

- The app sets `data-bs-theme` nowhere, so semantic vars resolve to light-mode defaults (`--bs-tertiary-bg` = `#f8f9fa`). A bare surface var under the site's colours renders white-on-near-white or dark-on-dark.
- Use the orange pattern for in-page panels: `background: transparent` + `border: 2px solid #fff`, text inherits the dark ink (`color: inherit`), as the dashboard/mint/trade cards do. Paired `*-bg-subtle` + `*-text-emphasis` on one element is safe.
- Dark surfaces are for popups only (`#282828` via `--bs-modal-bg`/`--bs-popover-bg`), a deliberate popup treatment. Do not extend dark onto in-page panels.
Why: a "cleanup" swapping panels for `var(--bs-tertiary-bg)` reintroduces the near-white-on-white bug. Sibling cubes uses `data-bs-theme="dark"`; that is its design, not the fix here.

## RULE: SingleAddressNote goes on screens where the connected wallet RECEIVES a cat

- `usesSingleAddress()` (gate) + `singleAddressCaveat()` (sentence) via `SingleAddressNote`. Shown on mint (cat arrives) and make-offer (buyer, lands on accept). Not shown on accept-offer (seller, cat leaves) or transfer (sending).
- Read the direction, not the verb. `walletCustodyCaveat()` is `@deprecated` in the SDK; do not use it.

## RULE: Never spend an asset to the miners by accident (funding safety)

- The SDK decides, the page renders its status. Clean coin covers: `auto`, silent auto-pick. Only a coin whose assets the scan NAMED covers, separate-address wallet: `asset-notice` (notice names the assets, CTA enabled, proceed). Otherwise `expert-required` (CTA disabled, picker open), worded by `expertRequiredCause`: `named-assets` (one-address wallet) lists the assets via `FundingAssetList`; `unnamed-assets` and `unknown-content` (any wallet) say the scan could not name, or could not check, what the covering coins hold.
- The page spends and shows the snapshot's `resolvedFundingUtxo` (the recommendation on BOTH `auto` and `asset-notice`, a person's pick while it covers) and gates the CTA on `resolvedFundingStatus` (`ready` or `asset-notice`); it never matches outpoints itself. A pick the SDK replaced is named from `droppedSelection` (`DroppedSelectionNotice`). Topology is `'derive'`d from the wallet, never a hardcoded wallet list.
- The picker's ★ recommended marks the SDK's coin only on `auto` and `asset-notice`; on `expert-required` `recommendedOutpoint` is null, because that coin is the one the SDK refuses to spend.
- What cat21.space's own picker must offer (a DELIBERATE duplicate of HQ's clause, not a copy to dedupe: HQ answers "what every surface must do", this answers "what cat21.space must do", so a future divergence is a decision, not drift): the coin picker stays REACHABLE at all times, including the clean-covers happy path where the user is just not pushed through it. It NAMES the assets exactly (inscription, rune, cat number, rare sat, each linked), marks the RECOMMENDED coin, and lets the user override.
Ref: workspace HQ HARD RULE "Never let a user spend an asset to the miners by accident"; SDK `funding-safety.ts`. Unit: `mint-funding-warnings.spec.ts`, `transfer-funding-warnings.spec.ts`, `make-offer-funding-warnings.spec.ts` (one cause per case, text and CTA asserted separately), and the three `*-dropped-selection.spec.ts`. Lanes: `cat21wallet-mint-assetnotice-regtest.e2e.spec.ts`, `cat21wallet-transfer-offer-assetnotice-regtest.e2e.spec.ts`, `funding-guard-inscription-regtest.e2e.spec.ts`, `funding-guard-one-address-unisat-regtest.e2e.spec.ts` (one-address wallet: mint, transfer and make-offer blocked, the notice names the asset, the picker offers the deliberate pick).

## RULE: The funding-coin fee column is mandatory on every picker surface

- The shared `<app-utxo-picker>` (mint, transfer, make-offer) renders a per-coin fee column, keyed by `outpointKey`, from the snapshot's `candidateFees: CandidateFeeRow[]` (SDK `207338a`+): `feeByOutpoint = new Map(candidateFees.map(f => [outpointKey(f), f]))`.
- Three states from the SDK's `absorbedSubDustSats`, NEVER re-derived: `0` = normal (emits change); `> 0` = dust-fold over-pay (pickable, FLAG it, 7-13% band); `null` (finalFeeSats also null) = unavailable, greyed, reason names the rate ("can't fund at this rate"). Read via `classifyCandidateFee`. Never render null as 0/free/dash.
- Snapshots also carry `fundingRequirementSats` (feasibility floor) + `fundingPreferredSats` (change-headroom target); you need both. Wire `fundingRequirementSats` as `autoScan`'s `minValueSat` so the scanner skips un-fundable dust.
- cat21 has no inscribe surface. If one is added, bind its fee to the orchestrator's `simulations[].preview` (commit/reveal split), NOT a `CandidateFeeRow`; inscribe reports `absorbedSubDustSats: null` even when it CAN fund, so ask the SDK to surface the fold rather than deriving it.
Why: the fee genuinely differs per coin (sub-dust change folds into the fee), so the smaller coin often over-pays; a picker without it misleads. On a dirty-only pool the RECOMMENDED coin can itself over-pay (best-fit is against the requirement), so ★ and over-pay show on one row: that is correct, do not hide it.
<!-- long-rule: three-state field contract + snapshot fields -->

## RULE: Rune rows render via `formatRunePile` and cache only settled answers

- Render a rune as its ord-style balance (`formatRunePile`) + name, linked to the ETCHING tx: `ordpool.space/tx/<etchingTxid>?artifact=<runeName>`.
- `lookupRuneEtching` caches `etched` and `not-etched` FOREVER (so UNCOMMON•GOODS never re-asks); NEVER cache `unknown` / `unavailable`. Balance uses `BigInt(n)`, not `String(n)`, with a throw-safe fallback to the bare name.
Files: `shared/rune-row-label.ts`, `shared/rune-etching.service.ts`, `shared/funding-asset-links.ts` (`inscriptionReviewLink` + `runeEtchingReviewLink`). Ref: workspace HQ / FAMILY_UX `formatRunePile` rule.

## RULE: Fee-column presentation is one family shape (cat21 + ordpool + cubes)

- Money shape `<n> sat (<fiat>)`, no tilde, sats space-grouped, fiat half OMITTED when no rate is known (never 0, never a dash). Every site formats through the SDK: `formatSatsWithUsd` on cat21/cubes, `formatSatsWithFiat` with mempool's live rate and currency on ordpool. Same shape, each its own rate source.
- Assets render on a SECOND LINE under the coin row (named + linked), not in the badge: badge says DIRTY, line says WHAT.
- RECOMMENDED coin: mark in place, keep the value sort, do NOT sort it to the top (the reader must see the cheaper row is cheaper for a reason).
- Commit+reveal qualifier is per-surface (inscribe-type only), trailing: `fee 4 750 sat (commit + reveal)`. Mint omits it (one tx).
- Contrast is measured PER-GROUND with an alpha-compositing helper (`measuredTextContrast`), re-measured on orange/dark/ordpool separately; a colour valid alone can fail a pairing.
Ref: FAMILY_UX `127a8d6`. "One shape" is a spec, not one component (ordpool hand-rolls its pickers).

## RULE: setWallet re-emission must not re-fetch on an unchanged wallet

- `WalletService.connectedWallet$` is a bare `BehaviorSubject`; `onAccountChange` (Xverse + cat21-wallet fire it repeatedly) re-emits the same wallet as a new object. The four wallet-driven pages (mint, transfer, make-offer, accept-offer) bind it via `toSignal` + an `effect` calling `orch.setWallet`.
- The SDK guards this (`setWallet` is a no-op when `sameWallet` matches, full-tuple identity), so keep the pin at `d42f028`+. Do not add a page-side `distinctUntilChanged`; redundant with the central guard.
- Guarded by `mint-wallet-reemit.spec.ts` (real orchestrator): asserts `setWalletSpy` called 2x AND `getUtxos` 1x on a re-emission. Do NOT delete it: ours is the only repo whose lanes exercise the guard (ordpool keeps its own page dedupe).
Why: unguarded, a re-emission flips `state:'loading-utxos'` and tears the picker/CTA/summary out of the DOM for a frame, losing a click. Intermittent, money-path.

## RULE: Coordinate the SDK-owned SHARED shape here; report gaps, don't re-derive

- `CandidateFeeRow { txid; vout; finalFeeSats: number|null; vsize: number|null; absorbedSubDustSats: number|null }` + `outpointKey(u)` are SDK-owned (root + `/core`). Re-deriving the three-state policy per surface is three chances to drift (a usable coin shown unavailable, an over-payer shown clean).
- The blocked-notice reason sentences come from the SDK's `walletActionNotice`; fix register there, not here.
- When a consumer needs something the shared layer lacks, report it to the ordpool-sdk coordinator so all three surfaces get it at once.

## RULE: The seam / mock-vs-real-ord test rules are family-wide

- Assert the dirty-only PREMISE at setup with the remedy in the failure text (a fixed-seed wallet accumulates across local runs; E2E_BEST_PRACTICES "A fixed-seed wallet cannot produce a dirty-ONLY pool twice on one chain").
- A mocked `/output` lane never exercises the real scan, so keep at least one real-ord lane (`funding-guard-inscription-regtest.e2e.spec.ts`, "No mock") as the classifier's only proof. Do not retire it (E2E_BEST_PRACTICES "A funding coin is not clean because you just created it").
- `cat21-mint-regtest.e2e.spec.ts` + `cat21wallet-mint-regtest.e2e.spec.ts` fund via `sendtoaddress` but install a context-level `**/output/*` -> `CLEAN_OUTPUT_BODY` mock, so that rule does not bite them. Do NOT "fix" them with `fundCommonSats`.
- Route clicks on re-rendering controls through `clickUntilEffect` (`ordpool-sdk/e2e`); a `{ clicks }` count proves a retry happened, never that it was needed (E2E_BEST_PRACTICES "A single click on a control that re-renders is not reliably one click").
Ref: `E2E_BEST_PRACTICES.md`, section "Funding guards" and the three rules named above. No spec sets a timeout of its own: wait on a state (`expect(locator).toBeVisible()`) under the runner's 30 s per-wait bound, and race a popup that may not come against the state that means it is not coming (`raceApprovalPopup`). `isVisible({ timeout })` ignores its timeout.

---

## Angular 21 coding standards (frontend)

Follow strictly.

### Privacy: no external CDN

All fonts/libraries/assets self-hosted via npm. Never Google Fonts CDN (use `@fontsource/*`), never cdnjs/unpkg/jsdelivr, never hotlink. External requests leak user IP/UA to third parties.

### Signal-first (zoneless)

- `signal()` writable; `computed()` derived read-only (no side effects, no writes); `effect()` procedural on change (may set signals); `linkedSignal()` writable, resets when source changes; `rxResourceFixed()` async with status/reload/cancellation.
- Use `input()`/`output()` not decorators, `inject()` not constructor injection, `computed()` for derived state, native control flow (`@if`/`@for`/`@switch`) not `*ngIf`/`*ngFor`/`*ngSwitch`.
- `NgOptimizedImage` for static images. `[class.foo]` not `ngClass`, `[style.color]` not `ngStyle`, `host: {}` not `@HostBinding`/`@HostListener`.
- `ChangeDetectionStrategy.OnPush` on every component. Never `standalone: true` (default) or empty `imports: []`.

### Naming (Angular 21+)

Files `feature-name.ts`/`.html`/`.scss` (no `.component`), classes `FeatureName` (no `Component` suffix). Existing old-convention files stay unless refactoring that component.

### Route params via `withComponentInputBinding()`

Route params flow into `input()` signals, no `ActivatedRoute`. Input name matches the route param exactly; `numberAttribute` transform for numeric params.

```typescript
export class Details {
  readonly catNumber = input(0, { transform: numberAttribute });
  catResource = rxResourceFixed({
    params: () => ({ catNumber: this.catNumber() }),
    stream: ({ params }) => this.api.getCat(params.catNumber),
  });
}
```

### Async: `rxResourceFixed()` only

Use `rxResourceFixed` from `src/app/shared/rx-resource-fixed.ts`, never Angular's `rxResource`/`resource`. It fixes: value resets to `undefined` on param change, `HttpErrorResponse` wrapped in `ResourceWrappedError`, `reload()` not clearing error state. Reactivity comes from `params`, not from reading signals inside `stream`. Signals: `.value()` (stable during loading), `.isLoading()`, `.error()`, `.reload()`.

### `linkedSignal()`

Use only when local state should reset on source change but stay editable (an editable copy of server data). Do not overuse.

### Services + RxJS

- `providedIn: 'root'` singletons, `inject()`, framework-agnostic methods returning Observables; drive view state in components via signals/resources.
- Never `firstValueFrom()` in services; keep observables and `toSignal()` in components. Prefer `rxResourceFixed()` over manual `switchMap`+`retry`+`catchError`.

### TypeScript

Never `any` (use `unknown` + type guards); strict mode; prefer inference; bracket notation for dynamic props (`data['property']`).

### Common pitfalls

`computed()` reading non-signals (convert with `toSignal()` first); reading signals in `resource.stream` expecting reruns (put them in `params`); setting signals in `computed()` (use `effect()`); `async` pipe under zoneless (read signals in templates).

### Accessibility

- Landmarks: `<header>`, one `<main>` per page, `<nav aria-label>`, `<article>`; never a `<div>` where a semantic element exists.
- Headings: one `<h1>`, no skipped levels, never for styling.
- Images: `alt` on informative, `alt=""` on decorative.
- Links/buttons: `<a>` for nav, `<button>` for actions; `rel="noopener"` on `target="_blank"`; `aria-label` when text alone is not descriptive.
- Loading: `aria-live="polite"` on async containers, `role="status"` on spinners, `role="alert"` on errors.
- Focus: never remove outlines; "Skip to content" first. Every route sets `title`.
- Scroll: use `SmartScrollService` (`shared/smart-scroll.service.ts`); Angular's `withInMemoryScrolling` is `disabled`.

### Forms (future)

Forms use Signal Forms, not Reactive or Template-driven. `shared/fees-picker` and `debug-colors` still use template-driven `FormsModule`; move them when touched.

---

## Dependency: ordpool-parser

Only the backend depends on it (`Cat21ParserService.parse()` at sync). Pin is a GitHub sha, bumped by updating the hash:

```jsonc
"ordpool-parser": "github:ordpool-space/ordpool-parser#<commit-sha>"
```

Local dev: `npm run build && cd dist && npm link` in `ordpool-parser/`, then `npm link ordpool-parser` in `backend/`.
