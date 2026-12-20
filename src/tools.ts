import type { TeamService } from "./service";
import {
  TeamError,
  WAIT_TIMEOUT_MAX_MS,
  WAIT_TIMEOUT_MIN_MS,
  type TeamConfig,
  type TeamSummary,
  type TeamTask,
} from "./types";
import { optionalBoolean, requireString } from "./validation";

export interface ToolContextLike {
  sessionID: string;
  agent: string;
  messageID: string;
  id: string;
  signal: AbortSignal;
}

export interface ToolEditorLike {
  add(tool: ToolDefinition): void;
}

export interface PermissionLike {
  assert(input: {
    sessionID: string;
    agent?: string;
    action: string;
    resources: string[];
    save?: string[];
    source?: { type: "tool"; messageID: string; id: string };
    metadata?: Record<string, unknown>;
  }): Promise<void>;
}

interface ToolResult {
  content: string;
  metadata?: Record<string, unknown>;
}

export interface ToolDefinition {
  name: string;
  description: string;
  input: Record<string, unknown>;
  execute: (input: any, context: ToolContextLike) => Promise<ToolResult>;
}

const MODEL_SCHEMA = {
  type: "object",
  properties: {
    providerID: { type: "string" },
    id: { type: "string" },
    variant: { type: "string" },
  },
  required: ["providerID", "id"],
  additionalProperties: false,
};

const SPAWN_INPUT: Record<string, unknown> = {
  type: "object",
  properties: {
    name: {
      type: "string",
      description:
        "Unique teammate name: 1-32 lower-case letters, digits, or hyphens, starting with a letter, not 'lead'.",
    },
    agent: {
      type: "string",
      description: "OpenCode agent ID with mode subagent or all. Defaults to the configured agent.",
    },
    task: {
      type: "string",
      description: "Complete assignment, including context, output, and completion criteria.",
    },
    description: {
      type: "string",
      description: "Short display description for the roster and task board.",
    },
    model: {
      ...MODEL_SCHEMA,
      description: "Optional model override for this teammate.",
    },
    result_schema: {
      type: "object",
      description:
        "Optional JSON Schema for the teammate's final result. A schema-bearing teammate must supply a matching `result` value when it completes a task; team_result returns the stored completion payload, or validates the last reply when no payload was stored.",
      additionalProperties: true,
    },
    worktree: {
      type: "boolean",
      description:
        "Start the teammate in a fresh isolated Git worktree instead of the lead's checkout. The worktree path is recorded and returned. Defaults to false; it is not merged or removed automatically.",
    },
    seed_context: {
      type: "boolean",
      description:
        "Prepend a truncated, text-only excerpt of the lead's recent conversation. Not a fork: tool calls, files, and reasoning are not copied. Defaults to false.",
    },
  },
  required: ["task"],
  additionalProperties: false,
};

const SEND_INPUT: Record<string, unknown> = {
  type: "object",
  properties: {
    to: {
      type: "string",
      description: "Teammate name, or 'lead' when a teammate messages the team lead.",
    },
    message: {
      type: "string",
      description: "Self-contained message. The receiver does not automatically see your context.",
    },
    delivery: {
      type: "string",
      enum: ["steer", "queue"],
      description:
        "steer delivers before the receiver's next model call; queue waits until it finishes current work.",
    },
    retry_id: {
      type: "string",
      description:
        "Resend a stored failed/queued message by ID instead of sending a new one: reuses the original message and stable prompt ID so host dedup collapses an accept-then-error first attempt. When set, to/message are ignored. Original sender or lead only.",
    },
  },
  required: [],
  additionalProperties: false,
};

