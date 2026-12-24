import { ChangeDetectionStrategy, Component, computed, effect, inject, input, numberAttribute, signal, TemplateRef, viewChild, linkedSignal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { Router, RouterLink } from '@angular/router';
import { NgbModal, NgbModalRef } from '@ng-bootstrap/ng-bootstrap';
import { EMPTY, from } from 'rxjs';
import {
  buildAcceptBidQueryParams,
  buildAskQueryParams,
  buildTransferQueryParams,
  CatOutpoint,
  CatUtxoContent,
  CatUtxoRefusedError,
  formatSatAmount,
  formatSatsWithUsd,
  bidAcceptRefusal,
  readBidCatUtxo,
  UtxoContentScanner,
  WalletCapability,
  WalletService,
  supportsCapability,
  ToldSentence,
  SentenceCount,
} from 'ordpool-sdk';

import { Cat21Viewer } from '../cat21-viewer/cat21-viewer';
import { CatSatAssets } from '../shared/cat-sat-assets/cat-sat-assets';
import { namesForWholeCoin } from '../shared/coin-names';
import { ApiService } from '../shared/cat21-api';
import { Cat21BidsService, PersistedCat21Bid } from '../shared/cat21-bids.service';
import { Cat21AskService, CreateAskError, PersistedCat21Ask } from '../shared/cat21-ask.service';
import { SIGN_IN_HINT } from '../shared/cat21-session.service';
import { buyLinkParams } from '../shared/buy-link';
import { parseCatOutpointFromParams } from '../shared/cat-outpoint-params';
import { CatUtxoLookupService } from '../shared/cat-utxo-lookup.service';
import { httpErrorBehind } from '../shared/http-error-behind';
import { OrdApiService } from '../shared/ord-api.service';
import { Money } from '../shared/money/money';
import { TypedSatsUsd } from '../shared/money/typed-sats-usd';
import { PriceService } from '../shared/price.service';
import { rxResourceFixed } from '../shared/rx-resource-fixed';
import { WalletConnect } from '../shared/wallet-connect/wallet-connect';
import { SentenceCounts } from '../shared/sentence-counts/sentence-counts';
import { WalletAsk } from '../shared/wallet-waiting-notice/wallet-ask';
import { OpenPublish } from '../shared/wallet-waiting-notice/open-publish';
import { RequestLeftOpen } from '../shared/wallet-waiting-notice/request-left-open';
import { WalletWaitingNotice } from '../shared/wallet-waiting-notice/wallet-waiting-notice';
import { DateTime } from '../shared/date-time';
import { AddressLink } from '../shared/address-link';
import { typedPrice, typedPriceError } from '../shared/typed-sats';

/**
 * Per-cat action button state.
 *
 * `enabled` = preconditions met, click will proceed.
 * `connect` = no wallet connected. Button rendered as disabled with a
 * "connect a wallet" tooltip so users discover the feature exists.
 * `not-owner` = wallet connected but not the current owner. Applies to
 * Sell and Send.
 * `owns-it` = wallet connected AND is the owner. Applies to Buy, you
 * can't buy a cat you already own.
 * `free` = cat is on an unspendable output (OP_RETURN, miner fee, or a
 * script that can never sign). No one can move it, sell, buy, and send
 * all become impossible actions rather than "for later" ones. Precedes
 * every other state; wins even before wallet-connect.
 * `unknown` = ord's owner lookup is loading OR errored, so we can't
 * decide isOwner honestly. Every action button downgrades to this
 * (not to `enabled` / `owns-it` / `not-owner`) rather than guess wrong.
 * A misclassified `enabled` for the actual owner meant they could
 * click "Buy" on their own cat when ord flaked. The unknown state
 * disables the button with an "owner lookup unavailable" tooltip.
 * `stale` = URL brought a `catTxid`/`catVout` intent from an ask
 * link, but the cat's current on-chain outpoint doesn't match. The
 * cat has moved since the link was created, the seller may have
 * already sold it to someone else. Only the Buy button downgrades
 * (Sell/Send are the current owner's actions, evaluated against
 * live ownership; a stale URL doesn't invalidate them).
 */
type ActionButtonState = 'enabled' | 'connect' | 'not-owner' | 'owns-it' | 'free' | 'unknown' | 'stale';

/**
 * What reading the cat's coin answered for an ask: the content when the
 * coin may be listed, the SDK's refusal sentence (with what it read) when an
 * accept would refuse it.
 */
type CatCoinCheck =
  | { state: 'ok'; content: CatUtxoContent }
  | { state: 'refused'; message: ToldSentence; content: CatUtxoContent | null; spent: boolean };

/**
 * Reads the cat coin through the SDK rule an accept applies
 * (`readBidCatUtxo`, ord's `wallet offer accept`). The ask sells the
 * whole coin, so the seller names everything the read lists
 * (`namesForWholeCoin`) and the whole rule runs on those names: unknown
 * content, runes, an empty coin, or anything that does not sit at offset 0
 * is refused. The refusal is a result here, not an error, because the page
 * shows it, in the SDK's sentence.
 */
async function checkCatCoin(target: { txid: string; vout: number }, scanner: UtxoContentScanner): Promise<CatCoinCheck> {
  try {
    const content = await readBidCatUtxo({ expectedSellerUtxo: target, expectedCatIds: null, expectedInscriptionIds: null }, scanner, 'ask');
    const refusal = bidAcceptRefusal(content, namesForWholeCoin(content, target) ?? { catIds: [], inscriptionIds: [] });
    if (refusal) throw new CatUtxoRefusedError(`${target.txid}:${target.vout}`, refusal);
    return { state: 'ok', content };
  } catch (err) {
    if (err instanceof CatUtxoRefusedError) return { state: 'refused', message: { text: err.userMessage, counts: err.userMessageCounts }, content: err.content, spent: err.code === 'outpoint-spent' };
    throw err;
  }
}

@Component({
  selector: 'app-details',
  templateUrl: './details.html',
  styleUrl: './details.scss',
  imports: [Money, TypedSatsUsd, AddressLink, SentenceCounts, WalletWaitingNotice, RequestLeftOpen, DateTime, RouterLink, Cat21Viewer, CatSatAssets, WalletConnect],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(window:keydown.ArrowLeft)': 'navigateNewer()',
    '(window:keydown.ArrowRight)': 'navigateOlder()',
  }
})
export class Details {
  private api = inject(ApiService);
  private ordApi = inject(OrdApiService);
  private router = inject(Router);
  private walletService = inject(WalletService);
  private modalService = inject(NgbModal);
  private catUtxoLookup = inject(CatUtxoLookupService);
  private askService = inject(Cat21AskService);
  private bidsService = inject(Cat21BidsService);
  private priceService = inject(PriceService);
  private scanner = inject(UtxoContentScanner);

