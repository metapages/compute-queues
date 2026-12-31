import { db } from "@/db/db.ts";
import { getExternalRouterUrl, LOG_STREAM_KINDS, streamAddress } from "@metapages/compute-queues-shared";
import type { Context } from "hono";

export const getQueueJobHandler = async (c: Context) => {
  try {
    const jobId: string | undefined = c.req.param("jobId");
    if (!jobId) {
      c.status(404);
      return c.json({ error: "No job provided" });
    }
    const queue: string | undefined = c.req.param("queue");
    if (!queue) {
      c.status(404);
      return c.json({ error: "No queue provided" });
    }

    const [definition, results] = await Promise.all([db.getJobDefinition(jobId), db.getJobFinishedResults(jobId)]);

    if (!definition) {
      c.status(404);
      return c.json({ error: "Job not found" });
    }

    // Live stream addresses (WebSocket) for each log, next to the file addresses
    const origin = new URL(c.req.url).origin;
    const routerUrl = getExternalRouterUrl();
    const streams: Record<string, string> = {};
    for (const kind of LOG_STREAM_KINDS) {
      streams[kind] = await streamAddress({ queue, jobId, kind, origin, routerUrl });
    }

    return c.json({ data: { definition, results, streams } });
  } catch (err) {
    console.error("Error getting job", err);
    return c.text((err as Error).message, 500);
  }
};

export const getJobHandler = async (c: Context) => {
  try {
    // Route matches /j/<jobId>.json — strip the suffix to get the bare id.
    const jobId: string | undefined = c.req.param("jobId")?.replace(/\.json$/, "");
    if (!jobId) {
      c.status(404);
      return c.json({ error: "No job provided" });
    }
    const [definition, results] = await Promise.all([db.getJobDefinition(jobId), db.getJobFinishedResults(jobId)]);

    if (!definition) {
      c.status(404);
      return c.json({ error: "Job not found" });
    }

    return c.json({ data: { definition, results } });
  } catch (err) {
    console.error("Error getting job", err);
    return c.text((err as Error).message, 500);
  }
};
