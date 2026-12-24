import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerModule } from '@nestjs/throttler';
import { AppController } from './app.controller';
import { validate } from './env.config';
import { DrizzleModule } from './modules/shared/drizzle/drizzle.module';
import { BidsModule } from './modules/bids/bids.module';
import { CatsModule } from './modules/cats/cats.module';
import { AsksModule } from './modules/asks/asks.module';
import { SyncModule } from './modules/sync/sync.module';
import { FixedWindowStorage } from './modules/shared/fixed-window-storage';
import { THROTTLER_OPTIONS } from './modules/shared/throttle-tracker';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, validate }),
    ScheduleModule.forRoot(),
    // Throttler set up but NOT registered as a global guard. Individual
    // routes opt in via @UseGuards(ThrottlerGuard) + @Throttle(...), each
    // with its own budget. The browse endpoints answered from memory
    // (/cats, /cats/numbers) stay un-rate-limited; the ones that reach the
    // database per call (/cats/search, /cats/search/random, the orderbook
    // writes) get bounded. Every bucket is the visitor's address as
    // Cloudflare saw it, IPv6 per /64 (throttle-tracker.ts), counted in
    // fixed-window-storage.ts.
    ThrottlerModule.forRoot({ ...THROTTLER_OPTIONS, storage: new FixedWindowStorage() }),
    DrizzleModule,
    CatsModule,
    SyncModule,
    AsksModule,
    BidsModule,
  ],
  controllers: [AppController],
})
export class AppModule {}
