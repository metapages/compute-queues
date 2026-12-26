import { assert, assertEquals, assertNotEquals } from "std/assert";

import {
  handleRouterSocket,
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
  const X = "a".repeat(64), Y = "b".repeat(64);
  hub.join(X, a);
  hub.join(X, b);
  hub.join(Y, c);
  a.emit("message", "hi");
  assertEquals(a.sent, []);
  assertEquals(b.sent, ["hi"]);
  assertEquals(c.sent, []);
  b.emit("close");
  a.emit("message", "again");
  assertEquals(b.sent, ["hi"]);
  assertEquals(hub.size(X), 1);
  c.emit("error");
  assertEquals(hub.size(Y), 0);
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

const ID = "c".repeat(64);
const msg = (type: WebsocketMessageTypeWorkerToServer, payload: unknown) =>
  ({ type, payload }) as unknown as WebsocketMessageWorkerToServer;
const logMsg = (step: string, line: string, replay = false) =>
  msg(WebsocketMessageTypeWorkerToServer.JobStatusLogs, { jobId: "j1", step, logs: replay ? [] : [[line, 1]], replay });
const finished = msg(WebsocketMessageTypeWorkerToServer.StateChange, {
  tag: "t",
  state: DockerJobState.Finished,
  job: "j1",
  value: {},
});
const linesOf = (m: WebsocketMessageWorkerToServer) => (m.payload as { logs: unknown[][] }).logs.map((l) => l[0]);

const newSender = (toQueue: WebsocketMessageWorkerToServer[], maxBatchLines?: number) =>
  makeRouterSender({
    sender: (m) => toQueue.push(m),
    routerUrl: "wss://router.test",
    queue: "q",
    maxBatchLines,
    connect: () => new FakeSocket() as unknown as PublisherSocket,
  });

Deno.test("a run replay keeps the held build log and drops only held run lines", () => {
  const toQueue: WebsocketMessageWorkerToServer[] = [];
  const send = newSender(toQueue);
  send(logMsg("docker build", "built"));
  send(logMsg(DockerJobState.Running, "old run"));
  send(logMsg(DockerJobState.Running, "", true));
  send(logMsg(DockerJobState.Running, "new run"));
  send(finished);
  // replay passed through so the queue resets its run log; then batches; then Finished
  assertEquals(toQueue.length, 4);
  assertEquals((toQueue[0].payload as { replay?: boolean }).replay, true);
  assertEquals(linesOf(toQueue[1]), ["built"]);
  assertEquals(linesOf(toQueue[2]), ["new run"]);
  assertEquals(toQueue[3].type, WebsocketMessageTypeWorkerToServer.StateChange);
});

Deno.test("held lines are persisted early once maxBatchLines pile up", () => {
  const toQueue: WebsocketMessageWorkerToServer[] = [];
  const send = newSender(toQueue, 3);
  send(logMsg(DockerJobState.Running, "1"));
  send(logMsg(DockerJobState.Running, "2"));
  assertEquals(toQueue.length, 0);
  send(logMsg(DockerJobState.Running, "3"));
  assertEquals(toQueue.length, 1);
  assertEquals(linesOf(toQueue[0]), ["1", "2", "3"]);
  send(finished);
  assertEquals(toQueue.length, 2);
});

Deno.test("hub enforces channel id, message size, peers and channel limits", () => {
  const hub = new RouterHub({ maxMessageBytes: 10, maxPeersPerChannel: 2, maxChannels: 2 });
  const bad = new FakeSocket();
  hub.join("not-a-channel-id", bad);
  assertEquals(bad.readyState, 3);

  const [a, b, c] = [new FakeSocket(), new FakeSocket(), new FakeSocket()];
  hub.join(ID, a);
  hub.join(ID, b);
  hub.join(ID, c);
  assertEquals(c.readyState, 3);

  const other = new FakeSocket();
  hub.join("d".repeat(64), other);
  const third = new FakeSocket();
  hub.join("e".repeat(64), third);
  assertEquals(third.readyState, 3);

  a.emit("message", "x".repeat(11));
  assertEquals(a.readyState, 3);
  assertEquals(b.sent, []);
});

Deno.test("only /r/<channel> paths are router sockets", () => {
  const s = new FakeSocket();
  assertEquals(handleRouterSocket(["q", "x", "worker"], s), false);
  assertEquals(handleRouterSocket(["r"], s), false);
  assertEquals(handleRouterSocket(["r", ID], s), true);
});