  readonly catNumber = input(0, { transform: numberAttribute });

  /**
   * Query param `?ask=<sats>`, a seller's asking-price advertisement.
   * See workspace HQ "Bids can be shared in the wild".
   */
  readonly ask = input<string | undefined>(undefined);

  /**
   * Query param `?payTo=<address>`, the seller's PAYMENT address
   * from the sell modal. Forwarded to /dashboard/trade/make so the
   * buyer's place-bid form prefills the payment output destination.
   * NEVER derive this from the cat's on-chain owner (that's the
   * ordinals address; wrong context). See SDK HARD RULE "Never
   * derive a payment address from an on-chain lookup".
   */
  readonly payTo = input<string | undefined>(undefined);

  /**
   * Query params `?catTxid=<64hex>&catVout=<n>`, the cat UTXO
   * outpoint the seller's link was minted against. Forms the
   * seller's INTENT lock: if the URL brings these AND the cat's
   * current on-chain outpoint doesn't match, the cat has moved
   * since the link was created (someone else already bought/
   * transferred it) → the bid is void, Buy button downgrades to
   * `stale`. Legacy links without these params skip the check.
   */
  readonly catTxid = input<string | undefined>(undefined);
  readonly catVout = input<string | undefined>(undefined);

  readonly askSats = computed<number | null>(() => {
    return typedPrice(this.ask() ?? '');
  });

  catResource = rxResourceFixed({
    params: () => ({ catNumber: this.catNumber() }),
    stream: ({ params }) => this.api.catsControllerGetCatByNumber(params.catNumber),
  });

  /**
   * The cat could not be read, which says nothing about whether it exists. Only the indexer's own 404 (no such cat) and
   * 400 (the address names no number) say that.
   */
  readonly catLoadFailed = computed(() => {
    const error = this.catResource.error();
    return !!error && ![400, 404].includes(httpErrorBehind(error)?.status ?? 0);
  });

  /**
   * Active orderbook ask for THIS cat, if any. Fetches from the
   * cat21-indexer backend's GET /api/v1/asks/cat/:catNumber. The
   * backend answers null when there's no active ask, so the
   * template just uses `activeAsk()` truthy-check to render the
   * badge.
   *
   * The stale check is server-side (the archiver moves an ask to
   * the archive hourly once its cat moved with two confirmations), so
   * a present row is signed for the cat's outpoint as of the last
   * archiver run that could count that deep.
   */
  askResource = rxResourceFixed({
    params: () => ({ catNumber: this.catNumber() }),
    stream: ({ params }) => this.askService.getAskForCat(params.catNumber),
  });

