import { assertEquals, assertNotEquals } from "std/assert";

import { channelId, streamKindFromFileAddress, streamUrl } from "./stream-url.ts";

Deno.test("stream url hides the queue name and honours the router", async () => {
  const a = { queue: "secret-queue", jobId: "j1", kind: "logs.run", serverWsBase: "wss://s.example" };
  const own = await streamUrl(a);
  assertEquals(own.startsWith("wss://s.example/r/"), true);
  assertEquals(own.includes("secret-queue"), false);
  assertEquals(
    (await streamUrl({ ...a, routerUrl: "wss://router.example/" })).startsWith("wss://router.example/"),
    true,
  );
  assertNotEquals(await channelId("q", "j", "logs.run"), await channelId("q", "j", "logs.build"));
});

Deno.test("file address maps to stream kind", () => {
  assertEquals(streamKindFromFileAddress("/q/x/j/y/logs.run.json"), "logs.run");
});
