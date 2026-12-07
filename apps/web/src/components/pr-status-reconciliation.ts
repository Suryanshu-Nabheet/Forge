/** Keep a successful mutation visible until the server catches up to its version. */
export function isOptimisticPrStatusAhead(optimisticVersion: string, serverVersion: string): boolean {
  const optimisticTime = Date.parse(optimisticVersion);
  const serverTime = Date.parse(serverVersion);
  if (Number.isFinite(optimisticTime) && Number.isFinite(serverTime)) {
    return optimisticTime > serverTime;
  }
  return optimisticVersion !== serverVersion;
}
