import { getEnv } from "@shared/env.ts";
import {
  type ConsoleLogLine,
  DockerJobState,
  type JobStatusPayload,
  type StateChange,
  WebsocketMessageTypeWorkerToServer,
  type WebsocketMessageWorkerToServer,
} from "@shared/types.ts";

/**
 * Live job streams over a WebSocket "router".
 *
 * Every stream (a job's build log, run log, or any other named stream) has two
 * addresses with a fixed mapping:
 *
 *   file address:   <origin>/q/<queue>/j/<jobId>/logs.<kind>.json   (persisted)
 *   stream address: <router>/<channel>                              (live, WebSocket)
 *
 * where `channel = sha256("<queue>/<jobId>/<kind>")` so the stream address
 * never shows the queue name (the only secret a zero-auth queue has).
 *
 * Router protocol: connect to `<router>/<channel>`; every message a peer sends
 * is delivered to every other peer on that channel. Nothing is stored or
 * replayed (late joiners read the file address for history).
 *
 * Router base: `WEBSOCKET_ROUTER_URL` when set (any service speaking the
 * protocol); otherwise our own server, at `<origin>/r`.
 */

export const WEBSOCKET_ROUTER_URL_ENV = "WEBSOCKET_ROUTER_URL";
/** Path of our own server's router */
export const INTERNAL_ROUTER_PATH = "/r";

/** The external router base (no trailing slash), if configured */
export const getExternalRouterUrl = (): string | undefined => {
  const value = getEnv(WEBSOCKET_ROUTER_URL_ENV)?.trim();
  return value ? value.replace(/\/+$/, "") : undefined;
};

/** Stream kinds that are job logs, so have a file address */
export const LOG_STREAM_KINDS = ["build", "run"] as const;

/** sha256 hex of queue + jobId + kind: the channel id, which reveals neither */
export const streamChannel = async (opts: { queue: string; jobId: string; kind: string }): Promise<string> => {
  const bytes = new TextEncoder().encode(`${opts.queue}/${opts.jobId}/${opts.kind}`);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
};

const FILE_ADDRESS_PATH = /^\/q\/([^/]+)\/j\/([^/]+)\/logs\.([A-Za-z0-9_-]+)\.json$/;

export const parseLogFileAddress = (
  fileAddress: string,
): { origin: string; queue: string; jobId: string; kind: string } | undefined => {
  let url: URL;
  try {
    url = new URL(fileAddress);
  } catch {
    return undefined;
  }
  const match = FILE_ADDRESS_PATH.exec(url.pathname);
  if (!match) {
    return undefined;
  }
  return { origin: url.origin, queue: decodeURIComponent(match[1]), jobId: match[2], kind: match[3] };
};

/** `https://x` -> `wss://x` */
export const toWebSocketUrl = (url: string): string => url.replace(/^http(s?):/, "ws$1:");

/**
 * The stream address for a (queue, job, kind). Pure: the same inputs and
 * router setting always give the same address.
 */
export const streamAddress = async (
  opts: { queue: string; jobId: string; kind: string; origin: string; routerUrl?: string },
): Promise<string> => {
  const channel = await streamChannel(opts);
  const base = opts.routerUrl
    ? opts.routerUrl.replace(/\/+$/, "")
    : `${toWebSocketUrl(opts.origin)}${INTERNAL_ROUTER_PATH}`;
  return `${base}/${channel}`;
};

/** Maps a log file address (`.../q/<queue>/j/<jobId>/logs.run.json`) to its stream address */
export const streamAddressForFile = async (
  fileAddress: string,
  routerUrl: string | undefined = getExternalRouterUrl(),
): Promise<string | undefined> => {
  const parsed = parseLogFileAddress(fileAddress);
  return parsed ? await streamAddress({ ...parsed, routerUrl }) : undefined;
};

/** `Link` header value pointing at a file's stream address */
export const streamLinkHeader = (streamUrl: string): string => `<${streamUrl}>; rel="stream"`;

