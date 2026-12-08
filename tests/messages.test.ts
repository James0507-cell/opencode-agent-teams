import { describe, expect, test } from "bun:test";
import { pruneMessages } from "../src/messages";
import type { TeamMessage } from "../src/types";

function message(
  id: string,
  status: TeamMessage["status"],
  createdAt = Number(id.replace(/\D/g, "")),
): TeamMessage {
  return {
    id,
    from: { sessionID: "ses_a", name: "a" },
    to: { sessionID: "ses_b", name: "b" },
    text: id,
    status,
    createdAt,
    ...(status === "delivered" ? { deliveredAt: createdAt + 1 } : {}),
  };
}

describe("message retention", () => {
  test("does nothing while the history is under the cap", () => {
    const messages = [message("msg-1", "delivered"), message("msg-2", "failed")];
    expect(pruneMessages(messages, 5)).toEqual(messages);
  });

  test("keeps the newest terminal messages and drops the oldest", () => {
    const messages = [
      message("msg-1", "delivered"),
      message("msg-2", "failed"),
      message("msg-3", "delivered"),
      message("msg-4", "delivered"),
    ];
    expect(pruneMessages(messages, 2).map((item) => item.id)).toEqual([
      "msg-3",
      "msg-4",
    ]);
  });

  test("never drops a queued message, even when it uses the whole cap", () => {
    const messages = [
      message("msg-1", "delivered"),
      message("msg-2", "queued"),
      message("msg-3", "queued"),
      message("msg-4", "delivered"),
    ];
    expect(pruneMessages(messages, 2).map((item) => item.id)).toEqual([
      "msg-2",
      "msg-3",
    ]);
  });

  test("preserves the original order", () => {
    const messages = [
      message("msg-1", "failed"),
      message("msg-2", "queued"),
      message("msg-3", "delivered"),
    ];
    expect(pruneMessages(messages, 2).map((item) => item.id)).toEqual([
      "msg-2",
      "msg-3",
    ]);
  });
});
