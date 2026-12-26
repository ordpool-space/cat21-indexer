import { jest } from '@jest/globals';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { KnownOrdinalWalletType, Network, WalletRequestError, WalletService, WatchOnlyDeriveError } from 'ordpool-sdk';
import { throwError } from 'rxjs';

import { WalletServiceStub } from '../../testing/wallet.fixtures';
import { cat21Config } from '../sdk-tokens';
import { WatchOnlyConnectService } from '../watch-only-connect.service';
import { WalletConnect } from './wallet-connect';

/**
 * Round-2 §7.2: the login screen shows exactly one diagnostic line, "No wallet
 * detected in this browser.", when no real provider is reachable here, and
 * NOT when one is. The SDK's `walletPickerView` decides it (`noWalletLine`)
 * and the component renders it: the always-present watch-only row
 * (`connect-xpub`) and the Install rows must not count as a detected wallet,
 * or the line would never show.
 *
 * We drive the SDK's real detection at its IO boundary, `isUnisatInstalled`
 * reads `!!win.unisat`, by toggling the stub provider on the global `window`
 * the component reads. That is the collaborator's input, not the SUT.
 */
describe('WalletConnect: empty-state (§7.2)', () => {
  let fixture: ComponentFixture<WalletConnect>;
  let component: WalletConnect;

  beforeEach(() => {
    delete (window as unknown as Record<string, unknown>)['unisat'];
    TestBed.configureTestingModule({
      imports: [WalletConnect],
      providers: [
        provideHttpClient(),
        // Every request goes to the testing backend; afterEach fails on any.
        provideHttpClientTesting(),
        provideRouter([]),
        { provide: WalletService, useValue: new WalletServiceStub() },
        {
          provide: cat21Config,
          useValue: {
            mempoolApiUrl: 'https://api.ordpool.space',
            cat21ApiUrl: 'https://backend2.cat21.space',
            ordApiUrl: 'https://ord.ordpool.space',
            cat21OrdApiUrl: 'https://ord.cat21.space',
          },
        },
      ],
    });
    fixture = TestBed.createComponent(WalletConnect);
    component = fixture.componentInstance;
  });

  afterEach(() => {
    TestBed.inject(HttpTestingController).verify();
    delete (window as unknown as Record<string, unknown>)['unisat'];
  });

  it('reports the empty state when no provider is reachable (rows are all install / watch-only)', () => {
    // No provider stubbed → every row is `install` or the `connect-xpub`
    // watch-only row; none is `connect`.
    const view = component.pickerView();
    expect(view.here.some((r) => r.action === 'connect')).toBe(false);
    expect(view.here.some((r) => r.action === 'connect-xpub')).toBe(true); // watch-only IS present
    expect(view.noWalletLine).toBe('No wallet detected in this browser.');
  });

  it('is NOT the empty state once a real provider (UniSat) is reachable', () => {
    (window as unknown as Record<string, unknown>)['unisat'] = {}; // the SDK reads !!win.unisat
    fixture = TestBed.createComponent(WalletConnect); // re-create so the computed reads the stubbed window
    component = fixture.componentInstance;

    const view = component.pickerView();
    expect(view.here.some((r) => r.action === 'connect')).toBe(true); // UniSat -> Connect row
    expect(view.noWalletLine).toBeNull();
  });
});

/**
 * Round-5 connect button. The icon carries the noun visually and the label is
 * just the verb, so a screen reader (which never sees the icon) must get the
 * noun back via a LONGER accessible name. The invariant the SDK flagged: the
 * accessible name must NOT collapse into the visible label. Asserted on the
 * rendered DOM so a regression that set `aria-label` equal to the text turns
 * this red.
 */
