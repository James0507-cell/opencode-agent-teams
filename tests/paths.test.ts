import { describe, expect, test } from "bun:test";
import { canonicalPath, samePath } from "../src/paths";

describe("canonicalPath", () => {
  test("normalizes equivalent spellings of the same path", () => {
    expect(canonicalPath("/project/lead/")).toBe("/project/lead");
    expect(canonicalPath("/project//lead")).toBe("/project/lead");
    expect(canonicalPath("/project/./lead")).toBe("/project/lead");
    expect(canonicalPath("/project/x/../lead")).toBe("/project/lead");
    expect(canonicalPath("\\project\\lead\\")).toBe("/project/lead");
    expect(canonicalPath("  /project/lead  ")).toBe("/project/lead");
    expect(canonicalPath("/")).toBe("/");
    expect(canonicalPath("relative/path/")).toBe("relative/path");
    expect(canonicalPath("../up")).toBe("../up");
    expect(canonicalPath("")).toBe(".");
  });

  test("samePath compares canonical forms", () => {
    expect(samePath("/worktrees/rev/", "/worktrees/rev")).toBe(true);
    expect(samePath("/worktrees/rev", "/worktrees/other")).toBe(false);
    expect(samePath("/a/b/../c", "/a/c")).toBe(true);
  });
});