/** Which stream a log batch belongs to */
const BUILD_STEPS = new Set(["docker build", "docker image pull", "docker image push", "cloning repo"]);
export const logKindForStep = (step: string): "build" | "run" => BUILD_STEPS.has(step) ? "build" : "run";

/**
 * Minimal socket surface the hub needs, so tests need no network.
 * WebSocket.OPEN === 1.
 */
export interface HubSocket {
  readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
}

/** A channel id as made by `streamChannel` */
export const CHANNEL_ID_PATTERN = /^[0-9a-f]{64}$/;

export interface RouterHubLimits {
  /** Largest message relayed; a peer sending a bigger one is disconnected */
  maxMessageBytes: number;
  maxPeersPerChannel: number;
  maxChannels: number;
}
export const DEFAULT_ROUTER_LIMITS: RouterHubLimits = {
  maxMessageBytes: 1024 * 1024,
  maxPeersPerChannel: 64,
  maxChannels: 10_000,
};

/**
 * Our server's implementation of the router protocol: in-memory pub/sub
 * channels. One instance per process; a router on its own would be this.
 */
export class RouterHub {
  private channels = new Map<string, Set<HubSocket>>();
  constructor(private limits: RouterHubLimits = DEFAULT_ROUTER_LIMITS) {}

  hasSubscribers(): boolean {
    return this.channels.size > 0;
  }

  size(channel: string): number {
    return this.channels.get(channel)?.size ?? 0;
  }

  /** Add a peer: its messages go to every other peer on the channel */
  join(channel: string, socket: HubSocket): void {
    let peers = this.channels.get(channel);
    if (
      !CHANNEL_ID_PATTERN.test(channel) ||
      (peers ? peers.size >= this.limits.maxPeersPerChannel : this.channels.size >= this.limits.maxChannels)
    ) {
      socket.close();
      return;
    }
    if (!peers) {
      peers = new Set();
      this.channels.set(channel, peers);
    }
    peers.add(socket);
    const leave = () => {
      const set = this.channels.get(channel);
      set?.delete(socket);
      if (set && set.size === 0) {
        this.channels.delete(channel);
      }
    };
    socket.addEventListener("message", (event) => {
      if (typeof event.data === "string") {
        if (event.data.length > this.limits.maxMessageBytes) {
          socket.close();
          return;
        }
        this.publish(channel, event.data, socket);
      }
    });
    socket.addEventListener("close", leave);
    socket.addEventListener("error", leave);
  }

  /** Send to every peer on the channel except `from` */
  publish(channel: string, data: string, from?: HubSocket): void {
    for (const peer of this.channels.get(channel) ?? []) {
      if (peer !== from && peer.readyState === 1) {
        try {
          peer.send(data);
        } catch {
          // a dying peer must not stop delivery to the others
        }
      }
    }
  }

  /** Publish a worker's log batch as the server (when we are the router) */
  async publishLogs(queue: string, payload: JobStatusPayload): Promise<void> {
    if (!this.hasSubscribers()) {
      return;
    }
    const kind = logKindForStep(payload.step);
    const channel = await streamChannel({ queue, jobId: payload.jobId, kind });
    if (this.size(channel) > 0) {
      this.publish(channel, JSON.stringify(streamMessage(payload)));
    }
  }
}

/**
 * Serve our own router for a websocket whose path is `/r/<channel>`.
 * Returns false (and does nothing) when the path is not a router path.
 */
export const handleRouterSocket = (pathTokens: string[], socket: HubSocket): boolean => {
  if (pathTokens[0] !== "r" || pathTokens.length !== 2) {
    return false;
  }
  routerHub.join(pathTokens[1], socket);
  return true;
};

/** What goes over a log channel */
export interface StreamMessage {
  jobId: string;
  lines: ConsoleLogLine[];
  /** the stream restarts from the beginning */
  replay?: boolean;
}
export const streamMessage = (payload: JobStatusPayload): StreamMessage => ({
  jobId: payload.jobId,
  lines: payload.logs ?? [],
  ...(payload.replay ? { replay: true } : {}),
});

/** The process-wide hub our own server routes with */
export const routerHub: RouterHub = new RouterHub();

