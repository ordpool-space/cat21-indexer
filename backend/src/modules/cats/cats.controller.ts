import {
  Controller,
  Get,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  OnModuleInit,
  Param,
  ParseIntPipe,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiPermanentRedirectResponse,
  ApiProduces,
  ApiQuery,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
} from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { FastifyReply, FastifyRequest } from 'fastify';
import * as sharp from 'sharp';
import { renderFontsReady } from '../../render-fonts';
import { ExpiringCache } from '../shared/cache/expiring-cache';
import { CATEGORY_RANGES } from '../shared/categories';
import { CatsService, type SearchFilters } from './cats.service';
import { CatDto, CatNumbersPaginatedResultDto, CatSearchQueryDto, CatSearchResultDto, CatsPaginatedResultDto, ExtendedHealthDto, FeeRateSampleDto, HealthDto, StatusDto } from './dto/cat.dto';

// Used for the images of settled cats (see `isSettled`): the art follows from
// the mint tx and its block, so a year-long edge cache is fine. Also used for
// the detail of a settled cat whose category is fully minted (closed): at that
// point rarity is frozen and the whole row stops changing.
const IMMUTABLE_CACHE_CONTROL = 'public, max-age=86400, s-maxage=31536000, immutable';

// Used for the detail of a cat whose category is still open, and for
// everything about a cat that is not settled yet. The rarity fields
// (rarityRank/rarityBits/rarityCategoryTotal) shift each time a new cat mints
// into the same category. Short edge cache absorbs traffic bursts; changes
// propagate within minutes.
const SHORT_CACHE_CONTROL = 'public, max-age=60, s-maxage=300';

/**
 * How long after its block a cat counts as settled. Until then its block can
 * still be replaced, which changes its image and can change its number, and a
 * copy in a browser cannot be taken back. The sync follows replaced blocks 20
 * heights down (`CHECKED_HEIGHTS`), about 3.5 hours; a day leaves room for slow
 * blocks and for the up to two hours a block's time may be ahead.
 */
const SETTLED_AFTER_MS = 24 * 60 * 60 * 1000;

function isSettled(cat: Pick<CatDto, 'mintedAt'>): boolean {
  return Date.now() - Date.parse(cat.mintedAt) >= SETTLED_AFTER_MS;
}

/** Cache-Control of a cat's images. */
function imageCacheControl(cat: CatDto): string {
  return isSettled(cat) ? IMMUTABLE_CACHE_CONTROL : SHORT_CACHE_CONTROL;
}

/**
 * Images kept in memory per kind (LRU). An SVG is 38 kB on average and 93 kB
 * at most (61 cats read from the API on 2026-12-22), a WebP thumbnail 1.4 to
 * 9.3 kB, a social card 27 to 47 kB (cat #0 and one other parser input). At
 * those sizes the three maps hold at most about 93 + 2 + 9.5 MB when full.
 * The SVG map is the largest because every page of the site shows SVGs; the
 * WebP is there for links from elsewhere.
 */
export const IMAGE_CACHE_ENTRIES = { svg: 1_000, webp: 200, social: 200 } as const;

/** What fixes a cat's art: its mint tx and block. The number is in the file name only. */
function imageKey(cat: CatDto): string {
  return `${cat.txHash}:${cat.blockHash}`;
}

/**
 * Answer 308 with the canonical image URL when this request spelled the cat
 * number non-canonically (`007`, `+7`, `-0`) or carried a query string, and
 * return true. Every spelling and every query is its own edge cache key, so
 * without this each variant of one image would reach the origin and render
 * again. The redirect itself is permanent and edge-cacheable.
 */
export function redirectToCanonical(request: FastifyRequest, reply: FastifyReply, catNumber: number, file: string): boolean {
  const raw = (request.params as Record<string, string | undefined>).catNumber;
  const hasQuery = request.url.includes('?');
  if (raw === String(catNumber) && !hasQuery) return false;
  reply
    .code(308)
    .header('Location', `/api/cat/${catNumber}/${file}`)
    .header('Cache-Control', IMMUTABLE_CACHE_CONTROL)
    .send();
  return true;
}

/**
 * Await `work`; when it fails, mark the reply `no-store` before rethrowing,
 * because a 404 for a not-yet-synced cat must never be edge-cached (see the
 * repo's Cache-Control rule).
 */
async function noStoreOnError<T>(reply: FastifyReply, work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (err) {
    reply.header('Cache-Control', 'no-store');
    throw err;
  }
}

