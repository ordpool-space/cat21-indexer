import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  Param,
  ParseIntPipe,
  Post,
  Query,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiPayloadTooLargeResponse,
  ApiParam,
  ApiQuery,
  ApiTags,
  ApiTooManyRequestsResponse,
} from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { FastifyReply } from 'fastify';

import {
  ApiSessionHeaders,
  Cat21SessionAddress,
  Cat21SessionGuard,
} from '../shared/cat21-session.guard';
import { BidDto, PaginatedBidsDto } from './dto/bid.dto';
import { CreateBidDto } from './dto/create-bid.dto';
import { BidsService } from './bids.service';

const SINGLE_BID_CACHE_CONTROL = 'public, max-age=60, s-maxage=60';
const NO_STORE = 'no-store';

@ApiTags('bids')
@Controller('api/v1/bids')
export class BidsController {
  constructor(private readonly bids: BidsService) {}

  @Post()
  @HttpCode(201)
  // Rate limit: 5 bid posts / minute / IP. Same posture as asks —
  // legitimate bidders won't submit more than a handful per minute;
  // spammers get bounded fast.
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  // The throttler comes first, so a request with a refused session counts too.
  @UseGuards(ThrottlerGuard, Cat21SessionGuard)
  @ApiSessionHeaders()
  @ApiOperation({
    summary: 'Post (or overwrite) a bid on a cat UTXO',
    description:
      "Publishes a buyer's half-signed PSBT to the orderbook. Auth is twofold: a session " +
      'token (X-Cat21-Session-* headers) proving control of `buyerOrdinalsAddress`, and the ' +
      "buyer's SIGHASH_ALL signatures on inputs 1..N, verified cryptographically against the " +
      'chain prevouts. ' +
      "One bid per (network, cat_txid, cat_vout, buyer_ordinals_address); a buyer re-bidding at a " +
      'new price overwrites their previous row atomically. A buyer coin backs one bid per cat UTXO: ' +
      'a newer bid spending it replaces the older one, whatever buyer address that names. ' +
      'The PSBT is stored without unknown, vendor and key-origin fields. ' +
      'Different buyers coexist on the same UTXO: that\'s the FOMO channel where competing bids drive the price up.\n\n' +
      'Rate-limited to 5/min/IP.',
  })
  @ApiPayloadTooLargeResponse({ description: 'The body is over 1 MiB, or has too many keys and list items.' })
  @ApiTooManyRequestsResponse({ description: 'Exceeded 5 bid posts per minute per IP.' })
  @ApiCreatedResponse({ type: BidDto })
  @ApiBadRequestResponse({
    description:
      'Rejection with a code:\n' +
      '- `network-mismatch`: DTO network doesn\'t match this deployment\n' +
      '- `headline-not-in-bundle`: headlineCatNumber isn\'t a member of cats\n' +
      '- `bid-below-orderbook-floor`: bidSats below the spam floor\n' +
      '- `psbt-malformed`: base64 decode or PSBT parse failed\n' +
      '- `psbt-shape-invalid`: wrong input/output count, more than 20 buyer coins, a coin named twice\n' +
      '- `funding-too-many-inputs`: the buyer\'s unconfirmed funding txs spend more than 100 outpoints together; bid again once they are confirmed\n' +
      '- `psbt-input0-mismatch`: PSBT input 0 outpoint doesn\'t match DTO cat_txid/cat_vout\n' +
      '- `psbt-output0-mismatch`: PSBT output 0 address doesn\'t match buyerOrdinalsAddress\n' +
      '- `psbt-output1-mismatch`: PSBT output 1 address doesn\'t match sellerPaymentAddress\n' +
      '- `psbt-output2-mismatch`: PSBT change output address doesn\'t match buyerPaymentAddress\n' +
      '- `psbt-wrong-price-exact`: PSBT output 1 amount not equal to bidSats + the cat\'s own UTXO value (ord preserves the cat\'s value on output 0; output 1 carries that value back to the seller alongside the price)\n' +
      '- `psbt-*`: other SDK-layer bid validator rejections\n' +
      '- `ord-lookup-failed`: upstream ord unreachable\n' +
      '- `cat-not-found`: UTXO empty of cats on ord (spent, unknown)\n' +
      '- `cats-bundle-drift`: UTXO carries a different cats set than signed for',
  })
  async create(
    @Body() dto: CreateBidDto,
    @Cat21SessionAddress() sessionAddress: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<BidDto> {
    // The session token must prove control of the address the bid is filed
    // under. Without this, anyone could overwrite a genuine bidder's row by
    // POSTing a bid under their buyerOrdinalsAddress (the upsert key).
    if (sessionAddress !== dto.buyerOrdinalsAddress) {
      reply.header('Cache-Control', NO_STORE);
      throw new ForbiddenException({
        code: 'session-address-mismatch',
        detail: 'Session token proves control of a different address than buyerOrdinalsAddress.',
      });
    }
    try {
      const created = await this.bids.create(dto);
      reply.header('Cache-Control', NO_STORE);
      return created;
    } catch (err) {
      reply.header('Cache-Control', NO_STORE);
      throw err;
    }
  }

  @Get('outpoint/:catTxid/:catVout')
  @ApiOperation({
    summary: 'All active bids on a specific cat UTXO',
    description:
      'Returns every bid pinning `catTxid:catVout`, sorted `bidSats` DESC then most-recent ' +
      'first. The seller\'s "who\'s offering what" view. Filtered by the backend\'s network ' +
      'automatically: a mainnet backend never returns testnet bids.',
  })
  @ApiParam({ name: 'catTxid', description: 'Cat UTXO txid, lowercase 64-hex.' })
  @ApiParam({ name: 'catVout', description: 'Cat UTXO vout.', example: 0, schema: { type: 'integer', minimum: 0 } })
  @ApiOkResponse({ type: [BidDto] })
  @ApiBadRequestResponse({ description: '`catTxid` is not 64 lowercase hex characters, or `catVout` is not a non-negative integer.' })
  async findByOutpoint(
    @Param('catTxid') catTxid: string,
    @Param('catVout', ParseIntPipe) catVout: number,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<BidDto[]> {
    // An empty list means "no bids on this coin", which nobody can say of an outpoint that cannot exist.
    if (!/^[0-9a-f]{64}$/.test(catTxid)) throw new BadRequestException('catTxid must be 64-char lowercase hex');
    if (catVout < 0) throw new BadRequestException('catVout must not be negative');
    const rows = await this.bids.findByOutpoint(this.bids.network, catTxid, catVout);
    reply.header('Cache-Control', SINGLE_BID_CACHE_CONTROL);
    return rows;
  }

  @Get(':itemsPerPage/:currentPage')
  @ApiOperation({
    summary: 'Browse the bid orderbook',
    description:
      'Paginated feed of all active bids across the whole orderbook, most-recent first. ' +
      'Bounded at 100 items per page. No Cache-Control set, so the edge bypasses the cache (bid feed ' +
      'changes per bid/archive).',
  })
  @ApiParam({ name: 'itemsPerPage', example: 25, schema: { type: 'integer', minimum: 1, maximum: 100 } })
  @ApiParam({ name: 'currentPage', example: 1, schema: { type: 'integer', minimum: 1 } })
  @ApiOkResponse({ type: PaginatedBidsDto })
  async findPaginated(
    @Param('itemsPerPage', ParseIntPipe) itemsPerPage: number,
    @Param('currentPage', ParseIntPipe) currentPage: number,
  ): Promise<PaginatedBidsDto> {
    return this.bids.findPaginated(itemsPerPage, currentPage);
  }

  @Delete('outpoint/:catTxid/:catVout')
  @HttpCode(204)
  // The throttler comes first, so a request with a refused session counts too.
  @UseGuards(ThrottlerGuard, Cat21SessionGuard)
  @ApiSessionHeaders()
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({
    summary: 'Withdraw a bid (buyer cancels)',
    description:
      'Removes the bid uniquely identified by (catTxid, catVout, ' +
      'buyer_ordinals_address) from the open orderbook; the bid is kept in ' +
      'the orderbook archive as `cancelled`. Requires the session-token headers ' +
      '(X-Cat21-Session-Address / -Valid-Until / -Signature) proving ' +
      'control of `?buyer=`. The archiver uses BidsService directly and ' +
      'is unaffected by this route\'s auth.',
  })
  @ApiParam({ name: 'catTxid', description: 'Cat UTXO txid.' })
  @ApiParam({ name: 'catVout', example: 0 })
  @ApiQuery({ name: 'buyer', type: String, description: 'Buyer ordinals address (unique-key second half). Must match the session address.' })
  @ApiNoContentResponse({ description: 'Withdrawn (or already absent).' })
  async delete(
    @Param('catTxid') catTxid: string,
    @Param('catVout', ParseIntPipe) catVout: number,
    @Query('buyer') buyerOrdinalsAddress: string,
    @Cat21SessionAddress() sessionAddress: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<void> {
    if (sessionAddress !== buyerOrdinalsAddress) {
      throw new UnauthorizedException({
        code: 'session-address-mismatch',
        detail: 'Session token proves control of a different address than ?buyer=.',
      });
    }
    await this.bids.cancelByOutpointAndBuyer(this.bids.network, catTxid, catVout, buyerOrdinalsAddress);
    reply.header('Cache-Control', NO_STORE);
  }
}
