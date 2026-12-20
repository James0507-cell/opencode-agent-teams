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
  maxMemberTokens: 0,
  maxTeamCostUsd: 0,
  maxTeamTokens: 0,
  defaultAgent: "general",
  defaultDelivery: "queue",
  waitTimeoutMs: 30_000,
  maxSeedContextChars: 20_000,
  wakeOnTaskReady: true,
};

type Notify = (warning: string) => void;

function clampInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  field: string,
  notify?: Notify,
): number {
  if (value === undefined) return fallback;
  let n: number;
  let coerced = false;
  if (typeof value === "number") {
    n = value;
  } else if (typeof value === "string" && value.trim() !== "") {
    n = Number(value);
    coerced = true;
  } else {
    notify?.(`"${field}" has an invalid value; using default ${fallback}`);
    return fallback;
  }
  if (!Number.isFinite(n)) {
    notify?.(`"${field}" is not finite; using default ${fallback}`);
    return fallback;
  }
  const clamped = Math.min(max, Math.max(min, Math.floor(n)));
  if (clamped !== n) {
    notify?.(
      `"${field}" adjusted from ${value} to ${clamped} (allowed ${min}-${max})`,
    );
  } else if (coerced) {
    notify?.(`"${field}" coerced from string to ${clamped}`);
  }
  return clamped;
}

function clampNumber(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  field: string,
  notify?: Notify,
): number {
  if (value === undefined) return fallback;
  let n: number;
  let coerced = false;
  if (typeof value === "number") {
    n = value;
  } else if (typeof value === "string" && value.trim() !== "") {
    n = Number(value);
    coerced = true;
  } else {
    notify?.(`"${field}" has an invalid value; using default ${fallback}`);
    return fallback;
  }
  if (!Number.isFinite(n)) {
    notify?.(`"${field}" is not finite; using default ${fallback}`);
    return fallback;
  }
  const clamped = Math.min(max, Math.max(min, n));
  if (clamped !== n) {
    notify?.(
      `"${field}" adjusted from ${value} to ${clamped} (allowed ${min}-${max})`,
    );
  } else if (coerced) {
    notify?.(`"${field}" coerced from string to ${clamped}`);
  }
  return clamped;
}

function stringOption(
  value: unknown,
  fallback: string,
  field: string,
  notify?: Notify,
): string {
  if (value === undefined) return fallback;
  if (typeof value === "string" && value.trim()) return value.trim();
  notify?.(`"${field}" has an invalid value; using default "${fallback}"`);
  return fallback;
}

function deliveryOption(
  value: unknown,
  fallback: Delivery,
  notify?: Notify,
): Delivery {
  if (value === undefined) return fallback;
  if (value === "steer" || value === "queue") return value;
  notify?.(`"defaultDelivery" must be "steer" or "queue"; using "${fallback}"`);
  return fallback;
}

function booleanOption(
  value: unknown,
  fallback: boolean,
  field: string,
  notify?: Notify,
): boolean {
  if (value === undefined) return fallback;
  if (typeof value === "boolean") return value;
  notify?.(`"${field}" must be a boolean; using default ${fallback}`);
  return fallback;
}

const CONFIG_KEYS = new Set([
  "enabled",
  "maxMembers",
  "maxTasks",
  "maxMessageBytes",
  "maxMessages",
  "maxMemberCostUsd",
  "maxMemberTokens",
  "maxTeamCostUsd",
  "maxTeamTokens",
  "defaultAgent",
  "defaultDelivery",
  "waitTimeoutMs",
  "maxSeedContextChars",
  "wakeOnTaskReady",
]);

/**
 * Read plugin options from `opencode.json(c)`.
 *
 * Unknown keys are ignored so the plugin can grow without breaking existing
 * configurations. Invalid values fall back to safe defaults. When `notify`
 * is provided, every ignored unknown key, coercion, clamp, and invalid
 * value is reported once here (production wiring logs them at startup)
 * instead of silently changing behavior.
 */
export function readConfig(
  options: Readonly<Record<string, unknown>> | undefined,
  notify?: Notify,
): TeamConfig {
  const o = options ?? {};
  for (const key of Object.keys(o)) {
    if (!CONFIG_KEYS.has(key)) {
      notify?.(`unknown option "${key}" ignored`);
    }
  }
  return {
    enabled: booleanOption(o.enabled, DEFAULT_CONFIG.enabled, "enabled", notify),
    maxMembers: clampInt(o.maxMembers, DEFAULT_CONFIG.maxMembers, 1, 32, "maxMembers", notify),
    maxTasks: clampInt(o.maxTasks, DEFAULT_CONFIG.maxTasks, 1, 1024, "maxTasks", notify),
    maxMessageBytes: clampInt(
      o.maxMessageBytes,
      DEFAULT_CONFIG.maxMessageBytes,
      1024,
      1024 * 1024,
      "maxMessageBytes",
      notify,
    ),
    maxMessages: clampInt(
      o.maxMessages,
      DEFAULT_CONFIG.maxMessages,
      10,
      5_000,
      "maxMessages",
      notify,
    ),
    maxMemberCostUsd: clampNumber(
      o.maxMemberCostUsd,
      DEFAULT_CONFIG.maxMemberCostUsd,
      0,
      1_000_000,
      "maxMemberCostUsd",
      notify,
    ),
    maxMemberTokens: clampInt(
      o.maxMemberTokens,
      DEFAULT_CONFIG.maxMemberTokens,
      0,
      1_000_000_000_000,
      "maxMemberTokens",
      notify,
    ),
    maxTeamCostUsd: clampNumber(
      o.maxTeamCostUsd,
      DEFAULT_CONFIG.maxTeamCostUsd,
      0,
      1_000_000,
      "maxTeamCostUsd",
      notify,
    ),
    maxTeamTokens: clampInt(
      o.maxTeamTokens,
      DEFAULT_CONFIG.maxTeamTokens,
      0,
      1_000_000_000_000,
      "maxTeamTokens",
      notify,
    ),
    defaultAgent: stringOption(
      o.defaultAgent,
      DEFAULT_CONFIG.defaultAgent,
      "defaultAgent",
      notify,
    ),
    defaultDelivery: deliveryOption(
      o.defaultDelivery,
      DEFAULT_CONFIG.defaultDelivery,
      notify,
    ),
    waitTimeoutMs: clampInt(
      o.waitTimeoutMs,
      DEFAULT_CONFIG.waitTimeoutMs,
      WAIT_TIMEOUT_MIN_MS,
      WAIT_TIMEOUT_MAX_MS,
      "waitTimeoutMs",
      notify,
    ),
    maxSeedContextChars: clampInt(
      o.maxSeedContextChars,
      DEFAULT_CONFIG.maxSeedContextChars,
      1_000,
      100_000,
      "maxSeedContextChars",
      notify,
    ),
    wakeOnTaskReady: booleanOption(
      o.wakeOnTaskReady,
      DEFAULT_CONFIG.wakeOnTaskReady,
      "wakeOnTaskReady",
      notify,
    ),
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