describe('WalletConnect: connect button (round-5)', () => {
  let fixture: ComponentFixture<WalletConnect>;

  afterEach(() => {
    TestBed.inject(HttpTestingController).verify();
  });

  beforeEach(() => {
    delete (window as unknown as Record<string, unknown>)['unisat'];
    TestBed.configureTestingModule({
      imports: [WalletConnect],
      providers: [
        provideHttpClient(),
        // Every request goes to the testing backend; afterEach fails on any.
        provideHttpClientTesting(),
        provideRouter([]),
        { provide: WalletService, useValue: new WalletServiceStub() },
        {
          provide: cat21Config,
          useValue: {
            mempoolApiUrl: 'https://api.ordpool.space',
            cat21ApiUrl: 'https://backend2.cat21.space',
            ordApiUrl: 'https://ord.ordpool.space',
            cat21OrdApiUrl: 'https://ord.cat21.space',
          },
        },
      ],
    });
    fixture = TestBed.createComponent(WalletConnect);
    fixture.detectChanges();
  });

  it('renders the disconnected button with a hidden icon + visible verb, and a longer accessible name', () => {
    const btn = fixture.nativeElement.querySelector('[data-testid="wallet-connect-btn"]') as HTMLButtonElement;
    expect(btn).toBeTruthy();

    const icon = btn.querySelector('svg.wallet-icon');
    expect(icon).toBeTruthy(); // the wallet glyph is present
    expect(icon!.getAttribute('aria-hidden')).toBe('true'); // and hidden from AT

    const visibleLabel = btn.querySelector('.wallet-connect-label')!.textContent!.trim();
    const accessibleName = btn.getAttribute('aria-label')!;

    expect(visibleLabel).toBe('Connect'); // the verb only
    expect(accessibleName).toBe('Connect a wallet'); // the noun restored for AT
    // The load-bearing assertion: the two are DIFFERENT. Setting aria-label to
    // the visible label (the mistake the SDK warned against) fails here.
    expect(accessibleName).not.toBe(visibleLabel);
    expect(accessibleName.length).toBeGreaterThan(visibleLabel.length);
  });
});

/**
 * HQ FORM-CONCEPT.md "The connect dialog" and "A form before a wallet is
 * connected". The dialog lists the wallets usable in this browser as rows with
 * a button, then the wallets of the other kind of device under their own
 * heading, without a button. The form variant is the form's own primary
 * button "Connect a wallet" and opens that same dialog.
 */
