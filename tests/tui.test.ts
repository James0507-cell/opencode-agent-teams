import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import tui, {
  budgetLabel,
  formatUpdatedTime,
  nextAnchoredSessionID,
  payloadKey,
  resolveSelectedIndex,
  resolveSelectedMember,
  type LoadResult,
} from "../src/tui";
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
    // Digits inside identifiers are not an HTTP 404.
    expect(looksUnavailable('Team "ses_404abc" could not be read.')).toBe(
      false,
    );
    expect(looksUnavailable("task-404 is not ready")).toBe(false);
    // Explicit transport 404 wording still counts.
    expect(looksUnavailable("HTTP 404")).toBe(true);
    expect(looksUnavailable("HTTP/1.1 404")).toBe(true);
    expect(looksUnavailable("status: 404")).toBe(true);
    expect(looksUnavailable("status code 404")).toBe(true);
    expect(looksUnavailable("status code: 404")).toBe(true);
    expect(looksUnavailable("404 not found")).toBe(true);
  });

  test("formats the team budget label with caps and an exceeded marker", () => {
    expect(budgetLabel(undefined)).toBeUndefined();
    expect(
      budgetLabel({
        cost: 0,
        tokens: 0,
        maxCostUsd: null,
        maxTokens: null,
        exceeded: false,
      }),
    ).toBe("$0.0000 · 0 tokens");
    expect(
      budgetLabel({
        cost: 0.5,
        tokens: 1_200,
        maxCostUsd: 1,
        maxTokens: 1_000,
        exceeded: true,
      }),
    ).toBe("$0.5000 / $1.00 · 1200 / 1000 tokens · EXCEEDED");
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

  // The lazy Solid transform used in tests only evaluates the selected
  // Show branch, so it cannot reproduce opencode-native's eager jsx()
  // host, which evaluates children while the load is still in the
  // "loading" status and crashed on the unguarded payload read (#54).
  // Pin the invariant structurally, scoped to EmptyBody: branching
  // children are functions (not IIFEs) and the payload is only ever
  // read through the guarded optional chain.
  test("EmptyBody uses function Show children with guarded payload access", () => {
    const source = readFileSync(
      new URL("../src/tui.tsx", import.meta.url),
      "utf8",
    );
    const start = source.indexOf("function EmptyBody(");
    const end = source.indexOf("function TeamDialog(", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const slice = source.slice(start, end);

    expect(slice.match(/\{\(result\) =>/g) ?? []).toHaveLength(2);
    expect(slice).not.toMatch(/\(\s*\(\)\s*=>/);
    expect(slice).not.toMatch(/\}\)\(\)/);
    expect(slice).not.toContain("as Extract");
    expect(slice).toContain("output?.found");
    expect(slice).not.toMatch(/\.output\./);
  });

  test("formatUpdatedTime is fixed-width HH:MM:SS", () => {
    expect(formatUpdatedTime(undefined)).toBe("--:--:--");
    const stamp = new Date(2026, 0, 2, 3, 4, 5).getTime();
    expect(formatUpdatedTime(stamp)).toBe("03:04:05");
    expect(formatUpdatedTime(stamp)).toHaveLength(8);
  });

  test("selection stays anchored to a member across roster re-sorts", () => {
    const member = (sessionID: string) => ({ sessionID });
    const before = [member("ses_a"), member("ses_b"), member("ses_c")];
    // ses_a removed elsewhere: the DTO sorts the tombstone last.
    const after = [member("ses_b"), member("ses_c"), member("ses_a")];

    // No movement yet: first row (unchanged legacy behavior).
    expect(resolveSelectedIndex(before, undefined)).toBe(0);
    expect(resolveSelectedMember(before, undefined)?.sessionID).toBe("ses_a");

    // Anchored on ses_b at index 1 before the removal; a positional index
    // would silently land on ses_c afterwards, the anchor must not.
    expect(resolveSelectedIndex(before, "ses_b")).toBe(1);
    expect(resolveSelectedIndex(after, "ses_b")).toBe(0);
    expect(resolveSelectedMember(after, "ses_b")?.sessionID).toBe("ses_b");

    // Anchored member itself removed: still resolved (highlight follows the
    // tombstone), and the dialog's removed-status guard refuses actions.
    expect(resolveSelectedIndex(after, "ses_a")).toBe(2);
    expect(resolveSelectedMember(after, "ses_a")?.sessionID).toBe("ses_a");

    // Anchor gone from the payload (sliced out / team recreated): no guess.
    const shrunk = [member("ses_b"), member("ses_c")];
    expect(resolveSelectedIndex(shrunk, "ses_a")).toBe(-1);
    expect(resolveSelectedMember(shrunk, "ses_a")).toBeUndefined();

    expect(resolveSelectedIndex([], undefined)).toBe(-1);
    expect(resolveSelectedMember([], undefined)).toBeUndefined();
  });

  test("selection movement wraps and re-anchors from a missing anchor", () => {
    const member = (sessionID: string) => ({ sessionID });
    const roster = [member("ses_a"), member("ses_b"), member("ses_c")];

    expect(nextAnchoredSessionID(roster, undefined, 1)).toBe("ses_b");
    expect(nextAnchoredSessionID(roster, undefined, -1)).toBe("ses_c");
    expect(nextAnchoredSessionID(roster, "ses_c", 1)).toBe("ses_a");
    expect(nextAnchoredSessionID(roster, "ses_a", -1)).toBe("ses_c");
    // Missing anchor: down selects first, up selects last.
    expect(nextAnchoredSessionID(roster, "ses_gone", 1)).toBe("ses_a");
    expect(nextAnchoredSessionID(roster, "ses_gone", -1)).toBe("ses_c");
    expect(nextAnchoredSessionID([], undefined, 1)).toBeUndefined();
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

  test("registers no commands when the plugin is disabled via options", async () => {
    const layers: Array<() => { commands?: Array<{ id?: string }> }> = [];
    const ctx = {
      options: { enabled: false },
      keymap: {
        layer: (factory: () => unknown) => {
          layers.push(factory as never);
        },
      },
    };
    await tui.setup(ctx as any);
    expect(layers).toEqual([]);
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