export interface PublisherSocket {
  readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: () => void): void;
}

type Sender = (message: WebsocketMessageWorkerToServer) => void;

/**
 * Worker-side: wraps the worker's queue sender so job log chunks go straight to
 * the router and never reach the queue one message at a time. The queue still
 * gets the persisted copy: the held lines are sent in one batch when the job
 * finishes (before its Finished state change, while the queue still accepts
 * them), or earlier whenever `maxBatchLines` pile up. Everything else passes
 * through untouched.
 */
export const makeRouterSender = (opts: {
  sender: Sender;
  routerUrl: string;
  queue: string;
  maxBatchLines?: number;
  /** Overridable for tests */
  connect?: (url: string) => PublisherSocket;
}): Sender => {
  const { sender, routerUrl, queue } = opts;
  const maxBatchLines = opts.maxBatchLines ?? 2000;
  const sockets = new Map<string, { socket: PublisherSocket; queued: string[] }>();
  const held = new Map<string, { step: JobStatusPayload["step"]; kind: "build" | "run"; lines: ConsoleLogLine[] }[]>();

  const publish = async (jobId: string, kind: string, message: string) => {
    const channel = await streamChannel({ queue, jobId, kind });
    let entry = sockets.get(channel);
    if (!entry || entry.socket.readyState > 1) {
      const url = `${routerUrl.replace(/\/+$/, "")}/${channel}`;
      const socket = opts.connect ? opts.connect(url) : new WebSocket(url);
      const created = { socket, queued: [] as string[] };
      entry = created;
      sockets.set(channel, created);
      socket.addEventListener("open", () => {
        for (const m of created.queued.splice(0)) {
          socket.send(m);
        }
      });
    }
    if (entry.socket.readyState === 1) {
      entry.socket.send(message);
    } else {
      entry.queued.push(message);
    }
  };

  const flush = (jobId: string) => {
    for (const batch of held.get(jobId) ?? []) {
      if (batch.lines.length) {
        sender({
          type: WebsocketMessageTypeWorkerToServer.JobStatusLogs,
          payload: { jobId, step: batch.step, logs: batch.lines } as JobStatusPayload,
        });
      }
    }
    held.delete(jobId);
  };

  const closeStreams = async (jobId: string) => {
    for (const kind of LOG_STREAM_KINDS) {
      const channel = await streamChannel({ queue, jobId, kind });
      const entry = sockets.get(channel);
      if (entry) {
        // let queued messages out first
        setTimeout(() => entry.socket.close(), 1000);
        sockets.delete(channel);
      }
    }
  };

  return (message) => {
    if (message.type === WebsocketMessageTypeWorkerToServer.JobStatusLogs) {
      const payload = message.payload as JobStatusPayload;
      const kind = logKindForStep(payload.step);
      publish(payload.jobId, kind, JSON.stringify(streamMessage(payload))).catch((err) =>
        console.log(`router publish failed: ${err}`)
      );
      if (payload.replay) {
        // The queue must still drop its copy of the run log; held lines restart too
        // (build lines held for the job are unrelated and must still be persisted)
        held.set(payload.jobId, (held.get(payload.jobId) ?? []).filter((b) => b.kind !== "run"));
        sender(message);
        return;
      }
      if (payload.logs?.length) {
        const batches = held.get(payload.jobId) ?? [];
        held.set(payload.jobId, batches);
        const last = batches[batches.length - 1];
        if (last && last.kind === kind) {
          last.lines.push(...payload.logs);
        } else {
          batches.push({ step: payload.step, kind, lines: [...payload.logs] });
        }
        const total = batches.reduce((n, b) => n + b.lines.length, 0);
        if (total >= maxBatchLines) {
          flush(payload.jobId);
        }
      }
      return;
    }
    if (message.type === WebsocketMessageTypeWorkerToServer.StateChange) {
      const change = message.payload as StateChange;
      if (change.state === DockerJobState.Finished) {
        flush(change.job);
        closeStreams(change.job).catch(() => {});
      }
    }
    sender(message);
  };
};
