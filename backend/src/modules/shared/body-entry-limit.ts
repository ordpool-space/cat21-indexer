import { PayloadTooLargeException } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

/** Most cats an ask or a bid can name on one coin. */
export const MAX_CATS_PER_COIN = 1_000;

/**
 * Most keys of one object, or items of one list, in a request body. The
 * largest real body is an ask or a bid: about ten fields and the list of every
 * cat on one coin.
 */
export const MAX_ENTRIES_PER_CONTAINER = MAX_CATS_PER_COIN;

/** Most keys and items of a whole request body, all objects and lists together. */
export const MAX_ENTRIES_PER_BODY = 2 * MAX_ENTRIES_PER_CONTAINER;

/** Whether a parsed body has more entries than allowed. Stops at the first excess. */
export function hasTooManyEntries(body: unknown): boolean {
  let total = 0;
  // A list of its own instead of recursion: a deeply nested body must not exhaust the stack.
  const open: unknown[] = [body];
  while (open.length > 0) {
    const value = open.pop();
    if (typeof value !== 'object' || value === null) continue;
    const entries: unknown[] = Array.isArray(value) ? value : Object.values(value);
    total += entries.length;
    if (entries.length > MAX_ENTRIES_PER_CONTAINER || total > MAX_ENTRIES_PER_BODY) return true;
    for (const entry of entries) open.push(entry);
  }
  return false;
}

/**
 * Answers 413 to a body with too many entries before the ValidationPipe sees
 * it. class-transformer's list of an object's keys grows with the square of
 * their number and holds the whole process meanwhile, so a body within the byte
 * limit could stop every other request. `forbidNonWhitelisted` judges only
 * after that work.
 */
export function limitBodyEntries(app: NestFastifyApplication): void {
  app.getHttpAdapter().getInstance().addHook('preHandler', async (request) => {
    if (hasTooManyEntries(request.body)) throw new PayloadTooLargeException('The request body has too many entries');
  });
}
