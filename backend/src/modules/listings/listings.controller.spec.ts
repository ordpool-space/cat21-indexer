/**
 * @test-kind unit
 * Real:   ListingsController
 * Faked:  ListingsService -> jest.fn() methods (hand-written; a sibling module of the controller)
 *         FastifyReply -> { header: jest.fn() } (hand-written)
 * Proves: the per-cat read, the orderbook page and the seller delete delegate to the service with the right arguments and set the route's headers
 */
import type { FastifyReply } from 'fastify';

import { ListingsController } from './listings.controller';
import type { ListingsService } from './listings.service';

/**
 * Unit coverage for the controller's own logic: Cache-Control headers on the
 * single-listing hit vs "not listed" (null, no-store, per the cache-poisoning HARD RULE),
 * pagination delegation, and the ownership-scoped delete wiring. The create
 * flow + NoStoreOnErrorFilter live in the service and HTTP specs.
 */
describe('ListingsController (unit)', () => {
  function make(overrides: Partial<Record<keyof ListingsService, jest.Mock>> = {}) {
    const svc = {
      findByCatNumber: jest.fn(),
      findPaginated: jest.fn(),
      cancelByCatNumberIfOwnedBy: jest.fn(),
      ...overrides,
    } as unknown as ListingsService;
    const controller = new ListingsController(svc);
    const reply = { header: jest.fn() } as unknown as FastifyReply;
    return { controller, svc, reply };
  }

  describe('findByCatNumber', () => {
    it('returns the listing and sets the 60s single-listing Cache-Control on a hit', async () => {
      const listing = { catNumber: 42, askSats: 21_000 } as never;
      const { controller, svc, reply } = make({ findByCatNumber: jest.fn().mockResolvedValue(listing) });

      const out = await controller.findByCatNumber(42, reply);

      expect(out).toBe(listing);
      expect(svc.findByCatNumber).toHaveBeenCalledWith(42);
      expect(reply.header).toHaveBeenCalledWith('Cache-Control', 'public, max-age=60, s-maxage=60');
    });

    it('returns null with no-store when the cat is not listed', async () => {
      const { controller, svc, reply } = make({ findByCatNumber: jest.fn().mockResolvedValue(null) });

      const out = await controller.findByCatNumber(999, reply);

      expect(out).toBeNull();
      expect(svc.findByCatNumber).toHaveBeenCalledWith(999);
      // "not listed" must not be edge-cached, or a later listing gets shadowed
      expect(reply.header).toHaveBeenCalledWith('Cache-Control', 'no-store');
    });
  });

  describe('findPaginated (orderbook browse)', () => {
    it('delegates to the service and returns its paginated result', async () => {
      const page = { total: 5, currentPage: 2, itemsPerPage: 25, items: [] } as never;
      const { controller, svc } = make({ findPaginated: jest.fn().mockResolvedValue(page) });

      const out = await controller.findPaginated(25, 2);

      expect(out).toBe(page);
      expect(svc.findPaginated).toHaveBeenCalledWith(25, 2);
    });
  });

  describe('delete (seller unlists)', () => {
    it('runs the ownership-scoped withdraw with the session address and sets no-store', async () => {
      const { controller, svc, reply } = make({ cancelByCatNumberIfOwnedBy: jest.fn().mockResolvedValue(true) });

      await controller.delete(42, 'bc1p-session-owner', reply);

      // the session-verified address is what scopes the withdraw — never a body/query field
      expect(svc.cancelByCatNumberIfOwnedBy).toHaveBeenCalledWith(42, 'bc1p-session-owner');
      expect(reply.header).toHaveBeenCalledWith('Cache-Control', 'no-store');
    });
  });
});