  readonly activeAsk = computed<PersistedCat21Ask | null>(() => this.askResource.value() ?? null);

  /** Where the cat in the address is now. The resource keeps its last value while it loads the next, which is another cat's. */
  private readonly currentTarget = computed(() => {
    const target = this.currentTargetResource.value()?.target;
    return target?.catNumber === this.catNumber() ? target : null;
  });

  /** The cat's current outpoint, or null until `currentTargetResource` resolves. */
  private readonly currentOutpoint = computed<{ txid: string; vout: number } | null>(() => {
    const target = this.currentTarget();
    return target ? { txid: target.txid, vout: target.vout } : null;
  });

  /**
   * All active bids on the cat's CURRENT UTXO. Only fetched once the
   * current outpoint has resolved (bids are keyed on outpoint, not
   * cat number, a bid on cat #42 lives on whichever UTXO cat #42
   * lives on RIGHT NOW). Returns [] when the outpoint hasn't
   * resolved yet, when no bids exist, or on error (fail-quiet so a
   * bids-service outage doesn't break the details page).
   */
  bidsResource = rxResourceFixed({
    params: () => this.currentOutpoint() as { txid: string; vout: number },
    stream: ({ params }) => {
      if (!params) return EMPTY;
      return this.bidsService.getBidsForOutpoint(params.txid, params.vout);
    },
  });

  readonly activeBids = computed<PersistedCat21Bid[]>(() => this.bidsResource.value() ?? []);
  readonly hasBids = computed<boolean>(() => this.activeBids().length > 0);
  readonly highestBidSats = computed<number | null>(() => {
    const bids = this.activeBids();
    if (bids.length === 0) return null;
    // Bids come sorted DESC by price already, but be defensive.
    return Math.max(...bids.map((b) => b.bidSats));
  });

  /**
   * Query params for the "Accept this bid" link on each bid row.
   * Pre-fills the accept-bid page with the bid's PSBT + the cat
   * outpoint so the seller lands on a page with the bid already
   * parsed and just needs to click Sign.
   *
   * Only meaningful when `isOwner()` is true, the accept flow
   * requires the seller's ordinals key. Non-owners see the Accept
   * button hidden.
   */
  acceptBidQueryParams(bid: PersistedCat21Bid): Record<string, string> {
    return buildAcceptBidQueryParams({
      bidBase64: bid.psbtBase64,
      catOutpoint: { txid: bid.catTxid, vout: bid.catVout },
    });
  }

  /**
   * Query params for the "Buy" button on the active-ask badge.
   * Threads through everything the seller signed so place-bid's
   * stale-detection can compare against the cat's current outpoint
   *, an ask might have been archived in the ~hour window between
   * the seller's sign and the buyer's click.
   */
  readonly askBuyQueryParams = computed<Record<string, string> | null>(() => {
    const ask = this.activeAsk();
    if (!ask) return {};
    return buyLinkParams({
      catNumber: ask.catNumber,
      askSats: ask.askSats,
      sellerPaymentAddress: ask.payTo,
      catOutpoint: { txid: ask.catTxid, vout: ask.catVout },
    });
  });

  currentOwnerResource = rxResourceFixed({
    params: () => ({ catNumber: this.catNumber() }),
    stream: ({ params }) => this.ordApi.getCurrentOwner(params.catNumber),
  });

  /**
   * The cat's CURRENT on-chain outpoint (txid + vout). Used for two
   * purposes:
   *   1. Detecting stale ask links (compare against `linkedOutpoint()`
   *      from the URL).
   *   2. Pinning the seller's intent when THIS user opens the sell
   *      modal, the outpoint at modal-open time gets baked into
   *      `generatedPermalink()` so the shared link is self-invalidating
   *      once the cat moves.
   *
   * Uses the same lookup path (ord → esplora cross-check) as
   * place-bid's target resolution, one source of truth for "where does
   * this cat live right now". It starts from the mint `txHash` of the cat
   * `catResource` already loaded, so the page asks the indexer for the cat
   * once; without a loaded cat (still loading, or not found) it does not
   * start.
   */
  currentTargetResource = rxResourceFixed({
    params: () => {
      const cat = this.catResource.value();
      const catNumber = this.catNumber();
      // The cat in the address: while another one is still loaded, there is no target.
      if (cat?.catNumber !== catNumber) return null as unknown as { catNumber: number; txHash: string };
      return { catNumber, txHash: cat.txHash };
    },
    stream: ({ params }) => {
      if (!params) return EMPTY;
      return this.catUtxoLookup.getTargetByMintTx(params.catNumber, params.txHash);
    },
  });

