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
});
