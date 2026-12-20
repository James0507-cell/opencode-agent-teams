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
import type { PermissionLike } from "./tools";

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
  claimedAt: Schema.optionalKey(Schema.Number),
  ownerStatus: Schema.optionalKey(MemberStatus),
  stale: Schema.optionalKey(Schema.Boolean),
  blockedByCount: Schema.Number,
  blockedBy: Schema.Array(Schema.String),
});

const TeamStateBudgetSchema = Schema.Struct({
  cost: Schema.Number,
  tokens: Schema.Number,
  maxCostUsd: Schema.Union([Schema.Number, Schema.Null]),
  maxTokens: Schema.Union([Schema.Number, Schema.Null]),
  exceeded: Schema.Boolean,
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
  budget: Schema.optionalKey(TeamStateBudgetSchema),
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
  worktreeRemoved: Schema.optionalKey(Schema.String),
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
  /** Config `maxMemberTokens`, used to compute `budgetExceeded` live. */
  maxMemberTokens?: number;
  /** Config `maxTeamCostUsd`, surfaced as `budget.maxCostUsd`/`exceeded`. */
  maxTeamCostUsd?: number;
  /** Config `maxTeamTokens`, surfaced as `budget.maxTokens`/`exceeded`. */
  maxTeamTokens?: number;
  /**
   * When provided, destructive RPC actions assert the same `team`
   * permissions as the model tools (session = teamID/lead session).
   * The RPC host exposes no caller identity, so this gates by configured
   * policy for the lead session — it is not caller authentication (see
   * the trust-model note on `createTeamRpcHandlers`).
   */
  permission?: PermissionLike;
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
        maxMemberTokens: options.maxMemberTokens,
        maxTeamCostUsd: options.maxTeamCostUsd,
        maxTeamTokens: options.maxTeamTokens,
      }),
    };
  };
}

export type TeamRpcService = Pick<
  TeamService,
  "interrupt" | "removeMember" | "disband" | "send"
>;

/**
 * The slice of the RPC call context the control handlers need. The host
 * passes `{ signal, error }` as the handler's second argument; `signal`
 * must be forwarded to the service so an aborted RPC call stops cleanup
 * and leaves the team record retryable.
 */
export interface TeamRpcCallContext {
  readonly signal?: AbortSignal;
}

/**
 * Server-side handlers for the TUI controls.
 *
 * Trust model: the RPC host exposes no caller identity (handlers receive
 * only a signal), and `teamID` IS the lead session ID, which summaries
 * broadcast. When a permission handler is injected (production wiring
 * passes `ctx.permission`), destructive actions assert the same `team`
 * resources as the model tools against the lead session — configured
 * deny/ask policies then gate RPC exactly like tools. Under the default
 * allow policy this adds no protection: anyone with server RPC access
 * who knows the teamID can act as lead. `team.state` reads stay
 * assert-free, like read-only tools.
 */
export function createTeamRpcHandlers(
  store: TeamStateStore,
  service: TeamRpcService,
  options: TeamStateHandlerOptions = {},
): {
  state: (input: TeamStateInput) => Promise<TeamStateOutput>;
  interrupt: (
    input: TeamMemberActionInput,
    context?: TeamRpcCallContext,
  ) => Promise<TeamActionOutput>;
  remove: (
    input: TeamRemoveInput,
    context?: TeamRpcCallContext,
  ) => Promise<TeamActionOutput>;
  disband: (
    input: TeamDisbandInput,
    context?: TeamRpcCallContext,
  ) => Promise<TeamActionOutput>;
  send: (
    input: TeamSendInput,
    context?: TeamRpcCallContext,
  ) => Promise<TeamActionOutput>;
} {
  const state = createTeamStateHandler(store, options);
  const current = (teamID: string) => state({ teamID });
  const assertTeamPermission = async (
    teamID: string,
    resource: string,
    metadata: Record<string, unknown>,
  ): Promise<void> => {
    if (!options.permission) return;
    await options.permission.assert({
      sessionID: teamID,
      action: "team",
      resources: [resource],
      save: [resource],
      metadata: { teamID, ...metadata },
    });
  };

  return {
    state,
    async interrupt(input, context) {
      await assertTeamPermission(input.teamID, "interrupt", {
        target: input.name,
        generation: input.generation,
      });
      const result = await service.interrupt(
        input.teamID,
        input.name,
        context?.signal,
        input.generation,
      );
      return {
        ...(await current(input.teamID)),
        interrupted: result.interrupted,
      };
    },
    async remove(input, context) {
      await assertTeamPermission(input.teamID, "remove", {
        name: input.name,
        deleteSession: input.deleteSession === true,
        removeWorktree: input.removeWorktree === true,
        generation: input.generation,
      });
      const result = await service.removeMember(input.teamID, input.name, {
        generation: input.generation,
        ...(context?.signal ? { signal: context.signal } : {}),
        ...(input.deleteSession !== undefined
          ? { deleteSession: input.deleteSession }
          : {}),
        ...(input.removeWorktree !== undefined
          ? { removeWorktree: input.removeWorktree }
          : {}),
      });
      // removeMember reports partial cleanup failures (session delete,
      // worktree remove, interrupt) in its result; surface them so the TUI
      // does not report a clean removal that left cleanup owed.
      const errors = [
        result.interruptError
          ? `interrupt: ${result.interruptError}`
          : undefined,
        result.sessionDeleteError
          ? `session delete: ${result.sessionDeleteError}`
          : undefined,
        result.worktreeRemoveError
          ? `worktree remove: ${result.worktreeRemoveError}`
          : undefined,
      ].filter((error): error is string => error !== undefined);
      return {
        ...(await current(input.teamID)),
        ...(errors.length > 0 ? { errors } : {}),
        ...(result.worktreeRemoved
          ? { worktreeRemoved: result.worktreeRemoved }
          : {}),
      };
    },
    async disband(input, context) {
      await assertTeamPermission(input.teamID, "disband", {
        deleteSessions: input.deleteSessions === true,
        removeWorktrees: input.removeWorktrees === true,
        generation: input.generation,
      });
      const result = await service.disband(input.teamID, {
        generation: input.generation,
        ...(context?.signal ? { signal: context.signal } : {}),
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
    async send(input, context) {
      await assertTeamPermission(input.teamID, "send", {
        target: input.to,
      });
      const result = await service.send(
        input.teamID,
        {
          to: input.to,
          message: input.message,
        },
        context?.signal,
      );
      return {
        ...(await current(input.teamID)),
        messageID: result.messageID,
      };
    },
  };
}
