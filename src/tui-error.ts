/**
 * Error formatting for the TUI part. RPC failures in OpenCode 2.4.5 are plain
 * objects, not `Error` instances, so callers must read `message`/`type`.
 */
export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const record = error as { message?: unknown; type?: unknown };
    const message =
      typeof record.message === "string" ? record.message : undefined;
    const type = typeof record.type === "string" ? record.type : undefined;
    if (message && type) return `${type}: ${message}`;
    if (message) return message;
    if (type) return type;
    try {
      const serialized = JSON.stringify(error);
      if (serialized && serialized !== "{}") return serialized;
    } catch {
      // Fall through to the generic string conversion.
    }
  }
  return String(error);
}

export function looksUnavailable(message: string): boolean {
  // A bare "404" must not match digits inside identifiers (e.g. a session
  // ID such as "ses_404abc"): only explicit transport wording (HTTP,
  // HTTP/1.1, status, status code) or "404 not found" counts.
  return /rpc\.(method_not_found|unavailable)|method[_ ]not[_ ]found|not available|unknown rpc|\b(?:http(?:\/\d(?:\.\d)?)?|status(?:\s+code)?)\s*[:=]?\s*404\b|\b404\s+not\s+found\b/i.test(
    message,
  );
}
