/**
 * @test-kind unit
 * Real:   retryOnDeadlock
 * Faked:  the transaction -> jest.fn() rejecting with mysql2's error shape (`code: 'ER_LOCK_DEADLOCK'`), wrapped in an error
 *         with a `cause` as drizzle does
 * Proves: a deadlock victim runs again, at most three times in all; every other error reaches the caller at once
 */
import { retryOnDeadlock } from './retry-on-deadlock';

const driverError = (code: string) => Object.assign(new Error(code), { code });
const wrapped = (code: string) => Object.assign(new Error('Failed query'), { cause: driverError(code) });

describe('retryOnDeadlock', () => {
  it('runs a deadlock victim again and returns its result', async () => {
    const run = jest.fn().mockRejectedValueOnce(wrapped('ER_LOCK_DEADLOCK')).mockRejectedValueOnce(driverError('ER_LOCK_DEADLOCK')).mockResolvedValue('stored');
    await expect(retryOnDeadlock(run)).resolves.toBe('stored');
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('gives up after the third deadlock', async () => {
    const last = wrapped('ER_LOCK_DEADLOCK');
    const run = jest.fn().mockRejectedValue(last);
    await expect(retryOnDeadlock(run)).rejects.toBe(last);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('passes any other error on at once', async () => {
    const other = wrapped('ER_DUP_ENTRY');
    const run = jest.fn().mockRejectedValue(other);
    await expect(retryOnDeadlock(run)).rejects.toBe(other);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
