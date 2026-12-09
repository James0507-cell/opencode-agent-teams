import type { TeamMessage } from "./types";

/**
 * Bound terminal history without ever dropping an undelivered message.
 *
 * Queued messages are always retained, so effective retention is
 * max(queued count, maxMessages): a team with more queued mail than the
 * cap keeps all of it. Remaining slots are filled with the newest terminal
 * (`delivered`/`failed`) messages, so the retained history is the most
 * recent activity. The original order is preserved.
 */
export function pruneMessages(
  messages: readonly TeamMessage[],
  maxMessages: number,
): TeamMessage[] {
  if (maxMessages <= 0 || messages.length <= maxMessages) {
    return [...messages];
  }

  const keep = new Set<TeamMessage>();
  for (const message of messages) {
    if (message.status === "queued") keep.add(message);
  }

  let budget = Math.max(0, maxMessages - keep.size);
  for (let index = messages.length - 1; index >= 0 && budget > 0; index -= 1) {
    const message = messages[index]!;
    if (message.status === "queued") continue;
    keep.add(message);
    budget -= 1;
  }

  return messages.filter((message) => keep.has(message));
}
