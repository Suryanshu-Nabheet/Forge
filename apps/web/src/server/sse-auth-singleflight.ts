/** Coalesce overlapping authorization checks without caching their results. */
export function createSseAuthSingleFlight<T>(maxConcurrentKeys = 1_024) {
  const inFlight = new Map<string, Promise<T>>();

  return function run(key: string, check: () => Promise<T>): Promise<T> {
    const existing = inFlight.get(key);
    if (existing) return existing;

    // Under extreme key cardinality, preserve authorization behavior and
    // bypass coalescing rather than growing this process-local map unbounded.
    if (inFlight.size >= maxConcurrentKeys) return check();

    const pending = Promise.resolve().then(check);
    inFlight.set(key, pending);
    void pending.finally(() => {
      if (inFlight.get(key) === pending) inFlight.delete(key);
    }).catch(() => {
      // The original promise remains responsible for reporting the failure.
    });
    return pending;
  };
}
