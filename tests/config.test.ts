import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG, assertEnabled, readConfig } from "../src/config";
import { TeamError, type TeamConfig } from "../src/types";

describe("configuration", () => {
  test("exposes documented defaults", () => {
    const config = readConfig(undefined);
    expect(config).toEqual(DEFAULT_CONFIG);
  });

  test("accepts boolean enabled and ignores invalid types", () => {
    expect(readConfig({ enabled: false }).enabled).toBe(false);
    expect(readConfig({ enabled: true }).enabled).toBe(true);
    expect(readConfig({ enabled: "false" }).enabled).toBe(true);
  });

  test("accepts boolean wakeOnTaskReady and ignores invalid types", () => {
    expect(readConfig({ wakeOnTaskReady: false }).wakeOnTaskReady).toBe(false);
    expect(readConfig({ wakeOnTaskReady: true }).wakeOnTaskReady).toBe(true);
    expect(readConfig({ wakeOnTaskReady: "true" }).wakeOnTaskReady).toBe(
      DEFAULT_CONFIG.wakeOnTaskReady,
    );
  });

  test("clamps numeric options into safe ranges", () => {
    const low = readConfig({
      maxMembers: 0,
      maxTasks: 0,
      maxMessages: 0,
      maxMessageBytes: 0,
      waitTimeoutMs: 0,
      maxMemberCostUsd: -5,
      maxSeedContextChars: 0,
    });
    expect(low.maxMembers).toBe(1);
    expect(low.maxTasks).toBe(1);
    expect(low.maxMessages).toBe(10);
    expect(low.maxMessageBytes).toBe(1024);
    expect(low.waitTimeoutMs).toBe(1000);
    expect(low.maxMemberCostUsd).toBe(0);
    expect(low.maxSeedContextChars).toBe(1000);

    const high = readConfig({
      maxMembers: 1000,
      maxTasks: 100_000,
      maxMessages: 100_000,
      maxMessageBytes: 10_000_000,
      waitTimeoutMs: 10_000_000,
      maxMemberCostUsd: 10_000_000,
      maxSeedContextChars: 10_000_000,
    });
    expect(high.maxMembers).toBe(32);
    expect(high.maxTasks).toBe(1024);
    expect(high.maxMessages).toBe(5000);
    expect(high.maxMessageBytes).toBe(1024 * 1024);
    expect(high.waitTimeoutMs).toBe(300_000);
    expect(high.maxMemberCostUsd).toBe(1_000_000);
    expect(high.maxSeedContextChars).toBe(100_000);
  });

  test("clamps team and token budget options and keeps 0 as disabled", () => {
    const low = readConfig({
      maxMemberTokens: -1,
      maxTeamCostUsd: -2,
      maxTeamTokens: -3,
    });
    expect(low.maxMemberTokens).toBe(0);
    expect(low.maxTeamCostUsd).toBe(0);
    expect(low.maxTeamTokens).toBe(0);

    const high = readConfig({
      maxMemberTokens: 9e15,
      maxTeamCostUsd: 9e9,
      maxTeamTokens: 9e15,
    });
    expect(high.maxMemberTokens).toBe(1_000_000_000_000);
    expect(high.maxTeamCostUsd).toBe(1_000_000);
    expect(high.maxTeamTokens).toBe(1_000_000_000_000);

    const rounded = readConfig({
      maxMemberTokens: 1234.9 as unknown as number,
      maxTeamTokens: "1500" as unknown as number,
    });
    expect(rounded.maxMemberTokens).toBe(1234);
    expect(rounded.maxTeamTokens).toBe(1500);
  });

  test("falls back on non-numeric and empty values", () => {
    const config = readConfig({
      maxMembers: "not a number",
      maxTasks: Number.NaN,
      maxMessages: Number.POSITIVE_INFINITY,
      maxMessageBytes: {},
      waitTimeoutMs: null,
      maxSeedContextChars: {},
      defaultAgent: "  ",
      defaultDelivery: "steer",
    });
    expect(config.maxMembers).toBe(DEFAULT_CONFIG.maxMembers);
    expect(config.maxTasks).toBe(DEFAULT_CONFIG.maxTasks);
    expect(config.maxMessages).toBe(DEFAULT_CONFIG.maxMessages);
    expect(config.maxMessageBytes).toBe(DEFAULT_CONFIG.maxMessageBytes);
    expect(config.waitTimeoutMs).toBe(DEFAULT_CONFIG.waitTimeoutMs);
    expect(config.maxMemberCostUsd).toBe(DEFAULT_CONFIG.maxMemberCostUsd);
    expect(config.maxSeedContextChars).toBe(
      DEFAULT_CONFIG.maxSeedContextChars,
    );
    expect(config.defaultAgent).toBe(DEFAULT_CONFIG.defaultAgent);
    expect(config.defaultDelivery).toBe("steer");
  });

  test("reports unknown keys, coercions, clamps, and invalid values once each", () => {
    const warnings: string[] = [];
    const config = readConfig(
      {
        typoKey: 1,
        maxMembers: 99999,
        waitTimeoutMs: "soon",
        maxTasks: "12",
        enabled: "yes" as unknown,
        defaultDelivery: "pigeon" as unknown,
      },
      (warning) => warnings.push(warning),
    );
    expect(config.maxMembers).toBe(32);
    expect(config.waitTimeoutMs).toBe(DEFAULT_CONFIG.waitTimeoutMs);
    expect(config.maxTasks).toBe(12);
    expect(config.enabled).toBe(true);
    expect(config.defaultDelivery).toBe(DEFAULT_CONFIG.defaultDelivery);
    expect(warnings).toEqual([
      'unknown option "typoKey" ignored',
      '"enabled" must be a boolean; using default true',
      '"maxMembers" adjusted from 99999 to 32 (allowed 1-32)',
      '"maxTasks" coerced from string to 12',
      '"defaultDelivery" must be "steer" or "queue"; using "queue"',
      '"waitTimeoutMs" is not finite; using default 30000',
    ]);

    // Clean options produce no warnings.
    const clean: string[] = [];
    readConfig({ maxMembers: 4, enabled: true }, (w) => clean.push(w));
    expect(clean).toEqual([]);
  });

  test("assertEnabled rejects a disabled configuration", () => {
    expect(() =>
      assertEnabled({ ...DEFAULT_CONFIG, enabled: false } as TeamConfig),
    ).toThrow(TeamError);
    expect(() => assertEnabled(DEFAULT_CONFIG)).not.toThrow();
  });
});
