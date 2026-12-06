export function reconcileOpenPullRequestCount(
  serverCount: number,
  currentCount: number,
  pendingDelta: number,
  sameRepository: boolean,
): { count: number; pendingDelta: number } {
  if (!sameRepository || pendingDelta === 0) return { count: serverCount, pendingDelta: 0 };
  if (serverCount === currentCount) return { count: serverCount, pendingDelta: 0 };
  return { count: Math.max(0, serverCount + pendingDelta), pendingDelta };
}