const WAIT_INPUT: Record<string, unknown> = {
  type: "object",
  properties: {
    timeout_ms: {
      type: "integer",
      minimum: WAIT_TIMEOUT_MIN_MS,
      maximum: WAIT_TIMEOUT_MAX_MS,
      description: "How long to wait before returning timedOut. Defaults to the configured timeout.",
    },
    until: {
      type: "string",
      enum: ["any", "all_idle", "member_idle", "task_completed", "all_tasks_completed"],
      description:
        "Condition that ends the wait. 'any' (default) returns on the next team activity (satisfied means signaled); the others loop internally until the condition holds or the timeout passes, returning satisfied=true only when it held (timedOut always means satisfied=false). member_idle: that member is inactive (failed/removed do not count). all_idle: every non-removed member inactive (failed blocks; empty roster never satisfies, tombstone-only does). task_completed: that task is completed (deleted does not count). all_tasks_completed: at least one visible task and all completed.",
    },
    member: {
      type: "string",
      description: "Teammate name for until='member_idle'.",
    },
    task_id: {
      type: "string",
      description: "Task ID for until='task_completed'.",
    },
  },
  additionalProperties: false,
};

const MESSAGE_LIST_INPUT: Record<string, unknown> = {
  type: "object",
  properties: {
    id: {
      type: "string",
      description:
        "Read one stored message by ID, including its full text. Use after listing queued or failed messages.",
    },
    status: {
      type: "string",
      enum: ["queued", "delivered", "failed"],
      description: "Filter by delivery status.",
    },
    limit: {
      type: "integer",
      minimum: 1,
      maximum: 100,
      description: "Maximum recent messages to return. Defaults to 20.",
    },
  },
  additionalProperties: false,
};

const INTERRUPT_INPUT: Record<string, unknown> = {
  type: "object",
  properties: {
    to: {
      type: "string",
      description: "Teammate name to interrupt. Lead-only.",
    },
    generation: {
      type: "string",
      description: "The team generation from team_list. Stale generations are rejected.",
    },
  },
  required: ["to", "generation"],
  additionalProperties: false,
};

const REMOVE_INPUT: Record<string, unknown> = {
  type: "object",
  properties: {
    name: {
      type: "string",
      description: "Teammate name to remove from the roster. Lead-only.",
    },
    generation: {
      type: "string",
      description: "The team generation from team_list. Stale generations are rejected.",
    },
    delete_session: {
      type: "boolean",
      description:
        "Also delete the child session (destructive). Defaults to false, leaving the session and its transcript intact.",
    },
    remove_worktree: {
      type: "boolean",
      description:
        "Also remove the member's recorded Git worktree. Defaults to false, preserving uncommitted work.",
    },
  },
  required: ["name", "generation"],
  additionalProperties: false,
};

const DISBAND_INPUT: Record<string, unknown> = {
  type: "object",
  properties: {
    generation: {
      type: "string",
      description: "The team generation from team_list. Stale generations are rejected.",
    },
    delete_sessions: {
      type: "boolean",
      description:
        "Also delete every teammate child session (destructive). Defaults to false, leaving sessions and transcripts intact.",
    },
    remove_worktrees: {
      type: "boolean",
      description:
        "Also remove every recorded teammate Git worktree. Defaults to false, preserving uncommitted work; failures are reported.",
    },
  },
  required: ["generation"],
  additionalProperties: false,
};

const RESULT_INPUT: Record<string, unknown> = {
  type: "object",
  properties: {
    name: {
      type: "string",
      description: "Teammate name whose last assistant reply should be read.",
    },
  },
  required: ["name"],
  additionalProperties: false,
};

const TASK_CREATE_INPUT: Record<string, unknown> = {  type: "object",
  properties: {
    subject: { type: "string", description: "Short task title." },
    description: {
      type: "string",
      description: "Details, expected result, and completion criteria.",
    },
    blocked_by: {
      type: "array",
      items: { type: "string" },
      description: "Task IDs that must be completed before this task can be claimed.",
    },
    write_scopes: {
      type: "array",
      items: { type: "string" },
      description:
        "Workspace-relative path prefixes this task expects to modify. Advisory only.",
    },
    owner: {
      type: "string",
      description:
        "Initial owner: a teammate name or 'lead'. The task starts pending; the owner is woken when it becomes ready and must claim it once dependencies complete. Assigning someone else is lead-only.",
    },
  },
  required: ["subject"],
  additionalProperties: false,
};

const TASK_LIST_INPUT: Record<string, unknown> = {
  type: "object",
  properties: {
    status: {
      type: "string",
      enum: ["pending", "in_progress", "completed"],
      description: "Filter by task status.",
    },
    owner: {
      type: "string",
      description: "Filter by owner name, or 'lead'.",
    },
  },
  additionalProperties: false,
};

