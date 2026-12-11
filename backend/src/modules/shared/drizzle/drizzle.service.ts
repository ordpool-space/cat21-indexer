import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createConnection, createPool, Pool } from 'mysql2/promise';
import { drizzle, MySql2Database } from 'drizzle-orm/mysql2';
import { migrate } from 'drizzle-orm/mysql2/migrator';
import * as schema from './schema';

/**
 * Connections the backend holds open at most. The MariaDB instance is shared
 * with the ordpool backend, whose pool is far larger; this keeps cat21's
 * share fixed however many requests arrive.
 */
export const DB_CONNECTION_LIMIT = 10;
/**
 * Queries that may wait for a free connection. Beyond that mysql2 rejects at
 * once ("Queue limit reached."), which the error filter answers with 503, so
 * a burst fails fast instead of piling up waiters with no bound.
 */
export const DB_QUEUE_LIMIT = 100;
/**
 * MariaDB `max_statement_time` in seconds for every pooled connection: the
 * server aborts any statement that runs longer (ER_STATEMENT_TIMEOUT, also
 * answered with 503). Migrations run on their own connection without it.
 */
export const DB_MAX_STATEMENT_TIME_SECONDS = 10;

@Injectable()
export class DrizzleService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DrizzleService.name);
  private readonly pool: Pool;
  readonly db: MySql2Database<typeof schema>;

  private readonly databaseUrl: string;

  constructor(configService: ConfigService) {
    this.databaseUrl = configService.getOrThrow<string>('DATABASE_URL');
    this.pool = createPool({
      uri: this.databaseUrl,
      connectionLimit: DB_CONNECTION_LIMIT,
      queueLimit: DB_QUEUE_LIMIT,
    });
    // Runs before the first query of every new pooled connection: mysql2
    // queues commands per connection in order.
    this.pool.pool.on('connection', (connection) => {
      connection.query(`SET SESSION max_statement_time = ${DB_MAX_STATEMENT_TIME_SECONDS}`, (err: Error | null) => {
        if (err) this.logger.error(`Setting max_statement_time failed: ${err.message}`);
      });
    });
    this.db = drizzle(this.pool, { schema, mode: 'default' });
    this.logger.log('Database connection pool created');
  }

  async onModuleInit() {
    // Apply pending migrations before the app starts serving. Crashes the
    // process on failure — better than serving against a stale schema.
    // The migrations folder is shipped as ./migrations in the build artifact;
    // in dev (running from src via ts-node) it's at ../migrations relative to cwd.
    const candidates = ['./migrations', '../migrations'];
    const folder = candidates.find((p) => existsSync(join(process.cwd(), p)));
    if (!folder) {
      this.logger.warn('No migrations folder found; skipping drizzle migrate');
      return;
    }
    this.logger.log(`Applying drizzle migrations from ${folder}`);
    // A connection of its own, without the pool's max_statement_time: DDL
    // on a large table (an index build) may run longer than any query.
    const connection = await createConnection(this.databaseUrl);
    try {
      await migrate(drizzle(connection, { schema, mode: 'default' }), { migrationsFolder: folder });
    } finally {
      await connection.end();
    }
    this.logger.log('Drizzle migrations applied');
  }

  async onModuleDestroy() {
    await this.pool.end();
    this.logger.log('Database connection pool closed');
  }
}
