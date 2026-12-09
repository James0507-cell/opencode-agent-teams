/**
 * Portable RPC contract between the server plugin and the TUI part.
 *
 * The TUI cannot read plugin storage directly, so the server exposes one
 * read-only method. The contract uses Standard Schemas so both the server and
 * the Promise client can consume it without sharing an Effect runtime.
 */
import { Rpc } from "@opencode/plugin/rpc";
import { Schema } from "effect";
import { projectTeamState, type TeamState } from "./state";
import type { TeamStore } from "./store";
import type { TeamService } from "./service";

const MemberStatus = Schema.Literals([
  "starting",
  "running",
  "inactive",
  "failed",
  "removed",
]);

const TaskStatus = Schema.Literals([
  "pending",
  "in_progress",
  "completed",
  "deleted",
]);

const TeamStateMemberSchema = Schema.Struct({
  name: Schema.String,
  sessionID: Schema.String,
  agent: Schema.String,
  model: Schema.optionalKey(
    Schema.Struct({
      providerID: Schema.String,
      id: Schema.String,
      variant: Schema.optionalKey(Schema.String),
    }),
  ),
  status: MemberStatus,
  description: Schema.String,
  descriptionTruncated: Schema.optionalKey(Schema.Boolean),
  cost: Schema.optionalKey(Schema.Number),
  worktree: Schema.optionalKey(Schema.String),
  worktreeBranch: Schema.optionalKey(Schema.String),
  budgetExceeded: Schema.optionalKey(Schema.Boolean),
});

const TeamStateTaskSchema = Schema.Struct({
  id: Schema.String,
  generation: Schema.String,
  subject: Schema.String,
  subjectTruncated: Schema.optionalKey(Schema.Boolean),
  status: TaskStatus,
  owner: Schema.optionalKey(Schema.String),
  revision: Schema.Number,
  blockedByCount: Schema.Number,
  blockedBy: Schema.Array(Schema.String),
});

const TeamStateWarningSchema = Schema.Struct({
  taskA: Schema.String,
  taskB: Schema.String,
  scopes: Schema.Array(Schema.String),
  scopesTruncated: Schema.optionalKey(Schema.Boolean),
});

export const TeamStateSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  teamID: Schema.String,
  generation: Schema.String,
  title: Schema.String,
  updatedAt: Schema.Number,
  memberCount: Schema.Number,
  members: Schema.Array(TeamStateMemberSchema),
  tasks: Schema.Array(TeamStateTaskSchema),
  capacity: Schema.Struct({
    running: Schema.Number,
    occupied: Schema.optionalKey(Schema.Number),
    limit: Schema.Union([Schema.Number, Schema.Null]),
  }),
  taskCounts: Schema.Struct({
    total: Schema.Number,
    pending: Schema.Number,
    in_progress: Schema.Number,
    completed: Schema.Number,
  }),
  messageCounts: Schema.Struct({
    queued: Schema.Number,
    delivered: Schema.Number,
    failed: Schema.Number,
  }),
  warnings: Schema.Array(TeamStateWarningSchema),
  truncated: Schema.Struct({
    members: Schema.Boolean,
    tasks: Schema.Boolean,
    warnings: Schema.Boolean,
  }),
}).annotate({ identifier: "AgentTeams.TeamState" });

export const TeamStateInputSchema = Schema.Struct({
  teamID: Schema.String,
});

export const TeamStateOutputSchema = Schema.Struct({
  found: Schema.Boolean,
  state: Schema.optionalKey(TeamStateSchema),
});

export type TeamStateInput = typeof TeamStateInputSchema.Type;
export type TeamStateOutput = typeof TeamStateOutputSchema.Type;

const TeamMemberActionInputSchema = Schema.Struct({
  teamID: Schema.String,
  name: Schema.String,
  generation: Schema.String,
});

const TeamRemoveInputSchema = Schema.Struct({
  teamID: Schema.String,
  name: Schema.String,
  generation: Schema.String,
  deleteSession: Schema.optionalKey(Schema.Boolean),
  removeWorktree: Schema.optionalKey(Schema.Boolean),
});

const TeamDisbandInputSchema = Schema.Struct({
  teamID: Schema.String,
  generation: Schema.String,
  deleteSessions: Schema.optionalKey(Schema.Boolean),
  removeWorktrees: Schema.optionalKey(Schema.Boolean),
});

const TeamSendInputSchema = Schema.Struct({
  teamID: Schema.String,
  to: Schema.String,
  message: Schema.String,
});

const TeamActionOutputSchema = Schema.Struct({
  found: Schema.Boolean,
  state: Schema.optionalKey(TeamStateSchema),
  interrupted: Schema.optionalKey(Schema.Boolean),
  messageID: Schema.optionalKey(Schema.String),
  deletedSessions: Schema.optionalKey(Schema.Array(Schema.String)),
  errors: Schema.optionalKey(Schema.Array(Schema.String)),
});

export type TeamMemberActionInput = typeof TeamMemberActionInputSchema.Type;
export type TeamRemoveInput = typeof TeamRemoveInputSchema.Type;
export type TeamDisbandInput = typeof TeamDisbandInputSchema.Type;
export type TeamSendInput = typeof TeamSendInputSchema.Type;
export type TeamActionOutput = typeof TeamActionOutputSchema.Type;

