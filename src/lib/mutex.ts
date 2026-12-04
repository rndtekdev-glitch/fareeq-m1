/**
 * Lightweight in-process per-key async mutex.
 * Serializes concurrent operations sharing the same key within a single Node.js process
 * (cross-process mutual exclusion is handled by PostgreSQL advisory locks in `PgRepo`).
 */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<void>>();

  /**
   * Acquires the lock for `key`, executes `fn`, and releases the lock once `fn` settles.
   *
   * @typeParam T - Return type of the critical-section callback.
   * @param key - Lock partition identifier (e.g. `store:123`).
   * @param fn - Asynchronous critical-section callback.
   * @returns The value resolved by `fn`.
   */
  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then((): Promise<void> => next);
    this.tails.set(key, tail);

    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(key) === tail) {
        this.tails.delete(key);
      }
    }
  }
}
