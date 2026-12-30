/**
 * @test-kind e2e
 * Real:   built frontend (E2E_APP_PORT), bitcoind regtest, rbitcoin, cat21-ord (E2E_ORD_HOST_PORT), ord-stock (E2E_ORD_STOCK_HOST_PORT),
 *         cat21-indexer backend (E2E_APP_BACKEND_PORT, synced from cat21-ord), cat21-wallet (.crx)
 * Faked:
 *         /api/v1/fees/precise -> fees-esplora-stub on E2E_FEES_STUB_PORT (ordpool-sdk/e2e/regtest; static
 *         DEFAULT_FEES written in the stub, not captured). Every other /api/* path is proxied to the real rbitcoin.
 * Proves: the address, block and sat pages list the cats cat21-ord indexed there, say so when there
 *         are none, when nobody minted or mined what the address bar names and when it names nothing at all, and link to each other and to the cat detail page; headings and control labels are
 *         white on the Bitcoin orange ground while running text and exact values stay dark ink (HQ
 *         FAMILY_UX "White on Bitcoin orange is the brand"), a selected control (current nav item, selected trait) is
 *         filled white with orange text and the burger is white; without a wallet the cat page offers the Connect
 *         button instead of disabled actions, and a disabled control shows the one disabled look; browser errors on our pages fail each test
 */
/* eslint-disable no-console */
import { test, expect, BrowserContext, Page } from '@playwright/test';
import * as path from 'node:path';
import * as fs from 'node:fs';

import {
  onboardCat21Wallet,
  rpc,
  installContextErrorGuard,
  launchWalletContext,
  installLeatherOfflineRoutes,
  installCat21WalletOrdRoutes,
  installCat21WalletApiRoutes,
  closeCat21WalletPage,
  clickUntilEffect,
  SeededListedCat,
  regtestServiceUrls,
  regtestWallet,
} from 'ordpool-sdk/e2e';
import { measureCodeSizes } from './lib/code-size';
import { seedListedCat } from './lib/seed-coins';
import { seedFullBlock } from './lib/seed-full-block';


/**
 * The gallery pages read cat21-ord directly (`/address/<a>`,
 * `/inscriptions/block/<h>`, `/sat/<n>`), so the data is a real cat minted on
 * the lane's chain: seedListedCat mints it to a fresh address and waits until
 * cat21-ord indexed it. Every expected value (block height, sat number, sat
 * name) is read from bitcoind or cat21-ord, never written down.
 *
 * The pages are public; the wallet context exists because every browser in an
 * e2e lane launches through launchWalletContext, which keeps it off the network.
 */

const FRONTEND_URL = regtestServiceUrls().app;
const BACKEND_URL = regtestServiceUrls().appBackend;
const CAT21_ORD_URL = regtestServiceUrls().ord;

const SDK_E2E_DIR = path.resolve(__dirname, '../../node_modules/ordpool-sdk/e2e');
const EXT_PATH = process.env.CAT21WALLET_EXT_PATH ?? path.join(SDK_E2E_DIR, 'extensions/cat21wallet');
const RESULTS_DIR = path.resolve(__dirname, '../../test-results');

let context: BrowserContext;
let browserErrorGuard: ReturnType<typeof installContextErrorGuard>;

/** The cat every test reads, with where the chain put it. */
interface GalleryCat {
  cat: SeededListedCat;
  owner: string;
  blockHeight: number;
  sat: number;
}
let galleryCat: GalleryCat;

async function shot(p: Page, name: string): Promise<void> {
  await p.screenshot({
    path: path.resolve(RESULTS_DIR, `gallery-pages-${name}.png`),
    fullPage: true,
  });
}

/**
 * An element's text colour and the colour of the first ancestor (itself
 * included) that paints a background: the pair the eye sees.
 */
