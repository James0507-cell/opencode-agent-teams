import { describe, expect, test } from "bun:test";
import {
  optionalJsonObject,
  optionalString,
  requireInteger,
} from "../src/validation";
import { TeamError } from "../src/types";

describe("validation helpers", () => {
  test("optionalJsonObject bounds UTF-8 bytes, not UTF-16 code units", () => {
    // Each emoji is 2 UTF-16 code units but 4 UTF-8 bytes: 6000 emoji are
    // ~12k code units (under a 20_000 char limit) but ~24k bytes (over).
    const overBytes = { v: "😀".repeat(6_000) };
    const serialized = JSON.stringify(overBytes)!;
    expect(serialized.length).toBeLessThan(20_000);
    expect(new TextEncoder().encode(serialized).length).toBeGreaterThan(20_000);
    expect(() => optionalJsonObject(overBytes, "resultSchema")).toThrow(
      TeamError,
    );

    const underBytes = { v: "😀".repeat(4_000) };
    expect(optionalJsonObject(underBytes, "resultSchema")).toEqual(underBytes);
  });

  test("optionalJsonObject rejects non-objects and unserializable values", () => {
    expect(optionalJsonObject(undefined, "x")).toBeUndefined();
    expect(optionalJsonObject(null, "x")).toBeUndefined();
    expect(() => optionalJsonObject([1, 2], "x")).toThrow(TeamError);
    expect(() => optionalJsonObject("text", "x")).toThrow(TeamError);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => optionalJsonObject(cyclic, "x")).toThrow(TeamError);
  });

  test("string and integer validators keep their documented units", () => {
    // maxLength for strings is characters (code units), by design.
    expect(optionalString("😀".repeat(3), "f", { maxLength: 6 })).toHaveLength(6);
    expect(() => requireInteger(0, "n", { min: 1 })).toThrow(TeamError);
    expect(requireInteger(5, "n", { min: 1, max: 10 })).toBe(5);
  });
});
