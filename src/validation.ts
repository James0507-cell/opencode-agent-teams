import { TeamError, type ModelRef } from "./types";

function invalid(field: string, expected: string): never {
  throw new TeamError(
    "INVALID_ARGUMENT",
    `"${field}" must be ${expected}.`,
    { field },
  );
}

export function requireString(
  value: unknown,
  field: string,
  options: { maxLength?: number; allowEmpty?: boolean } = {},
): string {
  if (typeof value !== "string") invalid(field, "a string");
  if (!options.allowEmpty && value.length === 0) {
    invalid(field, "a non-empty string");
  }
  if (options.maxLength !== undefined && value.length > options.maxLength) {
    invalid(field, `at most ${options.maxLength} characters`);
  }
  return value;
}

export function optionalString(
  value: unknown,
  field: string,
  options: { maxLength?: number; allowEmpty?: boolean } = {},
): string | undefined {
  if (value === undefined || value === null) return undefined;
  return requireString(value, field, options);
}

export function requireStringArray(
  value: unknown,
  field: string,
  options: { maxItems?: number; maxItemLength?: number } = {},
): string[] {
  if (!Array.isArray(value)) invalid(field, "an array of strings");
  if (options.maxItems !== undefined && value.length > options.maxItems) {
    invalid(field, `at most ${options.maxItems} entries`);
  }
  return value.map((item, index) =>
    requireString(item, `${field}[${index}]`, {
      maxLength: options.maxItemLength,
    }),
  );
}

export function optionalStringArray(
  value: unknown,
  field: string,
  options: { maxItems?: number; maxItemLength?: number } = {},
): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  return requireStringArray(value, field, options);
}

export function requireInteger(
  value: unknown,
  field: string,
  options: { min?: number; max?: number } = {},
): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    invalid(field, "an integer");
  }
  if (options.min !== undefined && value < options.min) {
    invalid(field, `at least ${options.min}`);
  }
  if (options.max !== undefined && value > options.max) {
    invalid(field, `at most ${options.max}`);
  }
  return value;
}

export function optionalInteger(
  value: unknown,
  field: string,
  options: { min?: number; max?: number } = {},
): number | undefined {
  if (value === undefined || value === null) return undefined;
  return requireInteger(value, field, options);
}

export function requireEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  field: string,
): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    invalid(field, `one of ${allowed.join(", ")}`);
  }
  return value as T;
}

export function optionalEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  field: string,
): T | undefined {
  if (value === undefined || value === null) return undefined;
  return requireEnum(value, allowed, field);
}

export function optionalBoolean(
  value: unknown,
  field: string,
): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") invalid(field, "a boolean");
  return value;
}

export function optionalJsonObject(
  value: unknown,
  field: string,
  maxBytes = 20_000,
): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    invalid(field, "a JSON object");
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    invalid(field, "a JSON-serializable object");
  }
  if (new TextEncoder().encode(serialized).length > maxBytes) {
    invalid(field, `at most ${maxBytes} serialized bytes`);
  }
  return value as Record<string, unknown>;
}

/** Maximum serialized size of a completion `result` payload, in UTF-8 bytes. */
export const MAX_RESULT_PAYLOAD_BYTES = 64 * 1024;

/**
 * Validate a completion result payload: any JSON value, snapshotted through
 * a JSON round-trip so callers cannot mutate it afterwards, and bounded in
 * serialized size. `undefined` means absent; explicit null is present.
 */
export function optionalJsonValue(
  value: unknown,
  field: string,
  maxBytes = MAX_RESULT_PAYLOAD_BYTES,
): unknown {
  if (value === undefined) return undefined;
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    invalid(field, "a JSON-serializable value");
  }
  if (serialized === undefined) {
    invalid(field, "a JSON-serializable value");
  }
  if (new TextEncoder().encode(serialized!).length > maxBytes) {
    invalid(field, `at most ${maxBytes} serialized bytes`);
  }
  return JSON.parse(serialized!);
}

export function optionalModel(value: unknown): ModelRef | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    invalid("model", "an object with providerID and id");
  }
  const model = value as Record<string, unknown>;
  const variant = optionalString(model.variant, "model.variant", {
    maxLength: 64,
  });
  return {
    providerID: requireString(model.providerID, "model.providerID"),
    id: requireString(model.id, "model.id"),
    ...(variant ? { variant } : {}),
  };
}