  /**
   * The cat coin read for an ask, for the owner only. It runs as soon as
   * the owner could open the Sell modal, so the modal shows a refusal before
   * the seller clicks: an ask on a coin an accept would refuse could never
   * settle. `publishAsk` reads the coin again before it posts.
   */
  catCoinCheckResource = rxResourceFixed({
    params: () => (this.sellButtonState() === 'enabled' ? this.currentOutpoint() : null) as { txid: string; vout: number },
    stream: ({ params }) => {
      if (!params) return EMPTY;
      return from(checkCatCoin(params, this.scanner));
    },
  });

  /**
   * `checking` until the read answers; `refused` blocks the orderbook opt-in;
   * `idle` while no owner is connected, as in the Sell dialog of a wallet that
   * left while it was asked to sign: nothing is read, so nothing is said.
   */
  readonly catCoinState = computed<'idle' | 'checking' | 'ok' | 'refused' | 'error'>(() => {
    if (this.sellButtonState() !== 'enabled') return 'idle';
    // Until the outpoint is known the read has not started. Its resource then
    // completes empty, which Angular reports as error NG0991; that is not a
    // failed read.
    if (!this.currentOutpoint()) return 'checking';
    if (this.catCoinCheckResource.error()) return 'error';
    const check = this.catCoinCheckResource.value();
    return check ? check.state : 'checking';
  });

  readonly catCoinError = computed<string | null>(() => {
    if (!this.currentOutpoint()) return null;
    const err = this.catCoinCheckResource.error();
    if (!err) return null;
    return err instanceof Error ? err.message : String(err);
  });

  readonly catCoinRefusal = computed<ToldSentence | null>(() => {
    const check = this.catCoinCheckResource.value();
    return check?.state === 'refused' ? check.message : null;
  });

  /** A spent coin's sentence says by itself that the cat cannot be listed, so it stands without the lead-in. */
  readonly catCoinSpent = computed(() => {
    const check = this.catCoinCheckResource.value();
    return check?.state === 'refused' && check.spent;
  });

  /** The sentence before the linked asset list. */
  readonly catCoinLead = computed(() =>
    this.catCoinState() === 'refused' ? 'On this coin:' : 'Everything on this sat goes to the buyer with the cat:',
  );

  /** What the read found on the coin, for the linked asset list. */
  readonly catCoinContent = computed<CatUtxoContent | null>(() => this.catCoinCheckResource.value()?.content ?? null);

  currentOwnerState = computed(() => {
    if (this.currentOwnerResource.error()) return 'error' as const;
    if (this.currentOwnerResource.isLoading()) return 'loading' as const;
    const address = this.currentOwnerResource.value();
    if (address === undefined) return 'loading' as const;
    if (address === null) return 'free' as const;
    return 'address' as const;
  });

  statusResource = rxResourceFixed({
    stream: () => this.api.catsControllerGetStatus(),
  });

  lastSynced = computed(() => this.statusResource.value()?.lastSyncedCatNumber ?? 0);

  /**
   * Current BTC/USD for the sat readouts (mint price today), or null when we
   * have no trustworthy rate (regtest, cold-start sentinel, fetch error). The
   * viewer hides the USD suffix on null; the sats always stand alone.
   */
  private btcUsdResource = rxResourceFixed({
    stream: () => this.priceService.getBtcUsd(),
  });
  readonly btcUsd = computed(() => this.btcUsdResource.value() ?? null);

  /** The `?ask=` price as `<n> sats (<usd>)`; the USD half is left out while no rate is known. */
  readonly askPrice = computed(() => {
    const ask = this.askSats();
    return ask === null ? '' : formatSatsWithUsd(ask, this.btcUsd());
  });

  /** The active orderbook ask's ask as `<n> sats (<usd>)`, same shape as the mint price. */
  readonly listedPrice = computed(() => {
    const ask = this.activeAsk();
    return ask ? formatSatsWithUsd(ask.askSats, this.btcUsd()) : '';
  });

  // ---------- Wallet + ownership ----------

  readonly connectedWallet = toSignal(this.walletService.connectedWallet$, { initialValue: null });