const TASK_GET_INPUT: Record<string, unknown> = {  type: "object",
  properties: {
    id: { type: "string", description: "Task ID such as task-1." },
  },
  required: ["id"],
  additionalProperties: false,
};

const TASK_UPDATE_INPUT: Record<string, unknown> = {
  type: "object",
  properties: {
    id: { type: "string", description: "Task ID such as task-1." },
    generation: {
      type: "string",
      description:
        "The task's team generation, returned by team_task_get or team_task_list. Stale generations are rejected.",
    },
    revision: {
      type: "integer",
      minimum: 1,
      description: "The revision you read. Stale revisions are rejected.",
    },
    action: {
      type: "string",
      enum: [
        "claim",
        "complete",
        "release",
        "reopen",
        "edit",
        "reassign",
        "delete",
      ],
      description: "The transition to apply.",
    },
    subject: { type: "string" },
    description: { type: "string" },
    blocked_by: { type: "array", items: { type: "string" } },
    write_scopes: { type: "array", items: { type: "string" } },
    owner: {
      type: "string",
      description: "Target owner for reassign: a teammate name or 'lead'.",
    },
    result: {
      description:
        "Structured result for action 'complete' only: any JSON value (not a JSON string) matching the completing member's result_schema. Required when a schema-bearing member completes its own task; validated and stored as that member's result. Omit for other actions and for lead-override completions without a payload.",
    },
  },
  required: ["id", "generation", "revision", "action"],
  additionalProperties: false,
};

/**
 * Compact team view returned by mutation tools. The changed entity is already
 * in the result, so mutations return only identity/generation, counts, and
 * write-scope warnings (the actor causing an overlap must see it); the full
 * roster stays available from `team_list` and `team_wait`. This keeps
 * per-operation payloads O(change), not O(team).
 */
function briefTeam(summary: TeamSummary) {
  return {
    teamID: summary.teamID,
    generation: summary.generation,
    capacity: summary.capacity,
    tasks: summary.tasks,
    messages: summary.messages,
    warnings: summary.warnings,
  };
}

function ok(value: unknown): ToolResult {
  return {
    content: JSON.stringify(value),
    metadata: { ok: true },
  };
}

const LIST_DESCRIPTION_LIMIT = 240;

/**
 * Task descriptions can be long, so lists truncate them (flagged). Dependency
 * and write-scope arrays are returned in full: list output must be safe to
 * feed back into edits without silently dropping entries.
 */
function briefTask(
  task: TeamTask,
): TeamTask & { descriptionTruncated?: true } {
  const description =
    task.description.length <= LIST_DESCRIPTION_LIMIT
      ? task.description
      : `${task.description.slice(0, LIST_DESCRIPTION_LIMIT - 3)}...`;
  return {
    ...task,
    description,
    ...(description.length !== task.description.length ||
    task.description.length > LIST_DESCRIPTION_LIMIT
      ? { descriptionTruncated: true as const }
      : {}),
  };
}

function fail(error: TeamError): ToolResult {
  return {
    content: JSON.stringify({
      ok: false,
      error: {
        code: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      },
    }),
    metadata: { ok: false, code: error.code },
  };
}

async function guarded(work: () => Promise<unknown>): Promise<ToolResult> {
  try {
    return ok(await work());
  } catch (error) {
    if (error instanceof TeamError) return fail(error);
    // Unexpected (non-domain) failures still get the structured envelope.
    console.error("[agent-teams] unexpected tool error", error);
    return fail(
      new TeamError("INTERNAL", "Unexpected internal error while running the tool.", {
        cause: String(error),
      }),
    );
  }
}

/**
 * Permission asserts deliberately run OUTSIDE `guarded`: the host treats
 * permission rejections as step-ending errors that must propagate, not
 * as tool-result envelopes (see SECURITY.md). Domain failures inside
 * `guarded` become structured `{code, message, details}` results.
 */
