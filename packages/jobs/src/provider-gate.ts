/** Create a FIFO concurrency gate for calls to external AI providers. */
export function createConcurrencyGate(limit: number): <T>(task: () => Promise<T>) => Promise<T> {
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new RangeError("concurrency limit must be a positive safe integer");
  }

  let active = 0;
  const waiters: Array<() => void> = [];

  return async function runWithLimit<T>(task: () => Promise<T>): Promise<T> {
    if (active < limit) active++;
    else await new Promise<void>((resolve) => waiters.push(resolve));

    try {
      return await task();
    } finally {
      const next = waiters.shift();
      if (next) next();
      else active--;
    }
  };
}
