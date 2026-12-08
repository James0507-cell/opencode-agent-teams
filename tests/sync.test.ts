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