/** Standard Schema form shared by the server, clients, and tests. */
export const TeamMemberActionStandard =
  Schema.toStandardSchemaV1(TeamMemberActionInputSchema);
export const TeamRemoveStandard =
  Schema.toStandardSchemaV1(TeamRemoveInputSchema);
export const TeamDisbandStandard =
  Schema.toStandardSchemaV1(TeamDisbandInputSchema);
export const TeamSendStandard = Schema.toStandardSchemaV1(TeamSendInputSchema);
export const TeamActionOutputStandard =
  Schema.toStandardSchemaV1(TeamActionOutputSchema);

/** Standard Schema form shared by the server, clients, and tests. */
export const TeamStateInputStandard =
  Schema.toStandardSchemaV1(TeamStateInputSchema);
/** Standard Schema form shared by the server, clients, and tests. */
export const TeamStateOutputStandard =
  Schema.toStandardSchemaV1(TeamStateOutputSchema);

/**
 * The server part's `state` method. `found: false` is a normal answer: reads
 * never create a team.
 */
export const TeamRpc = Rpc.define({
  id: "opencode.agent-teams",
  methods: {
    state: {
      input: TeamStateInputStandard,
      output: TeamStateOutputStandard,
    },
    interrupt: {
      input: TeamMemberActionStandard,
      output: TeamActionOutputStandard,
    },
    remove: {
      input: TeamRemoveStandard,
      output: TeamActionOutputStandard,
    },
    disband: {
      input: TeamDisbandStandard,
      output: TeamActionOutputStandard,
    },
    send: {
      input: TeamSendStandard,
      output: TeamActionOutputStandard,
    },
  },
  events: {},
});

/** Minimal read seam so tests can use `MemoryTeamStore`. */
export type TeamStateStore = Pick<TeamStore, "get">;

export interface TeamStateHandlerOptions {
  /** Config `maxMembers`, surfaced as `capacity.limit`. */
  maxMembers?: number;
  /** Config `maxMemberCostUsd`, used to compute `budgetExceeded` live. */
  maxMemberCostUsd?: number;
}

/**
 * Build the RPC handler separately from `ctx.rpc.register` so the read path
 * can be tested without booting an OpenCode server.
 */
export function createTeamStateHandler(
  store: TeamStateStore,
  options: TeamStateHandlerOptions = {},
): (input: TeamStateInput) => Promise<TeamStateOutput> {
  return async (input) => {
    const team = await store.get(input.teamID);
    if (!team) return { found: false };
    return {
      found: true,
      state: projectTeamState(team, {
        maxMembers: options.maxMembers,
        maxMemberCostUsd: options.maxMemberCostUsd,
      }),
    };
  };
}

export type TeamRpcService = Pick<
  TeamService,
  "interrupt" | "removeMember" | "disband" | "send"
>;

/**
 * Server-side handlers for the TUI controls. The TUI confirms destructive
 * actions, but these methods are still reachable by any client with server
 * access; they intentionally do not assert model-tool permissions.
 */
export function createTeamRpcHandlers(
  store: TeamStateStore,
  service: TeamRpcService,
  options: TeamStateHandlerOptions = {},
): {
  state: (input: TeamStateInput) => Promise<TeamStateOutput>;
  interrupt: (input: TeamMemberActionInput) => Promise<TeamActionOutput>;
  remove: (input: TeamRemoveInput) => Promise<TeamActionOutput>;
  disband: (input: TeamDisbandInput) => Promise<TeamActionOutput>;
  send: (input: TeamSendInput) => Promise<TeamActionOutput>;
} {
  const state = createTeamStateHandler(store, options);
  const current = (teamID: string) => state({ teamID });

  return {
    state,
    async interrupt(input) {
      const result = await service.interrupt(
        input.teamID,
        input.name,
        undefined,
        input.generation,
      );
      return {
        ...(await current(input.teamID)),
        interrupted: result.interrupted,
      };
    },
    async remove(input) {
      await service.removeMember(input.teamID, input.name, {
        generation: input.generation,
        ...(input.deleteSession !== undefined
          ? { deleteSession: input.deleteSession }
          : {}),
        ...(input.removeWorktree !== undefined
          ? { removeWorktree: input.removeWorktree }
          : {}),
      });
      return current(input.teamID);
    },
    async disband(input) {
      const result = await service.disband(input.teamID, {
        generation: input.generation,
        ...(input.deleteSessions !== undefined
          ? { deleteSessions: input.deleteSessions }
          : {}),
        ...(input.removeWorktrees !== undefined
          ? { removeWorktrees: input.removeWorktrees }
          : {}),
      });
      return {
        ...(await current(input.teamID)),
        deletedSessions: result.deletedSessions,
        errors: result.errors,
      };
    },
    async send(input) {
      const result = await service.send(input.teamID, {
        to: input.to,
        message: input.message,
      });
      return {
        ...(await current(input.teamID)),
        messageID: result.messageID,
      };
    },
  };
}