  /**
   * Whether the connected wallet can produce a BIP-322 message signature,
   * per the SDK matrix (not a hardcoded wallet list). Gates the orderbook
   * opt-in, which proves ownership via signMessage. Unsupported for
   * watch-only (xpub: no key in the browser) AND for injected wallets the
   * matrix marks Unsupported for SignMessage (Wizz, Alby, and mobile
   * Phantom/Binance), offering them the publish would fail at sign time.
   * The bid permalink itself still works everywhere: that path signs a
   * PSBT via the export bridge, not a message.
   */
  readonly walletCanSignMessage = computed(() => {
    const w = this.connectedWallet();
    return !!w && supportsCapability(w.type, WalletCapability.SignMessage);
  });

  /**
   * True when the connected wallet's ordinals address equals the cat's
   * current owner (resolved from ord). CAT-21 cats live on the ordinals
   * address per ordinal theory FIFO.
   */
  readonly isOwner = computed<boolean>(() => {
    const wallet = this.connectedWallet();
    const owner = this.currentOwnerResource.value();
    if (!wallet || !owner) return false;
    return wallet.ordinalsAddress === owner;
  });

  /**
   * True when ord reports the cat's sat is at an unspendable output,
   * OP_RETURN, miner fee, or any script that can never sign. The three
   * action buttons all downgrade to `free` in this state so the user
   * doesn't waste time trying to move a cat that structurally can't.
   */
  readonly isFree = computed<boolean>(() => this.currentOwnerState() === 'free');

  /** True when the owner lookup hasn't yielded a definitive answer
   *  yet, either still loading or errored. All three action buttons
   *  fall back to `unknown` in this state rather than guess. */
  readonly ownerLookupUnknown = computed<boolean>(() => {
    const state = this.currentOwnerState();
    return state === 'loading' || state === 'error';
  });

  /**
   * Cat outpoint the URL was minted against (from `?catTxid=…&catVout=…`).
   * Null when either param is missing or malformed; legacy ask links
   * carry no intent-lock and get no stale check.
   */
  readonly linkedOutpoint = computed<CatOutpoint | null>(() =>
    parseCatOutpointFromParams(this.catTxid(), this.catVout()),
  );

  /**
   * True when the URL brought an intent-lock (`linkedOutpoint`) AND the
   * cat's current on-chain outpoint doesn't match, the cat has moved
   * since the link was created. Buy button downgrades to `stale`; Sell
   * and Send still evaluate against live ownership (the OWNER can act
   * on their own cat regardless of what stale URL they landed on).
   * Returns false while the current-outpoint lookup is still loading
   * (would misfire as stale before the truth is known).
   */
  readonly isStaleBid = computed<boolean>(() => {
    const linked = this.linkedOutpoint();
    if (!linked) return false;
    const target = this.currentTarget();
    if (!target) return false;
    return target.txid !== linked.txid || target.vout !== linked.vout;
  });

  /**
   * Owner-only action gate shared by Sell and Send: both require a connected
   * wallet that owns the cat, and neither applies to a free or owner-unknown
   * cat. Buy is separate (buyer-facing and stale-aware).
   */
  private readonly ownerActionButtonState = computed<ActionButtonState>(() => {
    if (this.isFree()) return 'free';
    if (this.ownerLookupUnknown()) return 'unknown';
    if (!this.connectedWallet()) return 'connect';
    if (!this.isOwner()) return 'not-owner';
    return 'enabled';
  });

  readonly sellButtonState = this.ownerActionButtonState;

  readonly buyButtonState = computed<ActionButtonState>(() => {
    if (this.isFree()) return 'free';
    if (this.ownerLookupUnknown()) return 'unknown';
    // Stale check runs AFTER we know the cat is spendable and its
    // owner has been resolved, so `stale` is a distinct terminal
    // state, the button never oscillates back to `enabled` once
    // the URL's intent-lock is confirmed invalid.
    if (this.isStaleBid()) return 'stale';
    if (!this.connectedWallet()) return 'connect';
    if (this.isOwner()) return 'owns-it';
    return 'enabled';
  });

  readonly sendButtonState = this.ownerActionButtonState;

  // ---------- Sell-ask modal ----------

  private sellModalTemplate = viewChild.required<TemplateRef<unknown>>('sellModal');
  private modalRef: NgbModalRef | undefined;
  protected readonly walletAsk = inject(WalletAsk);
  protected readonly openPublish = inject(OpenPublish);

  /** Ask price the seller is entering in the modal (raw string input). */
  readonly askInput = signal<string>('');

