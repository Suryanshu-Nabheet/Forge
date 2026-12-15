import { createServer, type Server } from "node:http";
import { isMetricsAuthorized, workerMetrics, type WorkerMetrics } from "@forge/jobs/metrics";

export interface WorkerMetricsServerOptions {
  host: string;
  port: number;
  token?: string;
  metrics?: WorkerMetrics;
}

export function workerMetricsServerOptions(env: NodeJS.ProcessEnv): WorkerMetricsServerOptions | null {
  const rawPort = env.FORGE_WORKER_METRICS_PORT;
  if (rawPort === undefined || rawPort === "0") return null;
  if (!/^\d+$/.test(rawPort)) throw new Error("FORGE_WORKER_METRICS_PORT must be an integer TCP port from 1 to 65535, or 0 to disable");
  const port = Number(rawPort);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error("FORGE_WORKER_METRICS_PORT must be an integer TCP port from 1 to 65535, or 0 to disable");
  }
  return {
    host: env.FORGE_WORKER_METRICS_HOST?.trim() || "127.0.0.1",
    port,
    token: env.FORGE_METRICS_TOKEN,
  };
}

export async function startWorkerMetricsServer(options: WorkerMetricsServerOptions): Promise<Server> {
  const metrics = options.metrics ?? workerMetrics;
  const server = createServer((req, res) => {
    if (req.method !== "GET" || (req.url ?? "/").split("?", 1)[0] !== "/metrics") {
      res.writeHead(404, { "Cache-Control": "no-store" });
      res.end();
      return;
    }
    const presentedToken = req.headers["x-forge-metrics-token"];
    if (!isMetricsAuthorized(
      req.socket.remoteAddress,
      typeof presentedToken === "string" ? presentedToken : undefined,
      options.token,
    )) {
      res.writeHead(404, { "Cache-Control": "no-store" });
      res.end();
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(metrics.renderPrometheus());
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  return server;
}

export async function closeWorkerMetricsServer(server: Server | null): Promise<void> {
  if (!server?.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}
