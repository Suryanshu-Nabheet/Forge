import type { Server } from "node:http";

/** Stop accepting requests, then force-close active connections at the deadline. */
export function closeHttpServer(server: Server, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => server.closeAllConnections(), timeoutMs);
    timer.unref?.();
    server.close((error) => {
      clearTimeout(timer);
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (error && code !== "ERR_SERVER_NOT_RUNNING") reject(error);
      else resolve();
    });
  });
}
