import type { Logger } from '@nestjs/common';

/**
 * Failures of one archiver run, collected so one bad row cannot stop the rows
 * after it from being checked.
 *
 * An archiver runs each row's close step through `attempt`. A row whose step
 * throws stays open (its archive transaction rolled back) and is recorded
 * with its id and cause; the run goes on with the next row. `throwIfAny`
 * then ends the run as failed: it logs every failure at error level and
 * throws an `AggregateError`, which @nestjs/schedule logs as a failed cron
 * run. The rows that failed are tried again on the next run.
 */
export class ArchiveFailures {
  private readonly failures: { rowId: string; cause: unknown }[] = [];

  /** Run `step` for `rowId`; a throw is recorded instead of ending the run. */
  async attempt(rowId: string, step: () => Promise<void>): Promise<void> {
    try {
      await step();
    } catch (cause) {
      this.failures.push({ rowId, cause });
    }
  }

  get count(): number {
    return this.failures.length;
  }

  /** End the run as failed when any step threw. */
  throwIfAny(logger: Logger, run: string): void {
    if (this.failures.length === 0) return;
    for (const { rowId, cause } of this.failures) {
      logger.error(
        `${run}: ${rowId} failed and stays open for the next run: ${cause instanceof Error ? cause.message : String(cause)}`,
        cause instanceof Error ? cause.stack : undefined,
      );
    }
    throw new AggregateError(
      this.failures.map((f) => f.cause),
      `${run}: ${this.failures.length} row(s) failed: ${this.failures.map((f) => f.rowId).join(', ')}`,
    );
  }
}
