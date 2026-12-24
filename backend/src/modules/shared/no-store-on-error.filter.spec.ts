/**
 * @test-kind unit
 * Real:   NoStoreOnErrorFilter
 * Faked:  HttpAdapterHost -> { setHeader, reply: jest.fn() } (hand-written adapter surface)
 * Proves: every HttpException, a ThrottlerException and an unknown error get Cache-Control: no-store before the reply;
 *         a busy database (statement timeout, full pool queue, no free query slot) gets 503 with Retry-After, any other SQL error 500
 */
import { ArgumentsHost, BadRequestException, HttpException } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { ThrottlerException } from '@nestjs/throttler';

import { DB_BUSY_RETRY_AFTER_SECONDS, NoStoreOnErrorFilter } from './no-store-on-error.filter';
import { DatabaseBusyError } from './query-slots';

/**
 * The filter's contract: attach `Cache-Control: no-store` to every
 * error response BEFORE Nest's built-in handler runs. Tested against
 * the concrete adapter surface (setHeader + reply) so a broken filter
 * shows up here — even the throttler's 429 path (which fires from a
 * guard, well before any controller method) picks up the header.
 */
function createHostAndAdapter() {
  const response = {};
  const host: ArgumentsHost = {
    switchToHttp: () => ({
      getResponse: () => response,
      getRequest: () => ({}),
      getNext: () => ({}),
    }) as never,
  } as never;
  const setHeader = jest.fn();
  const reply = jest.fn();
  const adapterHost = { httpAdapter: { setHeader, reply } } as unknown as HttpAdapterHost;
  return { host, adapterHost, setHeader, reply, response };
}

describe('NoStoreOnErrorFilter', () => {

  it('attaches Cache-Control: no-store on a ThrottlerException (429 from a guard, before the controller runs)', () => {
    const { host, adapterHost, setHeader, reply, response } = createHostAndAdapter();
    const filter = new NoStoreOnErrorFilter(adapterHost);

    const err = new ThrottlerException('Too Many Requests');
    filter.catch(err, host);

    expect(setHeader).toHaveBeenCalledWith(response, 'Cache-Control', 'no-store');
    expect(reply).toHaveBeenCalledWith(response, expect.anything(), 429);
  });

  it('attaches Cache-Control: no-store on a BadRequestException (400 from validation)', () => {
    const { host, adapterHost, setHeader, reply, response } = createHostAndAdapter();
    const filter = new NoStoreOnErrorFilter(adapterHost);

    const err = new BadRequestException({ code: 'network-mismatch', detail: 'wrong network' });
    filter.catch(err, host);

    expect(setHeader).toHaveBeenCalledWith(response, 'Cache-Control', 'no-store');
    expect(reply).toHaveBeenCalledWith(
      response,
      expect.objectContaining({ code: 'network-mismatch' }),
      400,
    );
  });

  it('attaches Cache-Control: no-store on a generic HttpException with a custom status', () => {
    const { host, adapterHost, setHeader, reply, response } = createHostAndAdapter();
    const filter = new NoStoreOnErrorFilter(adapterHost);

    filter.catch(new HttpException('teapot', 418), host);

    expect(setHeader).toHaveBeenCalledWith(response, 'Cache-Control', 'no-store');
    expect(reply).toHaveBeenCalledWith(response, 'teapot', 418);
  });

  it('falls back to 500 + a generic body on an unexpected non-HttpException', () => {
    const { host, adapterHost, setHeader, reply, response } = createHostAndAdapter();
    const filter = new NoStoreOnErrorFilter(adapterHost);

    filter.catch(new Error('boom'), host);

    expect(setHeader).toHaveBeenCalledWith(response, 'Cache-Control', 'no-store');
    expect(reply).toHaveBeenCalledWith(
      response,
      expect.objectContaining({ statusCode: 500 }),
      500,
    );
  });

  // Shapes as drizzle-orm 0.45.4 + mysql2 3.24.6 hand them to a caller on MariaDB 10.11, observed by
  // drizzle.pool-limits.regtest.spec.ts: a DrizzleQueryError whose `cause` carries errno 1969 (no `code`),
  // and mysql2's own Error('Queue limit reached.') from the pool.
  const statementTimeout = Object.assign(new Error('Failed query: SELECT SLEEP(2)'), {
    cause: Object.assign(new Error('Query execution was interrupted (max_statement_time exceeded)'), { errno: 1969 }),
  });
  const queueFull = new Error('Queue limit reached.');

  it.each([
    ['a statement aborted at max_statement_time', statementTimeout],
    ['a full pool queue', queueFull],
    ['a query beyond the waiting ones of its kind', new DatabaseBusyError()],
  ])('answers %s with 503, Retry-After and no-store', (_label, err) => {
    const { host, adapterHost, setHeader, reply, response } = createHostAndAdapter();
    new NoStoreOnErrorFilter(adapterHost).catch(err, host);
    expect(setHeader).toHaveBeenCalledWith(response, 'Cache-Control', 'no-store');
    expect(setHeader).toHaveBeenCalledWith(response, 'Retry-After', String(DB_BUSY_RETRY_AFTER_SECONDS));
    expect(reply).toHaveBeenCalledWith(response, { statusCode: 503, message: 'Database busy, try again shortly' }, 503);
  });

  it('an SQL error with another errno stays a 500 without Retry-After', () => {
    const { host, adapterHost, setHeader, reply, response } = createHostAndAdapter();
    const other = Object.assign(new Error('Failed query'), { cause: Object.assign(new Error('syntax'), { errno: 1064 }) });
    new NoStoreOnErrorFilter(adapterHost).catch(other, host);
    expect(setHeader).not.toHaveBeenCalledWith(response, 'Retry-After', expect.anything());
    expect(reply).toHaveBeenCalledWith(response, expect.objectContaining({ statusCode: 500 }), 500);
  });
});