  /**
   * Permalink derived from `askInput`; null until a valid positive
   * integer is entered. Encodes the seller's own PAYMENT address
   * (from the connected wallet) as `payTo=` so the buyer's place-bid
   * page never has to derive the seller's payment address from an
   * on-chain lookup, which would return the ORDINALS address for a
   * CAT-21 cat and cause `payment-output-wrong-address` validator
   * rejects on every split-address wallet. See the SDK HARD RULE
   * "Never derive a payment address from an on-chain lookup".
   */
  readonly generatedPermalink = computed<string | null>(() => {
    const sats = this.askSatsInput();
    return sats === null ? null : this.permalinkFor(sats);
  });

  /** The share link for `askSats`: the cat page with the ask, the seller's payment address and the cat's outpoint. */
  private permalinkFor(n: number): string | null {
    if (typeof window === 'undefined') return null;
    const paymentAddress = this.connectedWallet()?.paymentAddress;
    // Sell button is gated on `enabled` (wallet connected + isOwner),
    // so paymentAddress should be present when the modal opens. If a
    // wallet-swap fires between open and copy, fall back to the ask-
    // only shape, the buyer's place-bid form then prompts them to
    // ask the seller for the address instead of a silent misroute.
    // Include the cat's current outpoint if we've resolved it, pins
    // the seller's intent to a specific UTXO. If the cat moves after
    // the link is shared, the buyer's page detects the mismatch and
    // refuses to build a PSBT (see SDK `AskQueryArgs.catOutpoint`).
    const currentTarget = this.currentTarget();
    const args: Parameters<typeof buildAskQueryParams>[0] = { askSats: n };
    if (paymentAddress) args.sellerPaymentAddress = paymentAddress;
    if (currentTarget) args.catOutpoint = { txid: currentTarget.txid, vout: currentTarget.vout };
    const query = new URLSearchParams(buildAskQueryParams(args)).toString();
    return `${window.location.origin}/cat/${this.catNumber()}?${query}`;
  }

  /** Just-clicked feedback for the copy button. */
  readonly copyStatus = signal<'idle' | 'copied'>('idle');

  /** The SDK's sat amount, for the List button. */
  readonly formatSatAmount = formatSatAmount;

  /** The asking price as a positive integer, or null while the field holds none. */
  readonly askSatsInput = computed<number | null>(() => typedPrice(this.askInput()));
  readonly askError = computed(() => typedPriceError(this.askInput()));

  // ---------- Orderbook publish ----------

  /**
   * State machine for the List flow:
   *   - `idle`, nothing has been posted.
   *   - `signing`, wallet's signature-prompt is open.
   *   - `posting`, signature back, HTTP POST in flight.
   *   - `success`, ask accepted; row is live.
   *   - `error`, one of the CreateAskErrorCode reasons; see
   *               `orderbookError()` for the code + human message.
   */
  readonly orderbookState = signal<'idle' | 'signing' | 'posting' | 'success' | 'error'>('idle');

  protected readonly signInHint = SIGN_IN_HINT;

  /** The wallet is asked to sign: nothing on the page may look like a cancel (`stayWhileWalletIsAsked`). */
  readonly askingWallet = computed(() => this.orderbookState() === 'signing');
  /** Belongs to the cat on the page: the next cat starts without it. */
  readonly orderbookError = linkedSignal<number, CreateAskError | null>({ source: this.catNumber, computation: () => null });
  /**
   * The end of a listing whose wallet was gone before it signed. The sell
   * dialog closes with that wallet, so the page says it.
   */
  readonly walletLeft = computed(() => {
    const error = this.orderbookError();
    const gone = error?.code === 'wallet-left-unpublished' || error?.code === 'wallet-not-connected';
    return gone && this.sellButtonState() !== 'enabled' ? error.detail : null;
  });
  /** The assets behind every count in the shown error, listed beside it; empty for an error of our own. */
  readonly orderbookErrorCounts = linkedSignal<CreateAskError | null, readonly SentenceCount[]>({ source: this.orderbookError, computation: () => [] });

  /** The price the backend accepted, for the "Listed" line. */
  private readonly listedAskSats = signal<number | null>(null);
  readonly listedSats = computed(() => {
    const sats = this.listedAskSats();
    return sats === null ? '' : formatSatsWithUsd(sats, this.btcUsd());
  });

  /**
   * List is the dialog's one action: a wallet that signs messages, a price,
   * a coin an accept would take, and no listing already in flight. A coin
   * still being read may be listed: `publishAsk` reads it again first.
   */
  readonly canList = computed(() =>
    this.walletCanSignMessage()
    && this.askSatsInput() !== null
    && this.catCoinState() !== 'refused'
    && this.orderbookState() !== 'signing',
  );

