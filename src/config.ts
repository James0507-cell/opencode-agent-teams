import {
  TeamError,
  WAIT_TIMEOUT_MAX_MS,
  WAIT_TIMEOUT_MIN_MS,
  type Delivery,
  type TeamConfig,
} from "./types";

export const DEFAULT_CONFIG: TeamConfig = {
  enabled: true,
  maxMembers: 8,
  maxTasks: 256,
  maxMessageBytes: 64 * 1024,
  maxMessages: 200,
  maxMemberCostUsd: 0,
  defaultAgent: "general",
  defaultDelivery: "queue",
  waitTimeoutMs: 30_000,
  maxSeedContextChars: 20_000,
  wakeOnTaskReady: true,
};

function clampInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  let n: number;
  if (typeof value === "number") {
    n = value;
  } else if (typeof value === "string" && value.trim() !== "") {
    n = Number(value);
  } else {
    return fallback;
  }
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function clampNumber(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  let n: number;
  if (typeof value === "number") {
    n = value;
  } else if (typeof value === "string" && value.trim() !== "") {
    n = Number(value);
  } else {
    return fallback;
  }
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function stringOption(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function deliveryOption(value: unknown, fallback: Delivery): Delivery {
  return value === "steer" || value === "queue" ? value : fallback;
}

/**
 * Read plugin options from `opencode.json(c)`.
 *
 * Unknown keys are ignored so the plugin can grow without breaking existing
 * configurations. Invalid values fall back to safe defaults.
 */
export function readConfig(
  options: Readonly<Record<string, unknown>> | undefined,
): TeamConfig {
  const o = options ?? {};
  return {
    enabled: typeof o.enabled === "boolean" ? o.enabled : DEFAULT_CONFIG.enabled,
    maxMembers: clampInt(o.maxMembers, DEFAULT_CONFIG.maxMembers, 1, 32),
    maxTasks: clampInt(o.maxTasks, DEFAULT_CONFIG.maxTasks, 1, 1024),
    maxMessageBytes: clampInt(
      o.maxMessageBytes,
      DEFAULT_CONFIG.maxMessageBytes,
      1024,
      1024 * 1024,
    ),
    maxMessages: clampInt(
      o.maxMessages,
      DEFAULT_CONFIG.maxMessages,
      10,
      5_000,
    ),
    maxMemberCostUsd: clampNumber(
      o.maxMemberCostUsd,
      DEFAULT_CONFIG.maxMemberCostUsd,
      0,
      1_000_000,
    ),
    defaultAgent: stringOption(o.defaultAgent, DEFAULT_CONFIG.defaultAgent),
    defaultDelivery: deliveryOption(
      o.defaultDelivery,
      DEFAULT_CONFIG.defaultDelivery,
    ),
    waitTimeoutMs: clampInt(
      o.waitTimeoutMs,
      DEFAULT_CONFIG.waitTimeoutMs,
      WAIT_TIMEOUT_MIN_MS,
      WAIT_TIMEOUT_MAX_MS,
    ),
    maxSeedContextChars: clampInt(
      o.maxSeedContextChars,
      DEFAULT_CONFIG.maxSeedContextChars,
      1_000,
      100_000,
    ),
    wakeOnTaskReady:
      typeof o.wakeOnTaskReady === "boolean"
        ? o.wakeOnTaskReady
        : DEFAULT_CONFIG.wakeOnTaskReady,
  };
}

export function assertEnabled(config: TeamConfig): void {
  if (!config.enabled) {
    throw new TeamError(
      "TEAM_DISABLED",
      "Agent Teams is disabled for this OpenCode installation.",
    );
  }
}
