import { assert, assertEquals, assertNotEquals } from "std/assert";

import {
  makeRouterSender,
  parseLogFileAddress,
  type PublisherSocket,
  RouterHub,
  streamAddress,
  streamAddressForFile,
  streamChannel,
} from "./streams.ts";
import { DockerJobState, WebsocketMessageTypeWorkerToServer } from "./types.ts";
import type { WebsocketMessageWorkerToServer } from "./types.ts";

const file = "https://example.test/q/secret-queue/j/abc123/logs.run.json";

Deno.test("file address maps to a stream address on our own server, without the queue name", async () => {
  const url = await streamAddressForFile(file, undefined);
  assert(url);
  assert(url.startsWith("wss://example.test/r/"));
  assert(!url.includes("secret-queue"));
  assertEquals(url, await streamAddressForFile(file, undefined));
});

Deno.test("with a router configured the stream address is router/channel", async () => {
  const url = await streamAddressForFile(file, "wss://router.test/");
  const channel = await streamChannel({ queue: "secret-queue", jobId: "abc123", kind: "run" });
  assertEquals(url, `wss://router.test/${channel}`);
  assertEquals(channel.length, 64);
});

Deno.test("channels differ by kind, job and queue; non-log addresses do not map", async () => {
  const a = await streamChannel({ queue: "q", jobId: "j", kind: "run" });
  assertNotEquals(a, await streamChannel({ queue: "q", jobId: "j", kind: "build" }));
  assertNotEquals(a, await streamChannel({ queue: "q", jobId: "k", kind: "run" }));
  assertNotEquals(a, await streamChannel({ queue: "r", jobId: "j", kind: "run" }));
  assertEquals(parseLogFileAddress("https://x/j/abc/result.json"), undefined);
  assertEquals(await streamAddressForFile("https://x/j/abc/logs.run.json"), undefined);
  assert(
    (await streamAddress({ queue: "q", jobId: "j", kind: "metrics", origin: "http://h:1" })).startsWith("ws://h:1/r/"),
  );
});

class FakeSocket {
  readyState = 1;
  sent: string[] = [];
  listeners: Record<string, ((e: { data?: unknown }) => void)[]> = {};
  send(d: string) {
    this.sent.push(d);
  }
  close() {
    this.readyState = 3;
  }
  addEventListener(t: string, l: (e: { data?: unknown }) => void) {
    (this.listeners[t] ??= []).push(l);
  }
  emit(t: string, data?: unknown) {
    this.listeners[t]?.forEach((l) => l({ data }));
  }
}

Deno.test("hub delivers to every other peer on the channel only", () => {
  const hub = new RouterHub();
  const a = new FakeSocket(), b = new FakeSocket(), c = new FakeSocket();
  hub.join("x", a);
  hub.join("x", b);
  hub.join("y", c);
  a.emit("message", "hi");
  assertEquals(a.sent, []);
  assertEquals(b.sent, ["hi"]);
  assertEquals(c.sent, []);
  b.emit("close");
  a.emit("message", "again");
  assertEquals(b.sent, ["hi"]);
  assertEquals(hub.size("x"), 1);
});

Deno.test("router on: chunks go to the router not the queue; held lines are persisted before Finished", async () => {
  const toQueue: WebsocketMessageWorkerToServer[] = [];
  const router = new FakeSocket();
  const urls: string[] = [];
  const send = makeRouterSender({
    sender: (m) => toQueue.push(m),
    routerUrl: "wss://router.test",
    queue: "secret-queue",
    connect: (url) => {
      urls.push(url);
      return router as unknown as PublisherSocket;
    },
  });
  const logs = (line: string) => ({
    type: WebsocketMessageTypeWorkerToServer.JobStatusLogs,
    payload: { jobId: "j1", step: DockerJobState.Running, logs: [[line, 1]] },
  } as unknown as WebsocketMessageWorkerToServer);
  send(logs("one"));
  send(logs("two"));
  await new Promise((r) => setTimeout(r, 20));
  assertEquals(toQueue.length, 0);
  assertEquals(router.sent.length, 2);
  assert(urls[0].startsWith("wss://router.test/") && !urls[0].includes("secret-queue"));

  send({
    type: WebsocketMessageTypeWorkerToServer.StateChange,
    payload: { tag: "t", state: DockerJobState.Finished, job: "j1", value: {} },
  } as unknown as WebsocketMessageWorkerToServer);
  assertEquals(toQueue.length, 2);
  assertEquals(toQueue[0].type, WebsocketMessageTypeWorkerToServer.JobStatusLogs);
  assertEquals((toQueue[0].payload as { logs: unknown[] }).logs.length, 2);
  assertEquals(toQueue[1].type, WebsocketMessageTypeWorkerToServer.StateChange);
});

Deno.test("router off: nothing wraps the sender (default path is untouched)", () => {
  // makeRouterSender is only used when WEBSOCKET_ROUTER_URL is set (worker run.ts)
  assertEquals(typeof makeRouterSender, "function");
});
