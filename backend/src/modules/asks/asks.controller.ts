import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseIntPipe,
  Post,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiCreatedResponse,
  ApiExtraModels,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiPayloadTooLargeResponse,
  ApiParam,
  ApiTags,
  ApiTooManyRequestsResponse,
  getSchemaPath,
} from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { FastifyReply } from 'fastify';

import {
  Cat21SessionAddress,
  Cat21SessionGuard,
} from '../shared/cat21-session.guard';
import { CreateAskDto } from './dto/create-ask.dto';
import { AskDto, PaginatedAsksDto } from './dto/ask.dto';
import { AsksService } from './asks.service';

// Per the backend HARD RULE (Cache-Control):
// - Errors and "not listed" (null) → no-store (an ask can appear or
//   be archived at any moment; caching either answer shadows the change).
// - Paginated feed → no header (dynamic, edge bypasses cache).
// - Single ask → short max-age (60s) so a new ask shows up
//   within a minute; a stale one for a moved cat is culled by the
//   archiver within an hour regardless of cache TTL.
const SINGLE_ASK_CACHE_CONTROL = 'public, max-age=60, s-maxage=60';
const NO_STORE = 'no-store';

@ApiTags('asks')
@Controller('api/v1/asks')
export class AsksController {
  constructor(private readonly asks: AsksService) {}