/** Per-IP budget of `/api/cats/search/:itemsPerPage/:currentPage`. */
export const SEARCH_REQUESTS_PER_MINUTE = 120;

/** Fee rates one samples request may name, and how many such requests a client has per minute. */
export const MAX_SAMPLE_RATES = 100;
export const SAMPLE_REQUESTS_PER_MINUTE = 30;

/**
 * Pick the right Cache-Control for a cat detail response. Settled cats whose
 * category is closed AND whose rarity and mint value have been computed
 * are fully frozen: immutable. Everything else gets the short TTL so
 * rarity updates and the mint-value backfill propagate.
 */
function cacheControlFor(cat: CatDto): string {
  const range = CATEGORY_RANGES[cat.category];
  const closed =
    isSettled(cat) &&
    cat.value !== null &&
    cat.rarityRank !== null &&
    cat.rarityCategoryTotal !== null &&
    range !== undefined &&
    cat.rarityCategoryTotal >= range[2];
  return closed ? IMMUTABLE_CACHE_CONTROL : SHORT_CACHE_CONTROL;
}

@ApiTags('api')
@Controller('api')
export class CatsController implements OnModuleInit {
  private readonly logger = new Logger(CatsController.name);

  constructor(private readonly catsService: CatsService) {}

  /** Checks at boot that cat images can render text; says so loudly when not. */
  async onModuleInit(): Promise<void> {
    if (!(await renderFontsReady())) {
      this.logger.error('Text in cat images does not render as glyphs (render fonts missing): image.webp and social.png answer 503 until fixed');
    }
  }

  /**
   * Throws 503 while text cannot render as glyphs. A cat image rendered then
   * would show boxes instead of the whitepaper or manifesto text and stay at
   * the edge for a year, so no image is better than that one.
   */
  private async assertRenderFonts(): Promise<void> {
    if (!(await renderFontsReady())) {
      throw new ServiceUnavailableException('Cat images cannot be rendered right now');
    }
  }

  @Get('health')
  @ApiOperation({ summary: 'Health check', description: 'Lean liveness probe: confirms the Node process is alive. Used by Koyeb container health checks; does NOT query the database. For truthful service health (DB reachability, sync freshness), use /api/extendedHealth.' })
  @ApiOkResponse({ type: HealthDto })
  getHealth(): HealthDto {
    return this.catsService.getHealth();
  }

  @Get('extendedHealth')
  @ApiOperation({ summary: 'Extended health check', description: 'Truthful service health: runs a live SELECT 1 against the database and reports sync freshness. Returns 200 when the DB is reachable (even if sync is stalled; status is then "degraded"), or 503 when the DB ping fails ("down"). Intended for external monitors and humans, not for container liveness probes.' })
  @ApiOkResponse({ type: ExtendedHealthDto, description: 'DB reachable. status is "ok" when sync is fresh or "degraded" when stalled.' })
  @ApiServiceUnavailableResponse({ type: ExtendedHealthDto, description: 'DB unreachable. The response body is an ExtendedHealthDto with status: "down" and database.error set.' })
  async getExtendedHealth(@Res({ passthrough: true }) reply: FastifyReply): Promise<ExtendedHealthDto> {
    reply.header('Cache-Control', 'no-store');
    const health = await this.catsService.getExtendedHealth();
    if (health.status === 'down') {
      throw new ServiceUnavailableException(health);
    }
    return health;
  }

  @Get('status')
  @ApiOperation({ summary: 'Sync status', description: 'Returns the total number of indexed cats and the last synced cat number.' })
  @ApiOkResponse({ type: StatusDto })
  async getStatus(): Promise<StatusDto> {
    return this.catsService.getStatus();
  }

