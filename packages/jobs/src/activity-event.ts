export function createPublicActivitySignal(): { event: "tick"; data: Record<string, never> } {
  return { event: "tick", data: {} };
}