  @Post()
  @HttpCode(201)
  // Rate limit: 5 ask publishes / minute / IP. Guards our ord
  // instance against DoS via valid-but-flooded POSTs (each POST costs
  // ~2 ord API calls). Legitimate sellers won't publish more than a
  // handful of asks per minute across their entire cat inventory;
  // an attacker flooding with session-authed junk is capped hard.
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  // The throttler comes first, so a request with a refused session counts too.
  @UseGuards(ThrottlerGuard, Cat21SessionGuard)
  @ApiOperation({
    summary: 'Create or overwrite a cat ask',
    description:
      "Publishes a sell intent to the CAT-21 orderbook. Authentication is header-based " +
      "via the Cat21SessionGuard (X-Cat21-Session-Address / -Valid-Until / -Signature). " +
      "The session address must match `dto.ordinalsAddress`. The server cross-checks " +
      "with ord that the address really owns cat #`catNumber` at outpoint `catTxid:catVout` " +
      "RIGHT NOW. Any tamper is rejected with a specific error code. cat_number is unique " +
      "(re-POSTing for a cat OVERWRITES the previous ask, the price change flow). " +
      "Rate-limited to 5/min/IP.",
  })
  @ApiPayloadTooLargeResponse({ description: 'The body is over 1 MiB, or has too many keys and list items.' })
  @ApiTooManyRequestsResponse({ description: 'Exceeded 5 ask publishes per minute per IP.' })
  @ApiCreatedResponse({ type: AskDto })
  @ApiBadRequestResponse({
    description:
      'Rejection with a code:\n' +
      '- `network-mismatch`: DTO network doesn\'t match this backend\'s deployment\n' +
      '- `session-address-mismatch`: session address ≠ dto.ordinalsAddress\n' +
      '- `headline-not-in-bundle`: catNumber not in cats[]\n' +
      '- `outpoint-lookup-failed`: electrs could not answer for the UTXO\n' +
      '- `ord-lookup-failed`: upstream ord unreachable\n' +
      '- `cat-not-found`: ord does not know this cat (or it sits at an unspendable output)\n' +
      '- `invalid-pay-to`: payTo is not an address of this network\n' +
      '- `cats-bundle-drift`: signed cats bundle no longer matches the UTXO\n' +
      '- `not-current-owner`: session address is not the current on-chain owner\n' +
      '- `outpoint-mismatch`: cat has moved; re-submit against the current UTXO',
  })
  async create(
    @Body() dto: CreateAskDto,
    @Cat21SessionAddress() sessionAddress: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<AskDto> {
    try {
      const created = await this.asks.create(dto, sessionAddress);
      reply.header('Cache-Control', NO_STORE);
      return created;
    } catch (err) {
      reply.header('Cache-Control', NO_STORE);
      throw err;
    }
  }

  @Get('cat/:catNumber')
  @ApiOperation({
    summary: 'Get the active ask for a cat',
    description:
      'Returns the active ask for cat #catNumber, or null if the cat is not currently ' +
      'listed. "Not listed" is a normal state, so it answers 200, not an error. ' +
      'The seller is authenticated by the Cat21 session token (a BIP-322 signature over the session message, not over this ask). At insert the server checks that the session address holds the UTXO (electrs) and that ord lists the submitted cats on it. `askSats` and `payTo` are what the seller submitted under that session; no signature covers them, so a client trusts cat21-indexer for them.',
  })
  @ApiParam({
    name: 'catNumber',
    description: 'Cat number (0 = Genesis Cat).',
    example: 42,
    schema: { type: 'integer', minimum: 0 },
  })
  @ApiExtraModels(AskDto)
  @ApiOkResponse({
    description: 'The active ask, or null when the cat is not listed.',
    schema: { allOf: [{ $ref: getSchemaPath(AskDto) }], nullable: true },
  })
  async findByCatNumber(
    @Param('catNumber', ParseIntPipe) catNumber: number,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<AskDto | null> {
    const ask = await this.asks.findByCatNumber(catNumber);
    if (!ask) {
      // An ask can appear at any moment, so "not listed" is never cached.
      reply.header('Cache-Control', NO_STORE);
      return null;
    }
    reply.header('Cache-Control', SINGLE_ASK_CACHE_CONTROL);
    return ask;
  }

  @Get(':itemsPerPage/:currentPage')
  @ApiOperation({
    summary: 'Browse the CAT-21 orderbook',
    description:
      'Paginated feed of all active asks, most recently listed first. Bounded at ' +
      '100 items per page. No Cache-Control set, so the edge bypasses the cache (orderbook changes ' +
      'per ask/archive).',
  })
  @ApiParam({
    name: 'itemsPerPage',
    description: 'Page size, 1..100.',
    example: 25,
    schema: { type: 'integer', minimum: 1, maximum: 100 },
  })
  @ApiParam({
    name: 'currentPage',
    description: 'Page number, 1-indexed.',
    example: 1,
    schema: { type: 'integer', minimum: 1 },
  })
  @ApiOkResponse({ type: PaginatedAsksDto })
  async findPaginated(
    @Param('itemsPerPage', ParseIntPipe) itemsPerPage: number,
    @Param('currentPage', ParseIntPipe) currentPage: number,
  ): Promise<PaginatedAsksDto> {
    return this.asks.findPaginated(itemsPerPage, currentPage);
  }

  @Delete('cat/:catNumber')
  @HttpCode(204)
  // The throttler comes first, so a request with a refused session counts too.
  @UseGuards(ThrottlerGuard, Cat21SessionGuard)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({
    summary: 'Withdraw an ask (seller unlists)',
    description:
      'Removes the ask for cat #catNumber from the open orderbook iff the session token ' +
      "proves control of the ask's `ordinalsAddress`; the row is kept in the orderbook " +
      'archive as `cancelled`. The archiver uses AsksService directly and is ' +
      "unaffected by this route's auth.",
  })
  @ApiNoContentResponse({ description: 'Withdrawn (or already absent; a wrong-owner request also 204s without leaking whether the row existed).' })
  async delete(
    @Param('catNumber', ParseIntPipe) catNumber: number,
    @Cat21SessionAddress() sessionAddress: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<void> {
    // Ownership-scoped delete: returns true iff a row matching both
    // catNumber AND ordinalsAddress existed. Non-owner or missing
    // row both 204 so we don't leak which asks exist to callers
    // holding a valid session token for the wrong address.
    await this.asks.cancelByCatNumberIfOwnedBy(catNumber, sessionAddress);
    reply.header('Cache-Control', NO_STORE);
  }
}
