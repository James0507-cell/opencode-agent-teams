import { describe, expect, test } from "bun:test";
import tui from "../src/tui";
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
