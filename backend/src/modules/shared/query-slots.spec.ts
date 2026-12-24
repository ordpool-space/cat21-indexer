/**
 * @test-kind unit
 * Real:   QuerySlots
 * Faked:  the queries -> promises the spec settles by hand
 * Proves: never more than the slots run at once, the rest runs in order as slots come free, a failed query frees its
 *         slot, and the one too many is refused without running
 */
import { DatabaseBusyError, QuerySlots } from './query-slots';

const turn = () => new Promise((r) => setTimeout(r, 0));

function queries() {
  const started: number[] = [];
  const open = new Map<number, { resolve: (v: number) => void; reject: (e: Error) => void }>();
  const query = (n: number) => () => { started.push(n); return new Promise<number>((resolve, reject) => { open.set(n, { resolve, reject }); }); };
  return { started, open, query };
}

describe('QuerySlots', () => {
  it('runs two at a time and the rest in order, also after a failure', async () => {
    const { started, open, query } = queries();
    const slots = new QuerySlots(2, 10);
    const results = [1, 2, 3, 4].map((n) => slots.run(query(n)).catch((e: Error) => e.message));
    await turn();
    expect(started).toEqual([1, 2]);
    open.get(2)!.reject(new Error('gone'));
    await turn();
    expect(started).toEqual([1, 2, 3]);
    open.get(1)!.resolve(10);
    await turn();
    expect(started).toEqual([1, 2, 3, 4]);
    open.get(3)!.resolve(30);
    open.get(4)!.resolve(40);
    expect(await Promise.all(results)).toEqual([10, 'gone', 30, 40]);

    // All slots are free again.
    const again = [5, 6, 7].map((n) => slots.run(query(n)));
    await turn();
    expect(started.slice(4)).toEqual([5, 6]);
    for (const n of [5, 6]) open.get(n)!.resolve(n);
    await turn();
    open.get(7)!.resolve(7);
    expect(await Promise.all(again)).toEqual([5, 6, 7]);
  });

  it('refuses the query beyond the waiting ones and does not run it', async () => {
    const { started, open, query } = queries();
    const slots = new QuerySlots(1, 1);
    const first = slots.run(query(1));
    const second = slots.run(query(2));
    await expect(slots.run(query(3))).rejects.toBeInstanceOf(DatabaseBusyError);
    open.get(1)!.resolve(1);
    await turn();
    open.get(2)!.resolve(2);
    expect(await Promise.all([first, second])).toEqual([1, 2]);
    expect(started).toEqual([1, 2]);
  });
});
