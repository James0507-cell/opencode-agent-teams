import { describe, expect, test } from "bun:test";
import { delay, KeyedMutex, TeamNotifier } from "../src/sync";

describe("keyed mutex", () => {
  test("serializes work for the same key", async () => {
    const mutex = new KeyedMutex();
    const order: string[] = [];
    const first = mutex.run("team", async () => {
      order.push("first:start");
      await new Promise((resolve) => setTimeout(resolve, 5));
      order.push("first:end");
    });
    const second = mutex.run("team", async () => {
      order.push("second:start");
    });

    await Promise.all([first, second]);
    expect(order).toEqual(["first:start", "first:end", "second:start"]);
  });

  test("does not serialize independent keys", async () => {
    const mutex = new KeyedMutex();
    const order: string[] = [];
    const first = mutex.run("a", async () => {
      order.push("a:start");
      await new Promise((resolve) => setTimeout(resolve, 10));
      order.push("a:end");
    });
    const second = mutex.run("b", async () => {
      order.push("b:start");
    });

    await Promise.all([first, second]);
    expect(order).toEqual(["a:start", "b:start", "a:end"]);
  });

  test("a rejected task does not poison the chain", async () => {
    const mutex = new KeyedMutex();
    const failed = mutex.run("team", async () => {
      throw new Error("boom");
    });
    await expect(failed).rejects.toThrow("boom");

    const next = await mutex.run("team", async () => "ok");
    expect(next).toBe("ok");
  });

  test("a wedged holder times out queued waiters and their work never runs (#28)", async () => {
    const mutex = new KeyedMutex({ acquireTimeoutMs: 25 });
    let release!: () => void;
    const held = mutex.run(
      "team",
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    let waiterRan = false;
    const waiter = mutex.run("team", async () => {
      waiterRan = true;
    });

    await expect(waiter).rejects.toMatchObject({
      code: "LOCK_ACQUIRE_TIMEOUT",
    });
    expect(waiterRan).toBe(false);

    release();
    await held;
    // Give the abandoned chain entry a chance to (not) run its work.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(waiterRan).toBe(false);

    // The chain is healthy again for later callers.
    await expect(mutex.run("team", async () => "ok")).resolves.toBe("ok");
  });

  test("normal contention inside the bound still serializes correctly (#28)", async () => {
    const mutex = new KeyedMutex({ acquireTimeoutMs: 1_000 });
    const order: string[] = [];
    const first = mutex.run("team", async () => {
      order.push("first:start");
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push("first:end");
    });
    const second = mutex.run("team", async () => {
      order.push("second:start");
    });
    await Promise.all([first, second]);
    expect(order).toEqual(["first:start", "first:end", "second:start"]);
  });

  test("acquire timeout does not bound work already inside the lock (#28)", async () => {
    const mutex = new KeyedMutex({ acquireTimeoutMs: 25 });
    const started = Date.now();
    const result = await mutex.run("team", async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      return "done";
    }, { acquireTimeoutMs: 25 });
    expect(result).toBe("done");
    expect(Date.now() - started).toBeGreaterThanOrEqual(50);
  });

  test("a per-run timeout overrides the mutex default (#28)", async () => {
    const mutex = new KeyedMutex({ acquireTimeoutMs: 0 });
    let release!: () => void;
    const held = mutex.run(
      "team",
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    await expect(
      mutex.run("team", async () => "never", { acquireTimeoutMs: 20 }),
    ).rejects.toMatchObject({ code: "LOCK_ACQUIRE_TIMEOUT" });
    release();
    await held;
  });

  test("an over-range acquire timeout is clamped instead of overflowing setTimeout (#42)", async () => {
    // >2^31-1ms would overflow setTimeout and fire immediately without
    // clamping; the waiter must instead run once the holder releases.
    const mutex = new KeyedMutex({ acquireTimeoutMs: 2 ** 31 + 1_000 });
    const order: string[] = [];
    const first = mutex.run("team", async () => {
      order.push("first:start");
      await new Promise((resolve) => setTimeout(resolve, 25));
      order.push("first:end");
    });
    const second = mutex.run(
      "team",
      async () => {
        order.push("second:start");
      },
      { acquireTimeoutMs: 2 ** 31 + 1_000 },
    );
    await Promise.all([first, second]);
    expect(order).toEqual(["first:start", "first:end", "second:start"]);
  });
});

describe("team notifier", () => {
  test("wakes every waiter on notify", async () => {
    const notifier = new TeamNotifier();
    const first = notifier.wait("team", 1000);
    const second = notifier.wait("team", 1000);
    notifier.notify("team");
    expect(await Promise.all([first, second])).toEqual([
      "signaled",
      "signaled",
    ]);
  });

  test("returns timeout on timeout", async () => {
    const notifier = new TeamNotifier();
    expect(await notifier.wait("team", 5)).toBe("timeout");
  });

  test("returns aborted and unregisters on abort", async () => {
    const notifier = new TeamNotifier();
    const controller = new AbortController();
    const waiting = notifier.wait("team", 1000, controller.signal);
    controller.abort();
    expect(await waiting).toBe("aborted");

    // A later notify must not double-resolve or throw.
    notifier.notify("team");
    expect(await notifier.wait("team", 5)).toBe("timeout");
  });

  test("an already-aborted signal resolves immediately", async () => {
    const notifier = new TeamNotifier();
    const controller = new AbortController();
    controller.abort();
    expect(await notifier.wait("team", 1000, controller.signal)).toBe("aborted");
  });

  test("signals when the version advanced before registration", async () => {
    const notifier = new TeamNotifier();
    const version = notifier.version("team");
    notifier.notify("team");
    expect(await notifier.wait("team", 1000, undefined, version)).toBe(
      "signaled",
    );
  });
});

describe("abortable delay", () => {
  test("resolves early when the signal aborts", async () => {
    const controller = new AbortController();
    const started = Date.now();
    const waiting = delay(5_000, controller.signal);
    controller.abort();
    await waiting;
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  test("resolves immediately for an already-aborted signal", async () => {
    const controller = new AbortController();
    controller.abort();
    await delay(5_000, controller.signal);
  });
});
