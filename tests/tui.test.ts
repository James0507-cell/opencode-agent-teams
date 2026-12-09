import { describe, expect, test } from "bun:test";
import tui, { formatUpdatedTime, payloadKey, type LoadResult } from "../src/tui";
import { errorText, looksUnavailable } from "../src/tui-error";

describe("TUI part", () => {
  test("loads as a separate plugin with a setup function", () => {
    expect(tui.id).toBe("opencode-agent-teams.tui");
    expect(typeof tui.setup).toBe("function");
  });

  test("formats plain-object RPC errors instead of [object Object]", () => {
    expect(errorText({ type: "rpc.unavailable", message: "no server" })).toBe(
      "rpc.unavailable: no server",
    );
    expect(errorText({ message: "method not found" })).toBe(
      "method not found",
    );
    expect(errorText(new Error("boom"))).toBe("boom");
    expect(errorText("plain")).toBe("plain");
    expect(looksUnavailable("rpc.unavailable: no server")).toBe(true);
    expect(looksUnavailable("boom")).toBe(false);
  });

  test("payloadKey identifies unchanged polls so the dialog does not repaint", () => {
    const ready = (cost: number): LoadResult =>
      ({
        status: "ready",
        output: { found: true, state: { members: [{ name: "tester", cost }] } },
      }) as unknown as LoadResult;
    expect(payloadKey(ready(0.5))).toBe(payloadKey(ready(0.5)));
    expect(payloadKey(ready(0.5))).not.toBe(payloadKey(ready(0.6)));
    expect(payloadKey({ status: "loading" })).toBe("loading");
    const error = (message: string): LoadResult => ({
      status: "error",
      message,
      unavailable: false,
    });
    expect(payloadKey(error("boom"))).toBe(payloadKey(error("boom")));
    expect(payloadKey(error("boom"))).not.toBe(payloadKey(error("bang")));
  });

  test("formatUpdatedTime is fixed-width HH:MM:SS", () => {
    expect(formatUpdatedTime(undefined)).toBe("--:--:--");
    const stamp = new Date(2026, 0, 2, 3, 4, 5).getTime();
    expect(formatUpdatedTime(stamp)).toBe("03:04:05");
    expect(formatUpdatedTime(stamp)).toHaveLength(8);
  });

  test("agent-teams command opens a centered xlarge dialog", async () => {
    const calls: string[] = [];
    const layers: Array<() => { commands?: Array<{ id?: string; run?: () => void }> }> =
      [];
    const ctx = {
      data: {
        session: {
          root: (sessionID: string) => sessionID,
          get: () => undefined,
        },
        listen: () => () => {},
      },
      client: { rpc: () => ({}) },
      location: { directory: "/tmp/team-tui-test" },
      theme: {},
      keymap: {
        layer: (factory: () => unknown) => {
          layers.push(factory as never);
        },
      },
      ui: {
        dialog: {
          show: () => calls.push("show"),
          set: (options: { size?: string; centered?: boolean }) =>
            calls.push(`set:${options.size}:${options.centered}`),
          clear: () => calls.push("clear"),
          select: async () => undefined,
          prompt: async () => undefined,
          alert: async () => {},
          confirm: async () => undefined,
        },
        toast: { show: () => calls.push("toast") },
        router: {
          current: () => ({ type: "session", sessionID: "ses_lead" }),
        },
        tabs: { list: () => [] },
      },
    };

    await tui.setup(ctx as any);
    const layer = layers
      .map((factory) => factory())
      .find((entry) =>
        entry.commands?.some((command) => command.id === "agent-teams.open"),
      );
    const command = layer?.commands?.find(
      (entry) => entry.id === "agent-teams.open",
    );
    expect(command).toBeDefined();

    command!.run!();
    // show() first (it resets presentation), then centered xlarge.
    expect(calls).toEqual(["show", "set:xlarge:true"]);
  });

  test("agent-teams command warns instead of opening without a session", async () => {
    const calls: string[] = [];
    const layers: Array<() => { commands?: Array<{ id?: string; run?: () => void }> }> =
      [];
    const ctx = {
      data: {
        session: {
          root: (sessionID: string) => sessionID,
          get: () => undefined,
        },
        listen: () => () => {},
      },
      client: { rpc: () => ({}) },
      location: { directory: "/tmp/team-tui-test" },
      theme: {},
      keymap: {
        layer: (factory: () => unknown) => {
          layers.push(factory as never);
        },
      },
      ui: {
        dialog: {
          show: () => calls.push("show"),
          set: () => calls.push("set"),
          clear: () => {},
          select: async () => undefined,
          prompt: async () => undefined,
          alert: async () => {},
          confirm: async () => undefined,
        },
        toast: { show: () => calls.push("toast") },
        router: { current: () => ({ type: "home" }) },
        tabs: { list: () => [] },
      },
    };

    await tui.setup(ctx as any);
    const layer = layers
      .map((factory) => factory())
      .find((entry) =>
        entry.commands?.some((command) => command.id === "agent-teams.open"),
      );
    layer?.commands
      ?.find((entry) => entry.id === "agent-teams.open")
      ?.run?.();

    expect(calls).toEqual(["toast"]);
  });
});