  /**
   * The link to share. A wallet that signs messages gets it once the ask is
   * listed, built from the price the backend accepted (`listedAskSats`), so
   * the link and the orderbook row name the same price whatever the field
   * holds; a wallet that cannot sign gets it for the price in the field. A
   * refused coin has no link: an accept would refuse every bid it brings.
   */
  readonly shareablePermalink = computed<string | null>(() => {
    if (!this.connectedWallet() || this.catCoinState() === 'refused') return null;
    if (!this.walletCanSignMessage()) return this.generatedPermalink();
    const listed = this.listedAskSats();
    return this.orderbookState() === 'success' && listed !== null ? this.permalinkFor(listed) : null;
  });

  constructor() {
    // Close the sell modal automatically when the wallet disconnects
    // or switches to a non-owner. Otherwise the modal would stay open
    // on a cat the user no longer owns. An open signature request keeps it
    // open until the wallet has answered.
    effect(() => {
      if (this.sellButtonState() !== 'enabled' && !this.askingWallet() && this.modalRef) {
        this.closeSellModal();
      }
    });
  }

  openSellModal(): void {
    if (this.sellButtonState() !== 'enabled') return;
    // Default the ask to the whole amount the minter put into this cat: the
    // value of the mint output plus the mint fee (the same "Mint Price" shown on the
    // detail page). It gives the seller a sensible floor to adjust from rather
    // than a blank field; empty when the cat data isn't loaded or the indexer
    // has not read the mint output value yet.
    const cat = this.catResource.value();
    this.askInput.set(cat && cat.value !== null ? String(cat.value + cat.fee) : '');
    this.copyStatus.set('idle');
    this.orderbookState.set('idle');
    this.orderbookError.set(null);
    this.listedAskSats.set(null);
    this.modalRef = this.modalService.open(this.sellModalTemplate(), {
      ariaLabelledBy: 'sell-ask-title',
      centered: true,
      // X, Escape and the backdrop: closing the dialog would not cancel the request.
      beforeDismiss: () => {
        if (!this.askingWallet()) return true;
        this.walletAsk.leaveAttempts.update((n) => n + 1);
        return false;
      },
    });
  }

  closeSellModal(): void {
    this.modalRef?.close();
    this.modalRef = undefined;
  }

  /**
   * A new price clears a failed listing, so the error never describes another
   * price. While the wallet signs, the price is the one being listed and does
   * not change (the field is disabled too).
   */
  onAskInputChange(value: string): void {
    if (this.orderbookState() === 'signing') return;
    this.askInput.set(value);
    this.copyStatus.set('idle');
    if (this.orderbookState() === 'error') {
      this.orderbookState.set('idle');
      this.orderbookError.set(null);
    }
  }

  /** Lists the ask: the wallet signs the ownership message, the backend posts the row. */
  onListClick(): void {
    if (!this.canList()) return;
    this.publishAsk();
  }

  /** Copies the shareable link; it lists nothing. */
  onCopyPermalinkClick(): void {
    const url = this.shareablePermalink();
    if (!url) return;
    navigator.clipboard?.writeText(url).then(
      () => this.copyStatus.set('copied'),
      () => this.copyStatus.set('idle'),
    );
  }

  /**
   * Publish the current ask to the CAT-21 orderbook via the SDK's
   * BIP-322 signing flow + backend POST. Requires a wallet with a
   * signMessage-capable signer (cat21-wallet, Xverse, Leather,
   * Unisat, OKX today) and the cat's current outpoint from the
   * lookup resource, if either is missing the state stays idle
   * with a descriptive error.
   */
  private publishAsk(): void {
    const askSats = this.askSatsInput();
    if (askSats === null) return;
    const target = this.currentTarget();
    if (!target) {
      this.orderbookState.set('error');
      this.orderbookError.set({
        code: 'network-error',
        detail: 'Cat outpoint not yet resolved. Try again in a moment.',
      });
      return;
    }
    this.orderbookState.set('signing');
    this.orderbookError.set(null);
    // The coin is read again here, not taken from `catCoinCheckResource`: the
    // seller may click before that read answers, and the coin may have
    // changed since. A refused coin is never published.
    checkCatCoin(target, this.scanner).then(
      (check) => {
        if (check.state === 'refused') {
          this.orderbookState.set('error');
          this.orderbookError.set({ code: 'cat-coin-refused', detail: check.message.text });
          this.orderbookErrorCounts.set(check.message.counts);
          return;
        }
        this.postAsk(target, askSats);
      },
      (err: unknown) => {
        this.orderbookState.set('error');
        this.orderbookError.set({
          code: 'ord-lookup-failed',
          detail: `Couldn't read this coin: ${err instanceof Error ? err.message : String(err)}`,
        });
      },
    );
  }

