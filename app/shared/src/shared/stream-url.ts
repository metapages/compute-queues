/**
 * The two addresses of a job log: the persisted file and the live stream.
 * One pure mapping, shared by server, worker and clients.
 *
 * Channel ids are a sha256 of queue + jobId + kind so the stream URL never
 * reveals the queue name (the queue address is a zero-auth queue's only secret).
 */

export const channelId = async (queue: string, jobId: string, kind: string): Promise<string> => {
  const bytes = new TextEncoder().encode(JSON.stringify([queue, jobId, kind]));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
};

/** `${routerUrl}/${channel}`; with no router, our own server's `/r/:channel`. */
export const streamUrl = async (
  args: { queue: string; jobId: string; kind: string; serverWsBase: string; routerUrl?: string },
): Promise<string> => {
  const base = (args.routerUrl || `${args.serverWsBase.replace(/\/$/, "")}/r`).replace(/\/$/, "");
  return `${base}/${await channelId(args.queue, args.jobId, args.kind)}`;
};

/** Map a file address (`.../j/:jobId/logs.run.json`) to its stream kind (`logs.run`). */
export const streamKindFromFileAddress = (path: string): string | undefined =>
  path.match(/\/([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)\.json$/)?.[1];
