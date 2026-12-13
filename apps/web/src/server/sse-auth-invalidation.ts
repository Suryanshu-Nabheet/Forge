type InvalidationHandler = (userId: number) => Promise<unknown>;
type RuntimeState = { handler?: InvalidationHandler };
type GlobalWithSseInvalidation = typeof globalThis & { __forgeSseInvalidation?: RuntimeState };

function runtimeState(): RuntimeState {
  const root = globalThis as GlobalWithSseInvalidation;
  root.__forgeSseInvalidation ??= {};
  return root.__forgeSseInvalidation;
}

/** Register the custom server's invalidation publisher for Next route handlers. */
export function registerSseAuthorizationInvalidation(handler: InvalidationHandler): void {
  runtimeState().handler = handler;
}

/** Close local streams and notify other replicas after a user's access changes. */
export function invalidateSseAuthorization(userId: number): void {
  if (!Number.isSafeInteger(userId) || userId <= 0) return;
  try {
    const pending = runtimeState().handler?.(userId);
    void pending?.catch(() => {});
  } catch {
    // Access changes remain protected by the periodic authorization check.
  }
}
