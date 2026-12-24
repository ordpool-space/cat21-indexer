/** How often a transaction the database rolled back as a deadlock victim is run in all. */
const ATTEMPTS = 3;

/** Whether `err`, or an error it wraps (drizzle wraps the driver's), is MariaDB's deadlock rollback. */
function isDeadlock(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const { code, cause } = err as Error & { code?: unknown; cause?: unknown };
  return code === 'ER_LOCK_DEADLOCK' || isDeadlock(cause);
}

/**
 * Run a transaction again when MariaDB chose it as the victim of a deadlock. It
 * was rolled back as a whole, so nothing of it is stored and running it again
 * is what the server's own message asks for. Every other error, and a deadlock
 * on the last attempt, reaches the caller.
 */
export async function retryOnDeadlock<T>(transaction: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await transaction();
    } catch (err) {
      if (attempt === ATTEMPTS || !isDeadlock(err)) throw err;
    }
  }
}
