import { buildBidQueryParams, parseBidQueryParams } from 'ordpool-sdk';

/**
 * The query of a Buy link to the bid form, or null when the seller's payment
 * address does not read as one: there is no bid to build on such a listing.
 * The bid form reads the address with the same parser.
 */
export function buyLinkParams(args: Parameters<typeof buildBidQueryParams>[0]): Record<string, string> | null {
  const payTo = args.sellerPaymentAddress;
  if (payTo !== undefined && parseBidQueryParams({ payTo }).sellerPaymentAddress === null) return null;
  return buildBidQueryParams(args);
}
