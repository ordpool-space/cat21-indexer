/**
 * @test-kind unit
 * Real:   limitBodyEntries in a Nest + Fastify app with main.ts's ValidationPipe and NoStoreOnErrorFilter, CreateBidDto and CreateAskDto
 * Faked:  the routes, which answer with the number of cats they were given
 * Proves: a body over either limit is answered 413 with no-store before the pipe reads it, the largest allowed body
 *         reaches the route, and main.ts sets the limit
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Body, Controller, HttpCode, Post, ValidationPipe } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';

import { CreateAskDto } from '../asks/dto/create-ask.dto';
import { CreateBidDto } from '../bids/dto/create-bid.dto';
import { hasTooManyEntries, limitBodyEntries, MAX_CATS_PER_COIN, MAX_ENTRIES_PER_BODY, MAX_ENTRIES_PER_CONTAINER } from './body-entry-limit';
import { NoStoreOnErrorFilter } from './no-store-on-error.filter';

@Controller()
class EchoController {
  @Post('bid') @HttpCode(201) bid(@Body() dto: CreateBidDto): { cats: number } { return { cats: dto.cats.length }; }
  @Post('ask') @HttpCode(201) ask(@Body() dto: CreateAskDto): { cats: number } { return { cats: dto.cats.length }; }
}

const numbers = (count: number): number[] => Array.from({ length: count }, (_, i) => i);
const keys = (count: number): Record<string, number> => Object.fromEntries(numbers(count).map((i) => [`k${i}`, i]));
const TXID = 'ab49227cce490e2137872f7d08924187ee4f4bc7e8b3bda7ac63d7bba1d897df';
const bid = (cats: unknown) => ({
  network: 'mainnet', catTxid: TXID, catVout: 0, cats, headlineCatNumber: 0, bidSats: 21_000,
  buyerOrdinalsAddress: 'a', buyerPaymentAddress: 'b', sellerPaymentAddress: 'c', psbtBase64: 'cHNidP8=',
});

describe('limitBodyEntries', () => {
  let app: NestFastifyApplication;
  let transform: jest.SpyInstance;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ controllers: [EchoController] }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    limitBodyEntries(app);
    const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
    transform = jest.spyOn(pipe, 'transform');
    app.useGlobalPipes(pipe);
    app.useGlobalFilters(new NoStoreOnErrorFilter(app.get(HttpAdapterHost)));
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });
  afterAll(() => app.close());
  beforeEach(() => transform.mockClear());

  const post = async (url: string, payload: object) => {
    const { statusCode, headers, body } = await app.inject({ method: 'POST', url, payload });
    return { statusCode, cacheControl: headers['cache-control'], body: JSON.parse(body) as unknown };
  };
  const refused = {
    statusCode: 413, cacheControl: 'no-store',
    body: { statusCode: 413, error: 'Payload Too Large', message: 'The request body has too many entries' },
  };

  it.each<[string, object]>([
    ['one key too many', keys(MAX_ENTRIES_PER_CONTAINER + 1)],
    ['one cat too many', bid(numbers(MAX_ENTRIES_PER_CONTAINER + 1))],
    ['one invalid list item too many', bid(Array(MAX_ENTRIES_PER_CONTAINER + 1).fill(''))],
    ['one key too many inside a list item', bid([keys(MAX_ENTRIES_PER_CONTAINER + 1)])],
    ['lists within the limit that are too many together', bid(Array(3).fill(numbers(MAX_ENTRIES_PER_CONTAINER)))],
  ])('%s: 413 with no-store, and the pipe never reads the body', async (_name, payload) => {
    expect(await post('/bid', payload)).toEqual(refused);
    expect(await post('/ask', payload)).toEqual(refused);
    expect(transform).not.toHaveBeenCalled();
  });

  it('a bid on a coin with as many cats as allowed reaches the route', async () => {
    expect(await post('/bid', bid(numbers(MAX_ENTRIES_PER_CONTAINER)))).toMatchObject({ statusCode: 201, body: { cats: MAX_ENTRIES_PER_CONTAINER } });
  });

  it('a coin can have 1,000 cats, not 1,001', async () => {
    expect(MAX_CATS_PER_COIN).toBe(1_000);
    for (const url of ['/bid', '/ask']) expect(await post(url, bid(numbers(1_001)))).toEqual(refused);
    expect(await post('/bid', bid(numbers(1_000)))).toMatchObject({ statusCode: 201, body: { cats: 1_000 } });
  });

  it('counts exactly: the limit of the whole body is allowed, one more is not', () => {
    const half = numbers(MAX_ENTRIES_PER_CONTAINER - 1);
    expect(MAX_ENTRIES_PER_BODY).toBe(2 * MAX_ENTRIES_PER_CONTAINER);
    expect(hasTooManyEntries([half, half])).toBe(false);
    expect(hasTooManyEntries([half, [...half, 0]])).toBe(true);
  });

  it('a body nested deeper than allowed is refused without exhausting the stack', () => {
    const depth = 200_000;
    expect(hasTooManyEntries(JSON.parse('['.repeat(depth) + ']'.repeat(depth)))).toBe(true);
  });

  it.each([undefined, null, 'text', 7])('a body that is no object has no entries: %p', (body) => {
    expect(hasTooManyEntries(body)).toBe(false);
  });

  it('main.ts sets the limit', () => {
    expect(readFileSync(join(__dirname, '..', '..', 'main.ts'), 'utf8')).toMatch(/^ {2}limitBodyEntries\(app\);$/m);
  });
});