  @Get('cat/:catNumber')
  @ApiOperation({ summary: 'Get cat by number', description: 'Returns a single CAT-21 cat with all traits by its cat number (0-based).' })
  @ApiParam({ name: 'catNumber', description: 'Cat number (0-based)', example: 0 })
  @ApiOkResponse({ type: CatDto, description: 'The cat with all computed traits' })
  @ApiNotFoundResponse({ description: 'No cat found with this number' })
  async getCatByNumber(
    @Param('catNumber', ParseIntPipe) catNumber: number,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<CatDto> {
    const cat = await this.catsService.getCatByNumber(catNumber);
    if (!cat) {
      reply.header('Cache-Control', 'no-store');
      throw new NotFoundException(`Cat #${catNumber} not found`);
    }
    reply.header('Cache-Control', cacheControlFor(cat));
    return cat;
  }

  @Get('tx/:txHash')
  @ApiOperation({ summary: 'Get cat by transaction hash', description: 'Returns a single CAT-21 cat by the mint transaction hash (64-char hex).' })
  @ApiParam({ name: 'txHash', description: 'Transaction hash (64-char hex)', example: '98316dcb21daaa221865208fe0323616ee6dd84e6020b78bc6908e914ac03892' })
  @ApiOkResponse({ type: CatDto, description: 'The cat with all computed traits' })
  @ApiNotFoundResponse({ description: 'No cat found with this transaction hash' })
  async getCatByTxHash(
    @Param('txHash') txHash: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<CatDto> {
    if (!/^[a-f0-9]{64}$/.test(txHash)) {
      reply.header('Cache-Control', 'no-store');
      throw new NotFoundException(`Invalid tx hash`);
    }
    const cat = await this.catsService.getCatByTxHash(txHash);
    if (!cat) {
      reply.header('Cache-Control', 'no-store');
      throw new NotFoundException(`Cat with tx ${txHash} not found`);
    }
    reply.header('Cache-Control', cacheControlFor(cat));
    return cat;
  }

  // Rendered images, kept in memory once made. The key names the mint tx and
  // its block (`imageKey`), and the art is fixed by both, so an entry never goes
  // stale. Each map is bounded (LRU), concurrent
  // requests for one image share one render, and a 404 or a failed render
  // is never kept (a cat that syncs later must appear).
  private readonly svgs = new ExpiringCache<string, string>(Infinity, IMAGE_CACHE_ENTRIES.svg);
  private readonly webps = new ExpiringCache<string, Buffer>(Infinity, IMAGE_CACHE_ENTRIES.webp);
  private readonly socialCards = new ExpiringCache<string, Buffer>(Infinity, IMAGE_CACHE_ENTRIES.social);

  /** The cat whose image was asked for, or a NotFoundException. */
  private async imageCat(catNumber: number): Promise<CatDto> {
    const cat = await this.catsService.getCatByNumber(catNumber);
    if (!cat) throw new NotFoundException(`Cat #${catNumber} not found`);
    return cat;
  }

  /** The cat's SVG, or a NotFoundException. */
  private catSvg(cat: CatDto): Promise<string> {
    return this.svgs.getOrLoad(imageKey(cat), async () => {
      const svg = await this.catsService.getCatSvg(cat.catNumber, cat.blockHash);
      if (!svg) throw new NotFoundException(`Cat #${cat.catNumber} not found`);
      return svg;
    });
  }

  @Get('cat/:catNumber/image.svg')
  @ApiOperation({ summary: 'Get cat SVG image', description: 'Returns the cat as an SVG image. The image is deterministically generated from the transaction and block hash. A non-canonical number (leading zeros, a sign) or a query string answers 308 to the canonical URL.' })
  @ApiParam({ name: 'catNumber', description: 'Cat number (0-based)', example: 0 })
  @ApiProduces('image/svg+xml')
  @ApiOkResponse({ description: 'SVG image of the cat' })
  @ApiPermanentRedirectResponse({ description: 'Non-canonical URL: Location names /api/cat/<n>/image.svg' })
  @ApiNotFoundResponse({ description: 'No cat found with this number' })
  async getCatSvg(
    @Param('catNumber', ParseIntPipe) catNumber: number,
    @Req() request: FastifyRequest,
    @Res() reply: FastifyReply,
  ) {
    if (redirectToCanonical(request, reply, catNumber, 'image.svg')) return;
    const cat = await noStoreOnError(reply, this.imageCat(catNumber));
    const svg = await noStoreOnError(reply, this.catSvg(cat));
    return reply
      .header('Cache-Control', imageCacheControl(cat))
      .header('Content-Type', 'image/svg+xml')
      .header('Content-Disposition', `inline; filename="cat21-${catNumber}.svg"`)
      .send(svg);
  }

  @Get('cat/:catNumber/image.webp')
  @ApiOperation({ summary: 'Get cat WebP image', description: 'Returns the cat as a lossless WebP image (440x440). Optimized for gallery thumbnails. A non-canonical number (leading zeros, a sign) or a query string answers 308 to the canonical URL.' })
  @ApiParam({ name: 'catNumber', description: 'Cat number (0-based)', example: 0 })
  @ApiProduces('image/webp')
  @ApiOkResponse({ description: 'WebP image of the cat' })
  @ApiPermanentRedirectResponse({ description: 'Non-canonical URL: Location names /api/cat/<n>/image.webp' })
  @ApiServiceUnavailableResponse({ description: 'Text in cat images cannot render right now (render fonts missing); never cached' })
  @ApiNotFoundResponse({ description: 'No cat found with this number' })
  async getCatWebp(
    @Param('catNumber', ParseIntPipe) catNumber: number,
    @Req() request: FastifyRequest,
    @Res() reply: FastifyReply,
  ) {
    if (redirectToCanonical(request, reply, catNumber, 'image.webp')) return;
    const cat = await noStoreOnError(reply, this.imageCat(catNumber));
    const webp = await noStoreOnError(reply, this.webps.getOrLoad(imageKey(cat), async () => {
      await this.assertRenderFonts();
      const svg = await this.catSvg(cat);
      try {
        return await sharp(Buffer.from(svg))
          .resize(440, 440)
          .webp({ lossless: true })
          .toBuffer();
      } catch {
        throw new InternalServerErrorException(`Failed to render image for cat #${catNumber}`);
      }
    }));
    return reply
      .header('Cache-Control', imageCacheControl(cat))
      .header('Content-Type', 'image/webp')
      .header('Content-Disposition', `inline; filename="cat21-${catNumber}.webp"`)
      .send(webp);
  }

  @Get('cat/:catNumber/social.png')
  @ApiOperation({
    summary: 'Get cat social-share card',
    description:
      'Returns a 1200x630 PNG card sized for Open Graph / Twitter previews. The cat art is composited onto a full-bleed field of its own background colour, so a shared /cat/:catNumber link shows the specific cat instead of the generic site preview. A non-canonical number (leading zeros, a sign) or a query string answers 308 to the canonical URL.',
  })
  @ApiParam({ name: 'catNumber', description: 'Cat number (0-based)', example: 0 })
  @ApiProduces('image/png')
  @ApiOkResponse({ description: '1200x630 PNG social-share card' })
  @ApiPermanentRedirectResponse({ description: 'Non-canonical URL: Location names /api/cat/<n>/social.png' })
  @ApiServiceUnavailableResponse({ description: 'Text in cat images cannot render right now (render fonts missing); never cached' })
  @ApiNotFoundResponse({ description: 'No cat found with this number' })
  async getCatSocialCard(
    @Param('catNumber', ParseIntPipe) catNumber: number,
    @Req() request: FastifyRequest,
    @Res() reply: FastifyReply,
  ) {
    if (redirectToCanonical(request, reply, catNumber, 'social.png')) return;
    const cat = await noStoreOnError(reply, this.imageCat(catNumber));
    const card = await noStoreOnError(reply, this.socialCards.getOrLoad(imageKey(cat), async () => {
      await this.assertRenderFonts();
      const svg = await this.catSvg(cat);

      // og:image spec target — the 1.91:1 card platforms render at large size.
      const CARD_WIDTH = 1200;
      const CARD_HEIGHT = 630;
      // Cat art sized to sit inside the 630 height with breathing room.
      const CAT_SIZE = 560;
      // Full-bleed background = the cat's own background colour, so the square
      // art (which already carries that colour) melts into the card with no
      // visible seam. Genesis-orange fallback if a cat has no colour recorded.
      const background = cat.backgroundColors?.[0] ?? '#ff9900';

      try {
        const catPng = await sharp(Buffer.from(svg))
          .resize(CAT_SIZE, CAT_SIZE)
          .png()
          .toBuffer();

        return await sharp({
          create: { width: CARD_WIDTH, height: CARD_HEIGHT, channels: 4, background },
        })
          .composite([{ input: catPng, gravity: 'center' }])
          .png()
          .toBuffer();
      } catch {
        throw new InternalServerErrorException(`Failed to render social card for cat #${catNumber}`);
      }
    }));
    return reply
      .header('Cache-Control', imageCacheControl(cat))
      .header('Content-Type', 'image/png')
      .header('Content-Disposition', `inline; filename="cat21-${catNumber}-social.png"`)
      .send(card);
  }

  @Get('cats/:itemsPerPage/:currentPage')
  @ApiOperation({ summary: 'Get paginated cat list', description: 'Returns a paginated list of cats with all traits, sorted by newest first. Max 100 items per page. Use /api/cats/numbers/ for a lightweight alternative.' })
  @ApiParam({ name: 'itemsPerPage', description: 'Number of cats per page (max 100)', example: 48 })
  @ApiParam({ name: 'currentPage', description: 'Page number (1-based)', example: 1 })
  @ApiOkResponse({ type: CatsPaginatedResultDto, description: 'Paginated list of cats with total count' })
  @ApiBadRequestResponse({ description: 'itemsPerPage or currentPage is not a valid integer' })
  async getCats(
    @Param('itemsPerPage', ParseIntPipe) itemsPerPage: number,
    @Param('currentPage', ParseIntPipe) currentPage: number,
  ): Promise<CatsPaginatedResultDto> {
    return this.catsService.getCats(
      Math.max(1, Math.min(itemsPerPage, 100)),
      Math.max(1, currentPage),
    );
  }

  @Get('cats/numbers/:itemsPerPage/:currentPage')
  @ApiOperation({ summary: 'Get paginated cat numbers', description: 'Returns only cat numbers (no traits). Default sort is newest-first (catNumber DESC); pass ?sort=rarity to order by the rank of each cat inside its own category (rarityRank ASC, ties by catNumber, unranked cats last), so the categories interleave: rank 1 of every category (the Genesis Cat, then the rarest sub1k, sub10k, ... cat), then rank 2, and so on. It is not a global rarityBits order. Max 100 items per page.' })
  @ApiParam({ name: 'itemsPerPage', description: 'Number of cats per page (max 100)', example: 48 })
  @ApiParam({ name: 'currentPage', description: 'Page number (1-based)', example: 1 })
  @ApiQuery({ name: 'sort', required: false, description: 'Sort order: "newest" (default) or "rarity".', enum: ['newest', 'rarity'] })
  @ApiOkResponse({ type: CatNumbersPaginatedResultDto, description: 'Paginated list of cat numbers with total count' })
  @ApiBadRequestResponse({ description: 'itemsPerPage or currentPage is not a valid integer' })
  async getCatNumbers(
    @Param('itemsPerPage', ParseIntPipe) itemsPerPage: number,
    @Param('currentPage', ParseIntPipe) currentPage: number,
    @Query('sort') sort?: string,
  ): Promise<CatNumbersPaginatedResultDto> {
    return this.catsService.getCatNumbers(
      Math.max(1, Math.min(itemsPerPage, 100)),
      Math.max(1, currentPage),
      sort === 'rarity' ? 'rarity' : 'newest',
    );
  }

  // Declared before `cats/search/:itemsPerPage/:currentPage` so the static
  // path wins over the parametric one.
  //
  // Rate-limited because each call costs two DB queries (COUNT + OFFSET)
  // and is `Cache-Control: no-store`, so a flood can't be absorbed by the
  // edge cache. 30/min/IP matches realistic human dice-roll pacing with
  // room to spare; identifies abusers cleanly.
  @Get('cats/search/random')
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  @ApiOperation({
    summary: 'Pick one random cat matching the supplied trait filters',
    description:
      'Returns a single random cat number from the set that matches the same ' +
      'filter parameters as /cats/search. With no filters it picks a random ' +
      'cat from the entire collection. Returns 404 if no cat matches. ' +
      'Rate-limited to 30 requests per minute per IP.',
  })
  @ApiOkResponse({
    description: 'A single random matching cat number',
    schema: { type: 'object', properties: { catNumber: { type: 'number', example: 42 } } },
  })
  @ApiNotFoundResponse({ description: 'No cat matches the supplied filters' })
  @ApiBadRequestResponse({ description: 'A filter value is not in the allowed set or exceeds the per-filter length cap' })
  @ApiTooManyRequestsResponse({ description: 'Rate limit exceeded: wait a minute and try again' })
  async randomCat(
    @Query() query: CatSearchQueryDto,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<{ catNumber: number }> {
    reply.header('Cache-Control', 'no-store');
    const catNumber = await this.catsService.randomCatNumber(toSearchFilters(query));
    if (catNumber === null) {
      throw new NotFoundException('No cat matches the supplied filters');
    }
    return { catNumber };
  }

  // Rate-limited because an uncached search costs a COUNT, the page query
  // and fifteen facet queries. The service caches each filter set for 60 s,
  // so the limit bounds what a single client can push past that cache by
  // walking filter combinations and page numbers. The homepage gallery uses
  // this route for every visitor, one call per page or tab change, so the
  // limit leaves a person clicking through pages far from it.
  @Get('cats/search/:itemsPerPage/:currentPage')
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { ttl: 60_000, limit: SEARCH_REQUESTS_PER_MINUTE } })
  @ApiTooManyRequestsResponse({ description: 'Rate limit exceeded: wait a minute and try again' })
  @ApiOperation({
    summary: 'Search cats by traits',
    description:
      'Returns paginated cat numbers matching the supplied trait filters. ' +
      'Each filter accepts a comma-separated list of values (OR within a filter). ' +
      'Multiple filters are AND-combined. An empty filter (no query params) ' +
      'returns the full result set, equivalent to /cats/numbers/. ' +
      'Answers are cached for 60 seconds, so a cat minted in that window can be missing. ' +
      'Rate-limited to 120 requests per minute per IP.',
  })
  @ApiParam({ name: 'itemsPerPage', description: 'Number of cats per page (max 100)', example: 48 })
  @ApiParam({ name: 'currentPage', description: 'Page number (1-based)', example: 1 })
  @ApiOkResponse({ type: CatSearchResultDto, description: 'Paginated list of matching cat numbers, total count, and per-dimension facet counts for chip rendering' })
  @ApiBadRequestResponse({ description: 'A filter value is not in the allowed set, exceeds the per-filter length cap, or itemsPerPage/currentPage is not a valid integer' })
  async searchCats(
    @Param('itemsPerPage', ParseIntPipe) itemsPerPage: number,
    @Param('currentPage', ParseIntPipe) currentPage: number,
    @Query() query: CatSearchQueryDto,
  ): Promise<CatSearchResultDto> {
    return this.catsService.searchCatNumbers(
      toSearchFilters(query),
      Math.max(1, Math.min(itemsPerPage, 100)),
      Math.max(1, currentPage),
      query.sort === 'rarity' ? 'rarity' : 'newest',
    );
  }

  // Rate-limited because the answer is not cached. The colour page asks once per
  // change of its inputs.
  @Get('cats/debug/samples-by-feerate')
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { ttl: 60_000, limit: SAMPLE_REQUESTS_PER_MINUTE } })
  @ApiOperation({
    summary: 'Sample cats by fee rate (debug)',
    description:
      'For each fee rate in the `rates` query parameter, returns the cat ' +
      'closest to that rate within ±0.5 sat/vB. Used by the frontend color ' +
      'debug page to anchor each fee-rate row to a real minted cat. Values ' +
      `that are no fee rate and those after the first ${MAX_SAMPLE_RATES} are left out. ` +
      `Rate-limited to ${SAMPLE_REQUESTS_PER_MINUTE} requests per minute per IP.`,
  })
  @ApiQuery({ name: 'rates', type: String, description: `Comma-separated list of fee rates (sat/vB), max ${MAX_SAMPLE_RATES} entries`, example: '1,2,5,10,69,75,420,600' })
  @ApiOkResponse({ type: FeeRateSampleDto, isArray: true })
  @ApiTooManyRequestsResponse({ description: 'Rate limit exceeded: wait a minute and try again' })
  async sampleCatsByFeeRate(@Query('rates') rates?: string): Promise<FeeRateSampleDto[]> {
    if (!rates) return [];
    const parsed = rates
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
      .slice(0, MAX_SAMPLE_RATES)
      .map((s) => Number(s))
      .filter((n) => Number.isFinite(n) && n >= 0);
    return this.catsService.findSamplesByFeeRate(parsed);
  }
}

function toSearchFilters(q: CatSearchQueryDto): SearchFilters {
  return {
    eyes:       splitCsv(q.eyes),
    pose:       splitCsv(q.pose),
    expression: splitCsv(q.expression),
    pattern:    splitCsv(q.pattern),
    background: splitCsv(q.background),
    crown:      splitCsv(q.crown),
    glasses:    splitCsv(q.glasses),
    category:   splitCsv(q.category),
    gender:     splitCsv(q.gender),
    color:      splitCsv(q.color),
    genesis:    splitCsv(q.genesis),
    rarity:     splitCsv(q.rarity),
  };
}

/**
 * `"a,b, c"` → `['a','b','c']`; `""` / undefined → undefined.
 * Capped at 32 distinct values per filter — the largest legit trait row
 * (color, 7 chips) fits with room to spare; anything bigger is abuse
 * trying to balloon the SQL `IN (…)` clause.
 */
function splitCsv(value: string | undefined): string[] | undefined {
  if (!value) return undefined;
  const parts = value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .slice(0, 32);
  return parts.length > 0 ? parts : undefined;
}
