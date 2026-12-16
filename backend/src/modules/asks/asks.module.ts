import { Module } from '@nestjs/common';

import { DrizzleModule } from '../shared/drizzle/drizzle.module';
import { SyncModule } from '../sync/sync.module';
import { AsksController } from './asks.controller';
import { AsksArchiver } from './asks.archiver';
import { AsksService } from './asks.service';

@Module({
  imports: [DrizzleModule, SyncModule],
  controllers: [AsksController],
  providers: [AsksService, AsksArchiver],
  exports: [AsksService],
})
export class AsksModule {}
