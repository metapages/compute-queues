/**
 * Run with the test import map, which stands in for `cloudflare:workers`:
 * `just app/cloudflare/test`.
 */
import { assert, assertEquals, assertNotEquals } from "std/assert";

import { getServerInstanceId } from "@/util/id.ts";
import { setKv } from "@shared/kv.ts";
import type { KvStore } from "@shared/store/kv.ts";

import { QueueDurableObjectBase, type QueueDurableObjectEnv } from "./queue-do.ts";

setKv(await Deno.openKv(":memory:") as unknown as KvStore);

/** One Durable Object instance: the storage survives an eviction, the instance does not. */
class TestQueueDurableObject extends QueueDurableObjectBase<QueueDurableObjectEnv> {
  queueFor(name?: string) {
    return this.ensureQueue(name);
  }
}

const storage = () => {
  const values = new Map<string, unknown>();
  return {
    get: <T>(key: string) => Promise.resolve(values.get(key) as T | undefined),
    put: (key: string, value: unknown) => {
      values.set(key, value);
      return Promise.resolve();
    },
    getAlarm: () => Promise.resolve(null),
    setAlarm: () => Promise.resolve(),
    deleteAlarm: () => Promise.resolve(),
  };
};

const instantiate = (state: { storage: ReturnType<typeof storage> }) =>
  new TestQueueDurableObject(
    { ...state, getWebSockets: () => [], acceptWebSocket: () => {} } as never,
    {} as QueueDurableObjectEnv,
  );

const queueInfo = async (object: TestQueueDurableObject, name?: string) => {
  const queue = await object.queueFor(name);
  assert(queue);
  const status = await queue.status() as { queueInfo: { serverId: string; instanceStartedAt: number } };
  return status.queueInfo;
};

Deno.test("a queue rebuilt after an eviction gets a new serverId, though the isolate's id is unchanged", async () => {
  const isolateId = getServerInstanceId();
  const state = { storage: storage() };
  const queueName = `queue-do-test-${crypto.randomUUID()}`;

  const first = instantiate(state);
  const before = await queueInfo(first, queueName);
  // Resident: the same instance keeps its queue and its id.
  assertEquals(await queueInfo(first), before);
  assertNotEquals(before.serverId, isolateId);

  // Evicted and rebuilt in the same (warm) isolate: a new object instance, the
  // same storage, and no request to name the queue (as for an alarm).
  await new Promise((resolve) => setTimeout(resolve, 2));
  const second = instantiate(state);
  const after = await queueInfo(second);

  assertEquals(getServerInstanceId(), isolateId);
  assertNotEquals(after.serverId, before.serverId);
  assertNotEquals(after.serverId, isolateId);
  assert(
    after.instanceStartedAt > before.instanceStartedAt,
    `instanceStartedAt ${after.instanceStartedAt} should be after ${before.instanceStartedAt}`,
  );
});

const delayFor = async (
  jobs: Record<string, { state: string; time?: number }>,
  workers = 0,
) => {
  const object = instantiate({ storage: storage() });
  const queue = await object.queueFor(`queue-do-test-${crypto.randomUUID()}`);
  assert(queue);
  const internals = queue as unknown as {
    state: { jobs: unknown };
    workers: { myWorkers: unknown[] };
  };
  internals.state.jobs = jobs;
  internals.workers.myWorkers = Array.from({ length: workers }, () => ({}));
  return queue.maintenanceDelayMs();
};

Deno.test("an idle queue schedules no maintenance", async () => {
  assertEquals(await delayFor({}), undefined);
});

Deno.test("a queued job with no worker schedules no maintenance", async () => {
  assertEquals(await delayFor({ a: { state: "Queued" } }), undefined);
});

Deno.test("a queued job with a connected worker schedules maintenance in 5s", async () => {
  assertEquals(await delayFor({ a: { state: "Queued" } }, 1), 5_000);
});

Deno.test("a running job schedules slow maintenance", async () => {
  assertEquals(await delayFor({ a: { state: "Running" } }, 1), 45_000);
});

Deno.test("a finished job schedules maintenance for its eviction, at least 5s out", async () => {
  const delay = await delayFor({ a: { state: "Finished", time: Date.now() - 10_000 } });
  assert(delay !== undefined && delay > 5_000 && delay <= 50_000, `delay ${delay}`);
  assertEquals(await delayFor({ a: { state: "Finished", time: Date.now() - 58_000 } }), 5_000);
  assertEquals(await delayFor({ a: { state: "Finished", time: Date.now() - 120_000 } }), undefined);
});