describe('WalletConnect: dialog groups and the form button', () => {
  let fixture: ComponentFixture<WalletConnect>;

  beforeEach(() => {
    delete (window as unknown as Record<string, unknown>)['unisat'];
    TestBed.configureTestingModule({
      imports: [WalletConnect],
      providers: [
        provideHttpClient(),
        // Every request goes to the testing backend; afterEach fails on any.
        provideHttpClientTesting(),
        provideRouter([]),
        { provide: WalletService, useValue: new WalletServiceStub() },
        {
          provide: cat21Config,
          useValue: {
            mempoolApiUrl: 'https://api.ordpool.space',
            cat21ApiUrl: 'https://backend2.cat21.space',
            ordApiUrl: 'https://ord.ordpool.space',
            cat21OrdApiUrl: 'https://ord.cat21.space',
          },
        },
      ],
    });
    fixture = TestBed.createComponent(WalletConnect);
  });

  afterEach(() => {
    document.querySelectorAll('ngb-modal-window, ngb-modal-backdrop').forEach((el) => el.remove());
    TestBed.inject(HttpTestingController).verify();
  });

  const rowNames = (list: Element | null): string[] =>
    [...(list?.querySelectorAll('.wallet-row .wallet-name') ?? [])].map((el) => (el.textContent ?? '').trim());

  it('the form variant renders "Connect a wallet" as the form button, and it opens the dialog', () => {
    fixture.componentRef.setInput('variant', 'form');
    fixture.detectChanges();

    const formButton = fixture.nativeElement.querySelector('[data-testid="wallet-connect-form-btn"]') as HTMLButtonElement;
    expect(formButton.textContent?.trim()).toBe('Connect a wallet');
    expect(formButton.className).toBe('c21-btn');
    expect(fixture.nativeElement.querySelectorAll('[data-testid="wallet-connect-btn"]').length).toBe(0);

    formButton.click();
    fixture.detectChanges();
    expect(document.querySelector('.wallet-connect-modal #wallet-connect-title')?.textContent?.trim()).toBe('Connect a wallet');
  });

  it.each([
    ['a decline', new WalletRequestError('User rejected the request, without a message from the wallet', { code: 4001, walletMessage: null }), 'You declined the connection in your wallet.'],
    ['a wallet fault', new WalletRequestError('getAccounts: Wallet is locked (code -32002)', { code: -32002, walletMessage: 'Wallet is locked' }), 'Connection failed: Wallet is locked'],
    ['a refusal without words', new WalletRequestError('{"code":-32603}', { code: -32603, walletMessage: null }), 'Connection failed.'],
    ['an error that describes code', new Error('x is not a function'), 'Connection failed.'],
  ])('%s on connect is told in the dialog, and the button works again', (what, error, sentence) => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const wallets = TestBed.inject(WalletService);
    jest.spyOn(wallets, 'connectWallet').mockReturnValue(throwError(() => error));
    fixture.detectChanges();
    fixture.componentInstance.open();
    fixture.componentInstance.connectWallet(KnownOrdinalWalletType.xverse);
    fixture.detectChanges();
    expect(document.querySelector('[data-testid="wallet-connect-error"]')?.textContent?.trim()).toBe(sentence);
    expect(fixture.componentInstance.connectButtonDisabled()).toBe(false);
    // A decline is no failure; every other error reaches the log whole.
    const logged = log.mock.calls;
    log.mockRestore();
    expect(logged).toEqual(what === 'a decline' ? [] : [['The wallet did not connect:', error]]);
  });

  it.each([
    ['a server that does not answer', new Error('catsAtAddress: https://ord.cat21.space/address/bc1p returned 502'), 'Connection failed.', true],
    ['a key that is none', new WatchOnlyDeriveError('invalid-key', 'Watch-only: not a valid base58check extended key'), 'Watch-only: not a valid base58check extended key', false],
  ])('watch-only: %s is told in plain words, only a fault goes to the log', (_, error, sentence, isLogged) => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(TestBed.inject(WatchOnlyConnectService), 'connect').mockReturnValue(throwError(() => error));
    const page = fixture.componentInstance;
    fixture.detectChanges();
    page.open();
    page.toggleXpubMode();
    page.onXpubKeyInput('xpub');
    page.submitXpub();
    fixture.detectChanges();
    expect(document.querySelector('[data-testid="xpub-error"]')?.textContent?.trim()).toBe(sentence);
    expect(page.xpubConnecting()).toBe(false);
    const logged = log.mock.calls;
    log.mockRestore();
    expect(logged).toEqual(isLogged ? [['The watch-only wallet did not connect:', error]] : []);
  });

  it('a wallet that hands over no address is named as the reason', async () => {
    const w = window as unknown as { alby?: unknown };
    w.alby = { enable: async () => undefined, webbtc: { getAddress: async () => ({}) } };
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      // The error is the SDK's own, from its connector.
      const service = new WalletService({
        storage: { getValue: () => null, setValue: () => undefined, removeItem: () => undefined },
        network: Network.Mainnet,
      });
      jest.spyOn(TestBed.inject(WalletService), 'connectWallet').mockReturnValue(service.connectWallet(KnownOrdinalWalletType.alby));
      fixture.detectChanges();
      fixture.componentInstance.open();
      fixture.componentInstance.connectWallet(KnownOrdinalWalletType.alby);
      await new Promise((r) => setTimeout(r, 0));
      fixture.detectChanges();
      expect(document.querySelector('[data-testid="wallet-connect-error"]')?.textContent?.trim()).toBe('Connection failed: Alby returned no Bitcoin address');
      expect(fixture.componentInstance.connectButtonDisabled()).toBe(false);
      expect(log.mock.calls.map(([what]) => what)).toEqual(['The wallet did not connect:']);
    } finally {
      log.mockRestore();
      delete w.alby;
    }
  });

  it('lists the mobile-only wallets under "Also supported on mobile", in rows without a button', () => {
    fixture.detectChanges();
    fixture.componentInstance.open();
    fixture.detectChanges();

    const here = document.querySelector('[data-testid="wallet-list-here"]');
    const other = document.querySelector('[data-testid="wallet-list-other"]');
    expect(document.querySelector('[data-testid="wallet-other-platform-heading"]')?.textContent?.trim()).toBe('Also supported on mobile');
    expect(rowNames(other)).toEqual(['Phantom', 'Binance Web3 Wallet']);
    expect(other?.querySelectorAll('.wallet-pick').length).toBe(0);

    // Seam: the dialog renders the SDK's walletPickerView, its heading, rows
    // and empty-state line verbatim.
    const view = fixture.componentInstance.pickerView();
    expect(document.querySelector('[data-testid="wallet-other-platform-heading"]')?.textContent?.trim()).toBe(view.otherPlatform?.heading);
    expect(rowNames(other)).toEqual(view.otherPlatform?.rows.map((r) => r.label));
    expect(rowNames(here)).toEqual(view.here.map((r) => r.label));
    expect(document.querySelector('[data-testid="wallet-no-wallet-line"]')?.textContent?.trim()).toBe(view.noWalletLine);

    // Every row above the heading has its one button.
    expect(rowNames(here)).toEqual(['CAT-21 wallet', 'Xverse', 'Leather', 'UniSat', 'Wizz', 'OKX', 'Alby', 'Watch-only (xpub)']);
    expect(here?.querySelectorAll('.wallet-row .wallet-pick').length).toBe(8);
  });
});