  /** Signs the session message and posts the ask for a coin that may be listed. */
  private postAsk(target: { txid: string; vout: number }, askSats: number): void {
    // Fetch the live cats-on-utxo snapshot before signing so the
    // seller commits to the whole bundle (v3 message shape). If the
    // /output call fails, surface as `ord-lookup-failed`, same code
    // the backend uses for its own drift check.
    this.ordApi.getCatsAtOutput(target.txid, target.vout).subscribe({
      next: (cats) => {
        if (cats === null) {
          this.orderbookState.set('error');
          this.orderbookError.set({
            code: 'cat-not-found',
            detail:
              `cat21-ord does not know UTXO ${target.txid}:${target.vout} (already spent, or not ` +
              'indexed yet). The cat may have moved; refresh and re-list.',
          });
          return;
        }
        if (!cats.includes(this.catNumber())) {
          this.orderbookState.set('error');
          this.orderbookError.set({
            code: 'cats-bundle-drift',
            detail:
              `Cat #${this.catNumber()} is no longer on this UTXO: ord reports ` +
              `[${cats.join(',')}]. The cat may have moved; refresh and re-list.`,
          });
          return;
        }
        this.askService
          .publishAsk({
            catNumber: this.catNumber(),
            cats,
            askSats,
            catTxid: target.txid,
            catVout: target.vout,
          })
          .subscribe({
            next: () => {
              this.listedAskSats.set(askSats);
              this.orderbookState.set('success');
            },
            error: (err: CreateAskError) => {
              this.orderbookState.set('error');
              this.orderbookError.set(err);
            },
          });
      },
      error: (err) => {
        this.orderbookState.set('error');
        this.orderbookError.set({
          code: 'ord-lookup-failed',
          detail: `Couldn't fetch cats on this UTXO: ${err instanceof Error ? err.message : String(err)}`,
        });
      },
    });
    // Transition signing → posting happens implicitly when signMessage
    // resolves and the POST fires. We could poll for that, but the
    // signMessage RPC is opaque; the UI shows "signing…" until the
    // whole thing completes. Good enough for MVP.
  }

  onShareOnXClick(): void {
    const url = this.shareablePermalink();
    if (!url) return;
    const text = `Cat #${this.catNumber()} for sale on cat21.space`;
    const share = `https://twitter.com/intent/tweet?text=${encodeURIComponent(text)}&url=${encodeURIComponent(url)}`;
    if (typeof window !== 'undefined') {
      window.open(share, '_blank', 'noopener,noreferrer');
    }
  }

  /** Query params for `/dashboard/trade/make`, null without a readable `payTo`
   *  in a link that brings one. Delegated to the SDK's `buildBidQueryParams` and exposed as a computed signal so the
   *  RouterLink binding memoises across change-detection cycles. */
  readonly buyQueryParams = computed<Record<string, string> | null>(() => {
    const ask = this.askSats();
    const payTo = this.payTo();
    const linked = this.linkedOutpoint();
    // Forward whatever ask + payTo + catOutpoint the URL brought.
    // `payTo` MUST come from the URL, the SDK HARD RULE forbids
    // deriving it from any on-chain lookup. `catOutpoint` also
    // stays URL-sourced (never derived from current state) so the
    // place-bid page sees the SAME intent-lock the seller minted
    //, otherwise a stale link forwarded through this page would
    // silently upgrade to a fresh outpoint and the intent-lock
    // would be defeated.
    const args: Parameters<typeof buyLinkParams>[0] = { catNumber: this.catNumber() };
    if (ask !== null) args.askSats = ask;
    if (payTo) args.sellerPaymentAddress = payTo;
    if (linked) args.catOutpoint = linked;
    return buyLinkParams(args);
  });

  /** Query params for `/dashboard/transfer`. */
  readonly sendQueryParams = computed<Record<string, string>>(() =>
    buildTransferQueryParams({ catNumber: this.catNumber() }),
  );

  navigateNewer() {
    const n = this.catNumber();
    if (n < this.lastSynced()) {
      this.router.navigate(['/cat', n + 1]);
    }
  }

  navigateOlder() {
    const n = this.catNumber();
    if (n > 0) {
      this.router.navigate(['/cat', n - 1]);
    }
  }
}
