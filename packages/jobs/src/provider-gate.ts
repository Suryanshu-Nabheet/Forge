/** Create a FIFO concurrency gate for calls to external AI providers. */
export function createConcurrencyGate(limit: number): <T>(task: () => Promise<T>, options?: { signal?: AbortSignal }) => Promise<T> {
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new RangeError("concurrency limit must be a positive safe integer");
  }

  let active = 0;
  type Waiter = { resolve: () => void; reject: (reason: unknown) => void; signal?: AbortSignal; onAbort?: () => void };
  const waiters: Waiter[] = [];

  return async function runWithLimit<T>(task: () => Promise<T>, options: { signal?: AbortSignal } = {}): Promise<T> {
    const signal = options.signal;
    signal?.throwIfAborted();
    if (active < limit) active++;
    else await new Promise<void>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, signal };
      if (signal) {
        waiter.onAbort = () => {
          const index = waiters.indexOf(waiter);
          if (index !== -1) waiters.splice(index, 1);
          reject(signal.reason);
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      waiters.push(waiter);
    });

    try {
      signal?.throwIfAborted();
      return await task();
    } finally {
      let next: Waiter | undefined;
      while ((next = waiters.shift())) {
        if (next.signal?.aborted) {
          next.signal.removeEventListener("abort", next.onAbort!);
          next.reject(next.signal.reason);
          continue;
        }
        if (next.onAbort) next.signal?.removeEventListener("abort", next.onAbort);
        next.resolve();
        break;
      }
      if (!next) active--;
    }
  };
}
