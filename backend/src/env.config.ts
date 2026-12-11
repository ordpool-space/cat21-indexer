import { plainToClass, Transform } from 'class-transformer';
import {
  IsDefined,
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUrl,
  Max,
  Min,
  ValidateBy,
  ValidateIf,
  validateSync,
} from 'class-validator';

/**
 * An http(s) base URL. `require_tld: false` lets `localhost` and `127.0.0.1`
 * pass (the loopback services in production, the stack in the regtest lanes).
 */
const HTTP_URL = { protocols: ['http', 'https'], require_protocol: true, require_tld: false };

/**
 * Whether `value` is a URL mysql2's `createPool` can connect with:
 * `mysql://user:password@host:port/database`, host and database present.
 */
export function isMysqlUrl(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === 'mysql:' && url.hostname !== '' && url.pathname.length > 1;
}

/**
 * DATABASE_URL must be a mysql URL. The message never contains the value: it
 * carries the database password. An unparseable value that reached mysql2's
 * `createPool` would be printed whole by Node's `ERR_INVALID_URL` error
 * (`input: 'mysql://user:password@…'`); validating at boot keeps it from
 * getting there.
 */
function IsMysqlUrl() {
  return ValidateBy({
    name: 'isMysqlUrl',
    validator: {
      validate: (value: unknown) => isMysqlUrl(value),
      defaultMessage: () => 'DATABASE_URL must be a mysql://user:password@host:port/database URL (value not shown)',
    },
  });
}

export class EnvironmentVariables {
  @IsOptional()
  @IsString()
  NODE_ENV: string = 'development';

  @Transform(({ value }) => parseInt(value, 10))
  @IsNumber()
  @Min(1)
  @Max(65535)
  PORT: number = 3333;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  HOST: string = '0.0.0.0';

  @IsString()
  @IsMysqlUrl()
  DATABASE_URL!: string;

  @IsString()
  @IsUrl(HTTP_URL)
  ORD_API_URL: string = 'https://ord.cat21.space';

  /**
   * Comma-separated exact origins allowed cross-origin on top of the
   * production and dev-server defaults (`cors-origins.ts`). Unset in
   * production; a regtest lane sets the origin it serves the frontend on.
   */
  @IsOptional()
  @IsString()
  CORS_EXTRA_ORIGINS: string = '';

  /**
   * Esplora base URL over HTTP: `/tx/<txid>` (mint value, listings, bid
   * prevouts) and `/tx/<txid>/outspend/<vout>` (bid and order liveness).
   * Required unless `ELECTRS_SOCKET_PATH` is set, and then ignored. There
   * is no default: a public URL would route every lookup through our own
   * Cloudflare edge and its rate limit, so each deployment names its
   * Esplora (production the loopback electrs, regtest the stack's).
   */
  @ValidateIf((env: EnvironmentVariables) => !env.ELECTRS_SOCKET_PATH)
  @IsDefined({ message: 'ELECTRS_API_URL or ELECTRS_SOCKET_PATH must be set (the Esplora the backend reads)' })
  @IsString()
  @IsUrl(HTTP_URL)
  ELECTRS_API_URL?: string;

  /**
   * Unix socket of an Esplora server with its routes at the root, used
   * instead of `ELECTRS_API_URL` when set. Production sets rbitcoin's
   * `/run/rbitcoin/esplora.sock`; the service user needs the socket's group.
   */
  @IsOptional()
  @IsString()
  ELECTRS_SOCKET_PATH?: string;

  /**
   * Bitcoin network this deployment targets. Prod defaults to
   * mainnet. Regtest CI overrides via `BACKEND_NETWORK=regtest` so
   * signed listings + posted bids with `network: 'regtest'` pass the
   * DTO's `network-mismatch` gate.
   *
   * The listings + bids services read this to decide which DTO
   * `network` value to accept. Any other network value is rejected
   * up-front with code `network-mismatch`.
   */
  @IsString()
  @IsIn(['mainnet', 'testnet3', 'testnet4', 'signet', 'regtest'])
  BACKEND_NETWORK: 'mainnet' | 'testnet3' | 'testnet4' | 'signet' | 'regtest' = 'mainnet';
}

export function validate(config: Record<string, unknown>) {
  // Kein enableImplicitConversion: es würde Boolean-Env-Strings ("false") per
  // Truthiness zu true machen. Explizite @Transform-Decorators (z. B. PORT) machen
  // die Typkonvertierung korrekt und sichtbar.
  const validated = plainToClass(EnvironmentVariables, config);

  const errors = validateSync(validated, {
    skipMissingProperties: false,
    forbidUnknownValues: true,
  });

  if (errors.length > 0) {
    throw new Error(
      `Config validation failed:\n${errors
        .map((e) => Object.values(e.constraints ?? {}).join(', '))
        .join('\n')}`,
    );
  }

  return validated;
}