async function assertPermission(
  permission: PermissionLike,
  context: ToolContextLike,
  action: string,
  resources: string[],
  metadata?: Record<string, unknown>,
): Promise<void> {
  await permission.assert({
    sessionID: context.sessionID,
    agent: context.agent,
    action,
    resources,
    save: resources,
    source: { type: "tool", messageID: context.messageID, id: context.id },
    ...(metadata ? { metadata } : {}),
  });
}

export function registerTeamTools(
  editor: ToolEditorLike,
  service: TeamService,
  config: TeamConfig,
  permission: PermissionLike,
): void {
  editor.add({
    name: "team_spawn",
    description:
      "Start a named teammate in a child session. The teammate has its own context and can use team tools. Lead-only. Use this when work genuinely benefits from a named role with follow-up turns; use the native subagent tool for a one-shot delegation. Prefer the smallest team that fits (usually 2-3) and split work by context boundary, keeping a feature and its tests with one teammate. Set worktree: true to run the teammate in an isolated Git worktree. Set seed_context to prepend a text-only excerpt of the lead's recent conversation (not a fork).",
    input: SPAWN_INPUT,
    execute: async (input, context) => {
      const requestedAgent =
        typeof input.agent === "string" ? input.agent.trim() : undefined;
      await assertPermission(
        permission,
        context,
        "subagent",
        [requestedAgent || config.defaultAgent],
      );
      return guarded(async () => {
        const result = await service.spawn(context.sessionID, {
          name: input.name,
          agent: requestedAgent,
          task: input.task,
          description: input.description,
          model: input.model,
          resultSchema: input.result_schema,
          worktree: input.worktree,
          seedContext: input.seed_context,
        }, context.signal);
        return {
          ok: true,
          member: result.member,
          team: briefTeam(result.summary),
        };
      });
    },
  });

  editor.add({
    name: "team_list",
    description:
      "Show the team roster, member status, task counts, message counts, and write-scope warnings. Safe to call from the lead or any teammate. Single server process; members share one checkout unless they were spawned in an isolated worktree, whose path is shown per member. Write scopes are advisory.",
    input: { type: "object", properties: {}, additionalProperties: false },
    execute: async (_input, context) =>
      guarded(async () => ({ ok: true, team: await service.list(context.sessionID) })),
  });

  editor.add({
    name: "team_send",
    description:
      "Send a durable message to the lead or another teammate. A running target receives steer/queue input; an idle target is resumed. 'Delivered' means the host accepted it into the target inbox, not that it was read or acted on. If delivery fails ambiguously (the host may have accepted it), retry with retry_id=<messageID> to reuse the same stable prompt ID instead of sending a fresh duplicate. Returns after inbox acceptance, not a reply.",
    input: SEND_INPUT,
    execute: async (input, context) => {
      await assertPermission(permission, context, "team", ["send"], {
        target: input.to,
        ...(input.retry_id ? { retryID: input.retry_id } : {}),
      });
      return guarded(async () => {
        if (typeof input.retry_id === "string" && input.retry_id) {
          const result = await service.resendMessage(
            context.sessionID,
            input.retry_id,
            { delivery: input.delivery, signal: context.signal },
          );
          return {
            ok: true,
            messageID: result.messageID,
            to: result.to,
            team: briefTeam(result.summary),
            retried: true,
          };
        }
        const result = await service.send(context.sessionID, {
          to: input.to,
          message: input.message,
          delivery: input.delivery,
        }, context.signal);
        return {
          ok: true,
          messageID: result.messageID,
          to: result.to,
          team: briefTeam(result.summary),
        };
      });
    },
  });

  editor.add({
    name: "team_wait",
    description:
      "Wait for team activity or for a condition. Default 'any' returns on the next event (member status change, message, or task mutation; satisfied means signaled); use until='member_idle'|'all_idle'|'task_completed'|'all_tasks_completed' to block inside this one call until that exact condition holds (member_idle=all inactive only, failed/removed do not count; all_idle=every non-removed member inactive, failed blocks, empty roster never satisfies; task_completed=completed only, deleted does not count; all_tasks_completed=non-empty board, all completed). Event-driven; do not poll. Returns a fresh team summary with timedOut/aborted/satisfied (timedOut always means satisfied=false). On a predicate timeout do not just wait again: call team_task_list to find the incomplete task and its owner (in-progress tasks carry ownerStatus and stale:true when the owner is not running/starting; a deliverable may be written while its task was never marked complete, often with the owner already idle), then nudge the owner with team_send to complete it, complete/reassign it yourself as lead, or synthesize the result from the produced artifacts.",
    input: WAIT_INPUT,
    execute: async (input, context) =>
      guarded(async () => {
        const result = await service.wait(
          context.sessionID,
          {
            // Passed through raw so service.wait's optionalInteger rejects
            // wrong types with INVALID_ARGUMENT instead of silently falling
            // back to the configured default timeout.
            timeoutMs: input.timeout_ms,
            until: input.until,
            member: input.member,
            taskId: input.task_id,
          },
          context.signal,
        );
        return {
          ok: true,
          timedOut: result.timedOut,
          aborted: result.aborted,
          satisfied: result.satisfied ?? false,
          team: result.team,
        };
      }),
  });

  editor.add({
    name: "team_message_list",
    description:
      "List recent stored messages, optionally filtered by status, or read one message's full text by ID. Message history is bounded by the plugin's retention setting (queued messages are retained). To retry a failed/queued message, call team_send with retry_id=<id>: it reuses the same stable prompt ID so an accepted-then-errored original is deduped by the host. A fresh team_send with the same text creates a new message and may duplicate the original.",
    input: MESSAGE_LIST_INPUT,
    execute: async (input, context) =>
      guarded(async () => {
        const result = await service.listMessages(context.sessionID, {
          id: input.id,
          status: input.status,
          limit: input.limit,
        });
        return { ok: true, ...result };
      }),
  });

  editor.add({
    name: "team_result",
    description:
      "Read a teammate's result: the structured payload stored from its task completion when present (validated, with source 'completion_payload'), otherwise its last assistant reply (parsed/validated against its result_schema when set). Read-only.",
    input: RESULT_INPUT,
    execute: async (input, context) =>
      guarded(async () => {
        const result = await service.getResult(
          context.sessionID,
          input.name,
          context.signal,
        );
        return { ok: true, ...result };
      }),
  });

  editor.add({
    name: "team_interrupt",
    description:
      "Interrupt a teammate's current turn. Lead-only. Queued messages stay parked; an already-admitted inbox item may still run. Use team_remove with delete_session for a hard stop. The teammate remains available for follow-ups.",
    input: INTERRUPT_INPUT,
    execute: async (input, context) => {
      await assertPermission(permission, context, "team", ["interrupt"], {
        target: input.to,
        generation: input.generation,
      });
      return guarded(async () => {
        const generation = requireString(input.generation, "generation", {
          maxLength: 64,
        });
        const result = await service.interrupt(
          context.sessionID,
          input.to,
          context.signal,
          generation,
        );
        return {
          ok: true,
          member: result.member,
          interrupted: result.interrupted,
          team: briefTeam(result.summary),
        };
      });
    },
  });

  editor.add({
    name: "team_remove",
    description:
      "Remove a teammate from the roster. Lead-only. Interrupts an active turn, releases its in-progress tasks, and fails queued messages addressed to it. The child session and worktree remain unless delete_session or remove_worktree is true.",
    input: REMOVE_INPUT,
    execute: async (input, context) => {
      await assertPermission(permission, context, "team", ["remove"], {
        name: input.name,
        deleteSession: input.delete_session === true,
        removeWorktree: input.remove_worktree === true,
        generation: input.generation,
      });
      return guarded(async () => {
        const generation = requireString(input.generation, "generation", {
          maxLength: 64,
        });
        const deleteSession =
          optionalBoolean(input.delete_session, "delete_session") ?? false;
        const removeWorktree =
          optionalBoolean(input.remove_worktree, "remove_worktree") ?? false;
        const result = await service.removeMember(context.sessionID, input.name, {
          signal: context.signal,
          deleteSession,
          removeWorktree,
          generation,
        });
        const { summary, ...rest } = result;
        return { ok: true, ...rest, summary: briefTeam(summary) };
      });
    },
  });

  editor.add({
    name: "team_disband",
    description:
      "Disband the team. Lead-only. Attempts to interrupt every non-removed member and deletes the shared roster, tasks, and messages. Child sessions and worktrees remain unless delete_sessions or remove_worktrees is true.",
    input: DISBAND_INPUT,
    execute: async (input, context) => {
      await assertPermission(permission, context, "team", ["disband"], {
        deleteSessions: input.delete_sessions === true,
        removeWorktrees: input.remove_worktrees === true,
        generation: input.generation,
      });
      return guarded(async () => {
        const generation = requireString(input.generation, "generation", {
          maxLength: 64,
        });
        const deleteSessions =
          optionalBoolean(input.delete_sessions, "delete_sessions") ?? false;
        const removeWorktrees =
          optionalBoolean(input.remove_worktrees, "remove_worktrees") ?? false;
        const result = await service.disband(context.sessionID, {
          signal: context.signal,
          deleteSessions,
          removeWorktrees,
          generation,
        });
        return { ok: true, ...result };
      });
    },
  });

  editor.add({
    name: "team_task_create",
    description:
      "Create a shared task on the team board. Any member can create tasks; dependencies must be completed before a task can be claimed. Optionally pre-assign an owner (lead-only for other members); a ready owned task wakes its owner, a blocked one wakes on unblock.",
    input: TASK_CREATE_INPUT,
    execute: async (input, context) => {
      await assertPermission(permission, context, "team", ["task:create"]);
      return guarded(async () => {
        const result = await service.createTask(context.sessionID, {
          subject: input.subject,
          description: input.description,
          blockedBy: input.blocked_by,
          writeScopes: input.write_scopes,
          owner: input.owner,
        });
        return {
          ok: true,
          task: result.task,
          team: briefTeam(result.summary),
          ...(result.notified ? { notified: result.notified } : {}),
        };
      });
    },
  });

  editor.add({
    name: "team_task_list",
    description:
      "List shared tasks, optionally filtered by status or owner. Descriptions are truncated for long tasks; use team_task_get for the full text. Each task carries read-time liveness fields: ownerStatus (the owner's roster status) and stale:true when the task is in_progress but its owner is not running/starting (inactive, failed, or missing) — nudge, complete, or reassign instead of waiting blindly. claimedAt records when the task entered in_progress. Also returns advisory write-scope overlap warnings.",
    input: TASK_LIST_INPUT,
    execute: async (input, context) =>
      guarded(async () => {
        const result = await service.listTasks(context.sessionID, {
          status: input.status,
          owner: input.owner,
        });
        return {
          ok: true,
          tasks: result.tasks.map(briefTask),
          warnings: result.warnings,
        };
      }),
  });

  editor.add({
    name: "team_task_get",
    description:
      "Read one shared task by ID, including its generation, revision, owner, claimedAt, ownerStatus/stale liveness fields, dependencies, and write scopes.",
    input: TASK_GET_INPUT,
    execute: async (input, context) =>
      guarded(async () => {
        const result = await service.getTask(context.sessionID, input.id);
        return { ok: true, ...result };
      }),
  });

  editor.add({
    name: "team_task_update",
    description:
      "Apply a compare-and-set task transition. Read the task first and pass its current generation and revision. Claim, complete, release, reopen, edit, reassign, or delete. To complete a task as a schema-bearing teammate, pass the structured result in `result` on the same call; it is validated against your result_schema and stored for team_result.",
    input: TASK_UPDATE_INPUT,
    execute: async (input, context) => {
      const resource = input.action === "delete" ? "task:delete" : "task:update";
      await assertPermission(permission, context, "team", [resource], {
        taskID: input.id,
        action: input.action,
      });
      return guarded(async () => {
        const generation = requireString(input.generation, "generation", {
          maxLength: 64,
        });
        const result = await service.updateTask(context.sessionID, {
          id: input.id,
          generation,
          revision: input.revision,
          action: input.action,
          subject: input.subject,
          description: input.description,
          blockedBy: input.blocked_by,
          writeScopes: input.write_scopes,
          owner: input.owner,
          result: input.result,
        });
        return {
          ok: true,
          task: result.task,
          team: briefTeam(result.summary),
          ...(result.notified ? { notified: result.notified } : {}),
        };
      });
    },
  });
}
