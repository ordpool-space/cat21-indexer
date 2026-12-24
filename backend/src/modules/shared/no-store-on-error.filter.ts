import { ArgumentsHost, Catch, ExceptionFilter, HttpException } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';

import { DatabaseBusyError } from './query-slots';

/**
 * Attach `Cache-Control: no-store` to EVERY error response, then let
 * Nest's built-in error rendering run.
 *
 * Why: the backend HARD RULE says every route controls its own
 * caching, and errors (400/404/429/500) MUST be `no-store` to prevent
 * cache poisoning at the Cloudflare edge (a 404 briefly cached during
 * a sync gap keeps returning long after the data lands; a 429 from a
 * momentary throttler hit keeps blocking a legitimate client from the
 * edge).
 *
 * Controllers that reach their happy-path body can (and do) set
 * `Cache-Control` themselves via `reply.header(...)`. But guards
 * (ThrottlerGuard), pipes (ValidationPipe), and interceptors throw
 * BEFORE the controller method runs, so those response headers never
 * get set by the manual pattern. This filter is the single place
 * where every error path picks up `no-store` regardless of who threw.
 *
 * The filter renders the error body/status the way Nest's default handler
 * does and adds the header. One case gets its own status: a database that
 * refuses work under load (full pool queue, `max_statement_time`) answers
 * 503 with `Retry-After`, because the request is fine and only the moment
 * is wrong.
 */
/** MariaDB error 1969: a statement ran past `max_statement_time` and was aborted. */
const MARIADB_ER_STATEMENT_TIMEOUT = 1969;

/** Seconds a client is asked to wait after a 503 for a busy database. */
export const DB_BUSY_RETRY_AFTER_SECONDS = 5;

/**
 * Whether `exception` (or the error drizzle wrapped in it as `cause`) is the
 * database refusing work under load: mysql2's pool queue is full, MariaDB
 * aborted a statement at `max_statement_time` (see DrizzleService), or too many
 * queries of one kind wait for a slot (see QuerySlots).
 */
export function isDatabaseBusy(exception: unknown): boolean {
  for (let e: unknown = exception, depth = 0; e instanceof Error && depth < 3; e = (e as { cause?: unknown }).cause, depth++) {
    if (e.message === 'Queue limit reached.' || e instanceof DatabaseBusyError) return true;
    // MariaDB ER_STATEMENT_TIMEOUT. mysql2 has no name for this MariaDB-only
    // number and leaves `code` unset, so the number is what identifies it.
    if ((e as { errno?: unknown }).errno === MARIADB_ER_STATEMENT_TIMEOUT) return true;
  }
  return false;
}

@Catch()
export class NoStoreOnErrorFilter implements ExceptionFilter {
  constructor(private readonly httpAdapterHost: HttpAdapterHost) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const { httpAdapter } = this.httpAdapterHost;
    const ctx = host.switchToHttp();
    const response = ctx.getResponse();

    // Nest's HttpException carries a status + body; everything else is
    // an unexpected 500. Match the built-in filter's behaviour so we
    // don't regress standard error shapes.
    const status = exception instanceof HttpException ? exception.getStatus() : 500;
    const body =
      exception instanceof HttpException
        ? exception.getResponse()
        : { statusCode: 500, message: 'Internal server error' };

    httpAdapter.setHeader(response, 'Cache-Control', 'no-store');
    if (!(exception instanceof HttpException) && isDatabaseBusy(exception)) {
      httpAdapter.setHeader(response, 'Retry-After', String(DB_BUSY_RETRY_AFTER_SECONDS));
      httpAdapter.reply(response, { statusCode: 503, message: 'Database busy, try again shortly' }, 503);
      return;
    }
    httpAdapter.reply(response, body, status);
  }
}