async function textOnGround(p: Page, selector: string): Promise<{ text: string; ground: string }> {
  return p.locator(selector).first().evaluate((el) => {
    let ground = 'none';
    for (let e: Element | null = el; e; e = e.parentElement) {
      const bg = getComputedStyle(e).backgroundColor;
      if (bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') { ground = bg; break; }
    }
    return { text: getComputedStyle(el).color, ground };
  });
}

const BITCOIN_ORANGE = 'rgb(255, 153, 0)';
const WHITE = 'rgb(255, 255, 255)';
const INK = 'rgb(40, 40, 40)';

/** cat21-ord's JSON answer for a path. */
async function ordJson<T>(pathname: string): Promise<T> {
  const res = await fetch(`${CAT21_ORD_URL}${pathname}`, { headers: { Accept: 'application/json' } });
  expect(res.status, `cat21-ord ${pathname}`).toBe(200);
  return (await res.json()) as T;
}

test.beforeAll(async () => {
  if (!fs.existsSync(path.join(EXT_PATH, 'manifest.json'))) {
    throw new Error(`CAT-21 wallet extension not unpacked at ${EXT_PATH}.`);
  }
  const tip = Number(rpc('getblockcount').trim());
  if (tip < 101) {
    throw new Error(`regtest tip is ${tip} (<101). The consumer bootstrap should have matured coinbase.`);
  }

  context = await launchWalletContext({ wallet: 'cat21wallet', extensionPath: EXT_PATH });
  // The wallet's vendor backends are answered locally or aborted, and its
  // cat21-ord reads go to the regtest cat21-ord.
  await installLeatherOfflineRoutes(context);
  await installCat21WalletOrdRoutes(context);
  await installCat21WalletApiRoutes(context, { backendUrl: regtestServiceUrls().feesStub });
  browserErrorGuard = installContextErrorGuard(context);

  let [worker] = context.serviceWorkers();
  if (!worker) {
    worker = await context.waitForEvent('serviceworker');
  }
  const extensionId = worker.url().split('/')[2];
  const primer = await context.newPage();
  await onboardCat21Wallet(primer, extensionId);
  await closeCat21WalletPage(primer);

  const owner = rpc(`-rpcwallet=${regtestWallet()}`, 'getnewaddress', '', 'bech32m').trim();
  const cat = await seedListedCat({ ordinalsAddress: owner });
  const blockHash = (JSON.parse(rpc('getrawtransaction', cat.txid, '1')) as { blockhash: string }).blockhash;
  const blockHeight = (JSON.parse(rpc('getblockheader', blockHash)) as { height: number }).height;
  const inscription = await ordJson<{ sat: number | null }>(`/inscription/${cat.inscriptionId}`);
  if (inscription.sat === null) throw new Error(`cat21-ord reports no sat for ${cat.inscriptionId}; it must run with --index-sats`);
  galleryCat = { cat, owner, blockHeight, sat: inscription.sat };
  console.log(`[gallery] cat #${cat.catNumber} at ${owner}, block ${blockHeight}, sat ${inscription.sat}`);

  // The detail page reads the cat from the backend, which syncs from cat21-ord.
  await expect.poll(
    async () => (await fetch(`${BACKEND_URL}/api/cat/${cat.catNumber}`)).status,
    { message: `backend never served /api/cat/${cat.catNumber}` },
  ).toBe(200);
  browserErrorGuard.assertClean();
});

test.afterEach(() => {
  browserErrorGuard.assertClean();
});

test.afterAll(async () => {
  await context?.close();
});

test.describe('Address page', () => {
  test('lists the cats at an address', async () => {
    const { owner, cat } = galleryCat;
    const page = await context.newPage();
    await page.goto(`${FRONTEND_URL}/address/${owner}`, { waitUntil: 'domcontentloaded' });

    await expect(page.getByTestId('address-heading')).toBeVisible();
    await expect(page.getByTestId('address-value')).toHaveText(owner);
    await expect(page.getByTestId('address-cat-count')).toHaveText('Cats (1)');
    await expect(page.getByTestId('gallery-grid')).toBeVisible();
    await expect(page.getByTestId(`gallery-link-cat-${cat.catNumber}`)).toBeVisible();
    await shot(page, 'address');
    await page.close();
  });

  // A cat is 22 pixels wide; at any other multiple a browser shows seams between them.
  for (const width of [1280, 390]) {
    test(`every cat is the parser's SVG, a multiple of 22 px wide and square, at ${width} px`, async () => {
      const { owner, cat } = galleryCat;
      const page = await context.newPage();
      await page.setViewportSize({ width, height: 900 });
      for (const path of [`/address/${owner}`, `/cat/${cat.catNumber}`, '/']) {
        await page.goto(`${FRONTEND_URL}${path}`, { waitUntil: 'domcontentloaded' });
        const cats = page.locator('img[src*="/api/cat/"], main img[src*="genesis-cat"]');
        await expect.poll(() => cats.count(), { message: `cats on ${path}` }).toBeGreaterThanOrEqual(1);
        await cats.first().scrollIntoViewIfNeeded();
        await expect.poll(() => cats.first().evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
        const sizes = await page.locator('img[src*="/api/cat/"], img[src*="genesis-cat"]').evaluateAll((imgs) => imgs.map((img) => {
          const { width: w, height: h } = getComputedStyle(img);
          return { src: new URL((img as HTMLImageElement).src).pathname, w: parseFloat(w), h: parseFloat(h) };
        }));
        expect(sizes.filter(({ src, w, h }) => !src.endsWith('.svg') || w === 0 || w % 22 !== 0 || w !== h), path).toEqual([]);
      }
      await page.close();
    });
  }

  test('logo, Connect and burger share one row on a 390 px phone', async () => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${FRONTEND_URL}/about`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('wallet-connect-btn')).toBeVisible();
    // A phone's scrollbar lies over the page; here it takes width, so the window grows by it.
    const scrollbar = await page.evaluate(() => window.innerWidth - document.documentElement.clientWidth);
    await page.setViewportSize({ width: 390 + scrollbar, height: 844 });
    expect(await page.evaluate(() => document.documentElement.clientWidth)).toBe(390);
    await page.evaluate(() => document.fonts.ready);
    const [brand, connect, burger] = await Promise.all(['brand-home', 'wallet-connect-btn', 'nav-toggle'].map(async (id) => {
      const box = await page.getByTestId(id).boundingBox();
      if (!box) throw new Error(`${id} has no box`);
      return box;
    }));
    const middle = brand.y + brand.height / 2;
    for (const box of [connect, burger]) {
      expect(box.y).toBeLessThan(middle);
      expect(box.y + box.height).toBeGreaterThan(middle);
    }
    expect(connect.x).toBeGreaterThanOrEqual(brand.x + brand.width);
    await page.close();
  });

  test('opens the cat detail page from a thumbnail', async () => {
    const { owner, cat } = galleryCat;
    const page = await context.newPage();
    await page.goto(`${FRONTEND_URL}/address/${owner}`, { waitUntil: 'domcontentloaded' });
    await page.getByTestId(`gallery-link-cat-${cat.catNumber}`).click();
    await expect(page).toHaveURL(new RegExp(`/cat/${cat.catNumber}$`));
    await page.close();
  });

  test('says so when an address holds no cats', async () => {
    const empty = rpc(`-rpcwallet=${regtestWallet()}`, 'getnewaddress', '', 'bech32m').trim();
    const page = await context.newPage();
    await page.goto(`${FRONTEND_URL}/address/${empty}`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('gallery-empty')).toHaveText('This address has no cats.');
    await page.close();
  });
});

test.describe('Block page', () => {
  test('lists the cats minted in a block', async () => {
    const { blockHeight, cat } = galleryCat;
    const page = await context.newPage();
    await page.goto(`${FRONTEND_URL}/block/${blockHeight}`, { waitUntil: 'domcontentloaded' });

    await expect(page.getByTestId('block-heading')).toHaveText(`Block ${blockHeight}`);
    await expect(page.getByTestId('gallery-grid')).toBeVisible();
    await expect(page.getByTestId(`gallery-link-cat-${cat.catNumber}`)).toBeVisible();
    await shot(page, 'block');
    await page.close();
  });

  test('says so when a block has no cats', async () => {
    // Block 1 is a bootstrap coinbase block: nothing in it carries nLockTime=21.
    const page = await context.newPage();
    await page.goto(`${FRONTEND_URL}/block/1`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('gallery-empty')).toHaveText('No cats minted in this block.');
    await page.close();
  });

  test('opens the cat detail page from the block gallery', async () => {
    const { blockHeight, cat } = galleryCat;
    const page = await context.newPage();
    await page.goto(`${FRONTEND_URL}/block/${blockHeight}`, { waitUntil: 'domcontentloaded' });
    await page.getByTestId(`gallery-link-cat-${cat.catNumber}`).click();
    await expect(page).toHaveURL(new RegExp(`/cat/${cat.catNumber}$`));
    await page.close();
  });

  test('a block with 101 cats: 100 on the first page, the last one on the second, and the way back', async () => {
    const { height } = await seedFullBlock(101);
    const first = await ordJson<{ cat_numbers: number[]; more: boolean }>(`/inscriptions/block/${height}`);
    const second = await ordJson<{ cat_numbers: number[]; more: boolean }>(`/inscriptions/block/${height}/1`);
    expect([first.cat_numbers.length, first.more, second.cat_numbers.length, second.more]).toEqual([100, true, 1, false]);
    const numbers = [...first.cat_numbers, ...second.cat_numbers];
    expect(new Set(numbers).size).toBe(101);
    // The gallery takes its images from the backend, which syncs from cat21-ord.
    await expect.poll(
      async () => (await fetch(`${BACKEND_URL}/api/cat/${Math.max(...numbers)}`)).status,
      { message: `backend never served the last of the ${numbers.length} cats` },
    ).toBe(200);

    const page = await context.newPage();
    const shown = page.locator('[data-testid^="gallery-link-cat-"]');
    const onPage = () => shown.evaluateAll((links) => links.map((l) => Number(l.getAttribute('data-testid')!.replace('gallery-link-cat-', ''))));
    await page.goto(`${FRONTEND_URL}/block/${height}`, { waitUntil: 'domcontentloaded' });
    await expect(shown).toHaveCount(100);
    expect(await onPage()).toEqual(first.cat_numbers);
    await expect(page.getByTestId('block-nav-prev')).toHaveCount(0);

    await page.getByTestId('block-nav-next').click();
    await expect(page).toHaveURL(new RegExp(`/block/${height}/1$`));
    await expect(shown).toHaveCount(1);
    expect(await onPage()).toEqual(second.cat_numbers);
    await expect(page.getByTestId('block-nav-next')).toHaveCount(0);

    await page.getByTestId('block-nav-prev').click();
    await expect(shown).toHaveCount(100);
    await page.close();
  });
});

test.describe('Sat page', () => {
  test('shows the sat cat21-ord reports', async () => {
    const { sat } = galleryCat;
    const ordSat = await ordJson<{ name: string; block: number }>(`/sat/${sat}`);
    const page = await context.newPage();
    await page.goto(`${FRONTEND_URL}/sat/${sat}`, { waitUntil: 'domcontentloaded' });

    await expect(page.getByTestId('sat-heading')).toHaveText(`Sat ${sat}`);
    await expect(page.getByTestId('sat-metadata')).toBeVisible();
    await expect(page.getByTestId('sat-name')).toHaveText(ordSat.name);
    await expect(page.getByTestId('sat-block-link')).toHaveText(String(ordSat.block));
    await shot(page, 'sat');
    await page.close();
  });

  test('links to the block the sat was mined in', async () => {
    const { sat } = galleryCat;
    const ordSat = await ordJson<{ block: number }>(`/sat/${sat}`);
    const page = await context.newPage();
    await page.goto(`${FRONTEND_URL}/sat/${sat}`, { waitUntil: 'domcontentloaded' });
    await page.getByTestId('sat-block-link').click();
    await expect(page).toHaveURL(new RegExp(`/block/${ordSat.block}$`));
    await expect(page.getByTestId('block-heading')).toHaveText(`Block ${ordSat.block}`);
    await page.close();
  });
});

test.describe('What nobody has minted, mined or could have', () => {
  /** Chromium logs every 4xx answer as an error without its URL; the page under test asked for it. */
  const expectAnswer = (status: 400 | 404, what: string) =>
    browserErrorGuard.expectBrowserError(new RegExp(`Failed to load resource: the server responded with a status of ${status}`), what);

  async function open(route: string): Promise<Page> {
    const page = await context.newPage();
    await page.goto(`${FRONTEND_URL}${route}`, { waitUntil: 'domcontentloaded' });
    return page;
  }

  test('a cat nobody minted: the page says it does not exist', async () => {
    expectAnswer(404, 'the page asks for a cat number nobody minted');
    const page = await context.newPage();
    const owner = page.waitForResponse(`${CAT21_ORD_URL}/cat/99999999`);
    await page.goto(`${FRONTEND_URL}/cat/99999999`, { waitUntil: 'domcontentloaded' });
    expect((await owner).status()).toBe(404);
    await expect(page.getByRole('alert')).toContainText('This cat does not exist (yet).');
    await page.close();
  });

  test('a block nobody mined: no cats; a block that is no number: the page says it could not load it', async () => {
    const unmined = await open('/block/99999999');
    await expect(unmined.getByTestId('gallery-empty')).toHaveText('No cats minted in this block.');
    await unmined.close();
    expectAnswer(400, 'the page asks cat21-ord for a block that is no number');
    const invalid = await open('/block/none');
    await expect(invalid.getByTestId('block-error')).toContainText('Failed to load block data.');
    await invalid.close();
  });

  test('a text that is no address: the page says it could not load the cats', async () => {
    expectAnswer(400, 'the page asks cat21-ord for an address that is none');
    const page = await open('/address/not-an-address');
    await expect(page.getByRole('alert')).toContainText("Couldn't load the cats for this address.");
    await page.close();
  });

  test('a sat nobody mined: its name and block without an owner; a sat that is no number: the page says it could not load it', async () => {
    // The last sat there will ever be.
    const unmined = await open('/sat/2099999997689999');
    await expect(unmined.getByTestId('sat-name')).toHaveText('a');
    await expect(unmined.getByTestId('sat-block-link')).toHaveText('6929999');
    await expect(unmined.getByTestId('sat-owner-link')).toHaveCount(0);
    await unmined.close();
    expectAnswer(400, 'the page asks both ords for a sat that is no number');
    const invalid = await open('/sat/none');
    await expect(invalid.getByTestId('sat-error')).toContainText('Failed to load sat data.');
    await invalid.close();
  });
});

test.describe('Cross-links from the cat detail page', () => {
  test('opens the block the cat was minted in', async () => {
    const { cat, blockHeight } = galleryCat;
    const page = await context.newPage();
    await page.goto(`${FRONTEND_URL}/cat/${cat.catNumber}`, { waitUntil: 'domcontentloaded' });
    await page.locator('a[href^="/block/"]').first().click();
    await expect(page).toHaveURL(new RegExp(`/block/${blockHeight}$`));
    await expect(page.getByTestId('block-heading')).toHaveText(`Block ${blockHeight}`);
    await page.close();
  });

  test('opens the sat the cat sits on', async () => {
    const { cat, sat } = galleryCat;
    const page = await context.newPage();
    await page.goto(`${FRONTEND_URL}/cat/${cat.catNumber}`, { waitUntil: 'domcontentloaded' });
    await page.locator('a[href^="/sat/"]').first().click();
    await expect(page).toHaveURL(new RegExp(`/sat/${sat}$`));
    await expect(page.getByTestId('sat-heading')).toHaveText(`Sat ${sat}`);
    await page.close();
  });
});

test.describe('White on Bitcoin orange (HQ FAMILY_UX)', () => {
  test('headings and control labels are white on orange, running text and exact values dark ink', async () => {
    const { owner } = galleryCat;
    const page = await context.newPage();
    await page.goto(`${FRONTEND_URL}/address/${owner}`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('address-cat-count')).toHaveText('Cats (1)');

    const white = {
      'page heading (h1)': '[data-testid="address-heading"]',
      'section heading (h2)': '[data-testid="address-cat-count"]',
      'header Connect button': '[data-testid="wallet-connect-btn"]',
      'family footer heading': '[data-testid="family-footer"] h2',
    };
    for (const [name, selector] of Object.entries(white)) {
      expect(await textOnGround(page, selector), name).toEqual({ text: WHITE, ground: BITCOIN_ORANGE });
    }
    // The exception covers labels and headings only: the address is a value
    // a person reads exactly, so it stays dark ink on the same ground.
    expect(await textOnGround(page, '[data-testid="address-value"]'), 'the address').toEqual({ text: INK, ground: BITCOIN_ORANGE });
    await page.close();
  });

  test('a selected control is filled white with orange text, the burger is white', async () => {
    const page = await context.newPage();
    await page.goto(`${FRONTEND_URL}/address/${galleryCat.owner}`, { waitUntil: 'domcontentloaded' });
    await page.getByTestId('nav-search').click();

    // Open the gallery cat's own category, so its trait rows have chips on
    // this lane's small chain (the default tab can be empty here, leaving only
    // the rarity row, whose "all" clears a filter and is never selected).
    const catRes = await fetch(`${BACKEND_URL}/api/cat/${galleryCat.cat.catNumber}`);
    expect(catRes.status, 'the gallery cat from the backend').toBe(200);
    const { category } = (await catRes.json()) as { category: string };
    const tab = page.getByRole('navigation', { name: 'Cat category' }).getByRole('button', { name: category, exact: true });
    await clickUntilEffect(tab, page.locator('.category-tab[aria-pressed="true"]', { hasText: category }), { label: `category tab ${category}` });

    // The trait rows re-render when the facet counts arrive, and a click on the
    // row being replaced is lost; retry while nothing is selected yet.
    const colors = page.getByRole('group', { name: 'COLOR', exact: true }).getByTestId('trait-option');
    const pressed = page.locator('[data-testid="trait-option"][aria-pressed="true"]');
    await clickUntilEffect(colors.first(), pressed.first(), {
      label: 'first colour option',
      stillPreClick: async () => (await pressed.count()) === 0,
    });

    // Selected is marked by the white fill, never by dark text (HQ FAMILY_UX).
    expect(await textOnGround(page, '[data-testid="nav-search"]'), 'current nav item').toEqual({ text: BITCOIN_ORANGE, ground: WHITE });
    expect(await textOnGround(page, '[data-testid="trait-option"][aria-pressed="true"]'), 'selected trait').toEqual({ text: BITCOIN_ORANGE, ground: WHITE });

    await page.setViewportSize({ width: 390, height: 844 });
    const toggle = page.getByTestId('nav-toggle');
    await expect(toggle).toBeVisible();
    expect(await textOnGround(page, '[data-testid="nav-toggle"]'), 'burger, closed').toEqual({ text: WHITE, ground: BITCOIN_ORANGE });
    await toggle.click();
    await expect(toggle).toHaveClass(/is-open/);
    expect((await textOnGround(page, '[data-testid="nav-toggle"]')).text, 'burger, open').toBe(WHITE);
    await page.close();
  });
});

test.describe('Disabled controls (one look, never for a missing wallet)', () => {
  test('without a wallet the cat page bids Connect, not dead Sell, Buy and Send', async () => {
    const page = await context.newPage();
    await page.goto(`${FRONTEND_URL}/cat/${galleryCat.cat.catNumber}`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('cat-actions-connect')).toHaveText('Connect a wallet to buy, sell or send this cat.');
    await expect(page.getByTestId('wallet-connect-form-btn')).toBeEnabled();
    for (const id of ['cat-action-sell', 'cat-action-buy', 'cat-action-send', 'cat-active-ask-buy']) {
      await expect(page.getByTestId(id), id).toHaveCount(0);
    }
    await page.close();
  });

  test('a disabled control is a dashed frame with the label at reduced strength', async () => {
    const page = await context.newPage();
    // The dashboard link shows only with a wallet; the trade page is the entry.
    await page.goto(`${FRONTEND_URL}/dashboard/trade`, { waitUntil: 'domcontentloaded' });
    await page.getByTestId('trade-make-link').click();
    const lookup = page.getByTestId('place-bid-lookup-cta');
    await expect(lookup, 'Look up with an empty cat number').toBeDisabled();
    const look = await lookup.evaluate((el) => {
      const cs = getComputedStyle(el);
      return { text: cs.color, border: `${cs.borderTopStyle} ${cs.borderTopColor}`, cursor: cs.cursor };
    });
    expect(look).toEqual({ text: 'rgba(255, 255, 255, 0.6)', border: 'dashed rgba(255, 255, 255, 0.6)', cursor: 'not-allowed' });
    await page.close();
  });
});

test.describe('About page', () => {
  test('sets every identifier in code at the size of the sentence around it', async () => {
    const { cat } = galleryCat;
    const page = await context.newPage();
    await page.goto(`${FRONTEND_URL}/cat/${cat.catNumber}`, { waitUntil: 'domcontentloaded' });
    await page.getByTestId('nav-about').click();
    await expect(page.getByTestId('about-heading')).toHaveText('About CAT-21');
    const sizes = await measureCodeSizes(page);
    expect(sizes.measured, 'the About page names nLockTime, 21 and the genesis sat in code').toBeGreaterThanOrEqual(10);
    expect(sizes.mismatches).toEqual([]);
    await page.close();
  });

  test('fits a 320 px phone without scrolling sideways', async () => {
    const { cat } = galleryCat;
    const page = await context.newPage();
    await page.setViewportSize({ width: 320, height: 844 });
    await page.goto(`${FRONTEND_URL}/cat/${cat.catNumber}`, { waitUntil: 'domcontentloaded' });
    await page.getByTestId('nav-toggle').click();
    await page.getByTestId('nav-about').click();
    await expect(page.getByTestId('about-heading')).toHaveText('About CAT-21');
    await page.evaluate(() => document.fonts.ready);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, 'the About page is wider than a 320 px screen by this many px').toBe(0);
    await page.close();
  });
});

test.describe('The Ordpool family footer', () => {
  test('shows every member name whole, on phones, tablets and desktops', async () => {
    const page = await context.newPage();
    await page.goto(`${FRONTEND_URL}/cat/${galleryCat.cat.catNumber}`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('family-footer')).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    // Both sides of every breakpoint, plus common phone and tablet widths. The
    // card clips what is wider than itself, so the page never scrolls sideways
    // and only the name row can tell.
    for (const width of [320, 360, 380, 381, 390, 600, 720, 721, 768, 1024, 1140, 1141, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      const rows = await page.getByTestId(/^family-member-/).locator('.family-name-row').evaluateAll(
        (all) => all.map((row) => ({ name: row.textContent?.trim(), cutPx: row.scrollWidth - row.clientWidth })));
      expect(rows, 'the footer lists the whole family').toHaveLength(4);
      expect(rows.filter((row) => row.cutPx > 0), `names cut off at ${width} px`).toEqual([]);
    }
    await page.close();
  });
});
