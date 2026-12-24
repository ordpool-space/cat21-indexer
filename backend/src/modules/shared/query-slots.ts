/** Refused because too much of the same work already waits; answered with 503 like a full connection pool. */
export class DatabaseBusyError extends Error {
  constructor() {
    super('Too many queries of this kind are waiting');
  }
}

/**
 * Lets at most `slots` queries of one kind run at a time, so that they never
 * hold every connection of the pool. The rest waits here, in order, and not in
 * the pool's own queue, where it would stand before everyone else's queries.
 * Beyond `maxWaiting` a query is refused at once.
 */
export class QuerySlots {
  private running = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly slots: number, private readonly maxWaiting: number) {}

  async run<T>(query: () => PromiseLike<T>): Promise<T> {
    if (this.running < this.slots) {
      this.running++;
    } else {
      if (this.waiting.length >= this.maxWaiting) throw new DatabaseBusyError();
      // The query that ends hands its slot on, so `running` stays as it is.
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    try {
      return await query();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.running--;
    }
  }
}
