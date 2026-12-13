export interface SseWritable {
  write(frame: string): boolean;
  on(event: "drain" | "close", listener: () => void): this;
  off(event: "drain" | "close", listener: () => void): this;
  destroy(): void;
}

interface Client {
  response: SseWritable;
  clients: Set<Client>;
  blocked: boolean;
  timeout: ReturnType<typeof setTimeout> | null;
  drainListener: (() => void) | null;
  queuedFrames: string[];
  queuedBytes: number;
  remove: () => void;
}

/** Keeps slow SSE consumers from accumulating an unbounded response queue. */
export class SseClientRegistry {
  private readonly channels = new Map<string, Set<Client>>();
  private readonly byResponse = new WeakMap<SseWritable, Client>();
  private readonly byUser = new Map<number, Set<Client>>();

  constructor(
    private readonly slowClientTimeoutMs = 30_000,
    private readonly maxQueuedBytes = 256 * 1024,
    private readonly maxConnectionsPerUser = 5,
  ) {}

  add(channel: string, response: SseWritable, userId: number): (() => void) | null {
    const userClients = this.byUser.get(userId) ?? new Set<Client>();
    if (userClients.size >= this.maxConnectionsPerUser) return null;

    const clients = this.channels.get(channel) ?? new Set<Client>();
    const client: Client = {
      response,
      clients,
      blocked: false,
      timeout: null,
      drainListener: null,
      queuedFrames: [],
      queuedBytes: 0,
      remove: () => {},
    };
    const closeListener = () => client.remove();
    client.remove = () => {
      if (!clients.delete(client)) return;
      this.byResponse.delete(response);
      const userSet = this.byUser.get(userId);
      userSet?.delete(client);
      if (userSet?.size === 0) this.byUser.delete(userId);
      response.off("close", closeListener);
      if (client.drainListener) response.off("drain", client.drainListener);
      if (client.timeout) clearTimeout(client.timeout);
      client.timeout = null;
      client.drainListener = null;
      client.queuedFrames = [];
      client.queuedBytes = 0;
      if (clients.size === 0) this.channels.delete(channel);
    };
    clients.add(client);
    this.channels.set(channel, clients);
    userClients.add(client);
    this.byUser.set(userId, userClients);
    this.byResponse.set(response, client);
    response.on("close", closeListener);
    return client.remove;
  }

  publish(channel: string, frame: string): void {
    const clients = this.channels.get(channel);
    if (!clients) return;
    for (const client of clients) this.writeClient(client, frame);
  }

  closeUser(userId: number): void {
    const clients = [...(this.byUser.get(userId) ?? [])];
    for (const client of clients) {
      client.remove();
      client.response.destroy();
    }
  }

  send(response: SseWritable, frame: string): void {
    const client = this.byResponse.get(response);
    if (client) this.writeClient(client, frame);
  }

  private writeClient(client: Client, frame: string): void {
    if (client.blocked) {
      const frameBytes = Buffer.byteLength(frame, "utf8");
      if (frameBytes > this.maxQueuedBytes - client.queuedBytes) {
        client.remove();
        client.response.destroy();
        return;
      }
      client.queuedFrames.push(frame);
      client.queuedBytes += frameBytes;
      return;
    }
    try {
      if (client.response.write(frame)) return;
    } catch {
      client.remove();
      client.response.destroy();
      return;
    }

    client.blocked = true;
    client.timeout = setTimeout(() => {
      client.remove();
      client.response.destroy();
    }, this.slowClientTimeoutMs);
    client.timeout.unref?.();
    const drainListener = () => {
      if (!client.clients.has(client)) return;
      client.blocked = false;
      client.drainListener = null;
      if (client.timeout) clearTimeout(client.timeout);
      client.timeout = null;
      client.response.off("drain", drainListener);
      while (!client.blocked && client.queuedFrames.length > 0) {
        const nextFrame = client.queuedFrames.shift()!;
        client.queuedBytes -= Buffer.byteLength(nextFrame, "utf8");
        this.writeClient(client, nextFrame);
      }
    };
    client.drainListener = drainListener;
    client.response.on("drain", drainListener);
  }
}
