/**
 * An unbounded async queue: one side pushes values, the other reads them with
 * `for await`. Used to turn callback-driven work into an async iterator.
 */
export class Channel<T> implements AsyncIterable<T> {
  #buffer: T[] = [];
  #waiting: Array<(result: IteratorResult<T>) => void> = [];
  #closed = false;

  push(value: T): void {
    if (this.#closed) return;
    const reader = this.#waiting.shift();
    if (reader) reader({ value, done: false });
    else this.#buffer.push(value);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const reader of this.#waiting.splice(0)) reader({ value: undefined, done: true });
  }

  get closed(): boolean {
    return this.#closed;
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.#buffer.length > 0) {
          return Promise.resolve({ value: this.#buffer.shift() as T, done: false });
        }
        if (this.#closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.#waiting.push(resolve));
      },
      return: () => {
        this.close();
        this.#buffer = [];
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}

/** Runs async work one at a time, in the order it was queued. */
export class Mutex {
  #tail: Promise<unknown> = Promise.resolve();

  run<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(work, work);
    this.#tail = result.catch(() => undefined);
    return result;
  }
}
