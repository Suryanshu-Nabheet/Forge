const DEFAULT_SSH_PORT = 2222;
const MAX_TCP_PORT = 65_535;

/** Parse the SSH listener port, allowing only 0 (disabled) or TCP ports. */
export function parseSshPort(value: string | undefined): number {
  if (value === undefined) return DEFAULT_SSH_PORT;
  if (!/^\d+$/.test(value)) {
    throw new Error("FORGE_SSH_PORT must be 0 (disabled) or an integer TCP port from 1 to 65535");
  }

  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 0 || port > MAX_TCP_PORT) {
    throw new Error("FORGE_SSH_PORT must be 0 (disabled) or an integer TCP port from 1 to 65535");
  }
  return port;
}
