/**
 * @test-kind unit
 * Real:   ArchiveFailures
 * Faked:  Logger -> { error: jest.fn() } (hand-written)
 * Proves: a throwing step is recorded and the next step still runs; the run then fails with an AggregateError
 *         carrying every cause and naming every failed row, each logged at error level; a clean run does not throw
 */
import type { Logger } from '@nestjs/common';

import { ArchiveFailures } from './archive-failures';

describe('ArchiveFailures', () => {
  const logger = () => ({ error: jest.fn() }) as unknown as Logger & { error: jest.Mock };

  it('records a throwing step, runs the next one, and fails the run with every cause', async () => {
    const failures = new ArchiveFailures();
    const first = new Error('first broke');
    const ran: string[] = [];
    await failures.attempt('row-1', async () => {
      ran.push('row-1');
      throw first;
    });
    await failures.attempt('row-2', async () => {
      ran.push('row-2');
    });
    expect(ran).toEqual(['row-1', 'row-2']);
    expect(failures.count).toBe(1);

    const log = logger();
    let thrown: unknown;
    try {
      failures.throwIfAny(log, 'Test archive');
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(AggregateError);
    expect((thrown as AggregateError).errors).toEqual([first]);
    expect((thrown as AggregateError).message).toBe('Test archive: 1 row(s) failed: row-1');
    expect(log.error.mock.calls[0][0]).toBe('Test archive: row-1 failed and stays open for the next run: first broke');
  });

  it('does not throw or log when every step succeeded', async () => {
    const failures = new ArchiveFailures();
    await failures.attempt('row-1', async () => undefined);
    const log = logger();
    expect(() => failures.throwIfAny(log, 'Test archive')).not.toThrow();
    expect(log.error).not.toHaveBeenCalled();
  });
});
