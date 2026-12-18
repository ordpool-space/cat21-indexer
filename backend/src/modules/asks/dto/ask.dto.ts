import { ApiProperty } from '@nestjs/swagger';

/**
 * Response shape for GET asks endpoints. Same fields as
 * `CreateAskDto` plus server-assigned `id` and `createdAt`.
 *
 * No field carries a signature a client could verify: the seller is
 * authenticated by the session token (BIP-322 over the session message),
 * and at insert the server checks the UTXO's holder (electrs) and the cats
 * on it (ord). `signature` is always empty.
 */
export class AskDto {
  @ApiProperty({
    description: 'Server-assigned UUID (v4).',
    example: 'b3c2c1d8-4e7f-4b8a-9c5d-6f7a8b9c0d1e',
  })
  id!: string;

  @ApiProperty({ description: 'Headline cat number (member of `cats`).', example: 42 })
  catNumber!: number;

  @ApiProperty({
    description:
      'Every cat currently on the UTXO the ask pins. Sorted ascending. Load-bearing: ' +
      'buyer pays for the whole bundle.',
    example: [42],
    type: [Number],
  })
  cats!: number[];

  @ApiProperty({
    description: 'Bitcoin network of the ask; it must match the network this backend serves.',
    example: 'mainnet',
    enum: ['mainnet', 'testnet3', 'testnet4', 'signet', 'regtest'],
  })
  network!: string;

  @ApiProperty({ description: 'Asking price in sats.', example: 21_000 })
  askSats!: number;

  @ApiProperty({
    description: "Seller's payment address.",
    example: 'bc1qz69ej270c3q9qvgt822t6pm3zdksk2x35j2jlm',
  })
  payTo!: string;

  @ApiProperty({
    description: "Cat UTXO txid the ask was pinned to at signing time.",
    example: 'ab49227cce490e2137872f7d08924187ee4f4bc7e8b3bda7ac63d7bba1d897df',
  })
  catTxid!: string;

  @ApiProperty({ description: 'Cat UTXO vout.', example: 0 })
  catVout!: number;

  @ApiProperty({
    description: "Seller's ordinals address at signing time.",
    example: 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxq7pkrz9',
  })
  ordinalsAddress!: string;

  @ApiProperty({ description: 'Unix seconds when the server accepted the ask.', example: 1_700_000_000 })
  signedAt!: number;

  @ApiProperty({
    description:
      'Always empty. An ask carries no signature of its own: ' +
      'The seller is authenticated by the Cat21 session token (a BIP-322 signature over the session message, not over this ask). At insert the server checks that the session address holds the UTXO (electrs) and that ord lists the submitted cats on it. `askSats` and `payTo` are what the seller submitted under that session; no signature covers them, so a client trusts cat21-indexer for them.',
    example: '',
  })
  signature!: string;

  @ApiProperty({
    description: 'ISO-8601 UTC timestamp when the row was inserted server-side.',
    example: '2026-07-19T10:15:30.123Z',
  })
  createdAt!: string;
}

export class PaginatedAsksDto {
  @ApiProperty({ description: 'Total active asks on the orderbook.', example: 137 })
  total!: number;

  @ApiProperty({ description: 'Current page (1-indexed).', example: 1 })
  currentPage!: number;

  @ApiProperty({ description: 'Items per page.', example: 25 })
  itemsPerPage!: number;

  @ApiProperty({ type: [AskDto] })
  items!: AskDto[];
}
