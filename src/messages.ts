import type { TeamMessage } from "./types";

/**
 * Bound terminal history without ever dropping an undelivered message.
 *
 * Queued messages are always retained by this prune — the bound on queued
 * mail itself is enforced at send time (#30: `TeamService.send` refuses
 * with `MESSAGE_QUEUE_FULL` once a target holds `maxMessages` undelivered
 * messages), so in practice the retained total is at most `maxMessages`
 * per target's queue plus terminal history. Remaining slots are filled
 * with the newest terminal (`delivered`/`failed`) messages, so the
 * retained history is the most recent activity. Original order preserved.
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
