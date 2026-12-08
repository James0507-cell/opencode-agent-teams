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
  status: MemberStatus,
  description: Schema.String,
  descriptionTruncated: Schema.optionalKey(Schema.Boolean),
  cost: Schema.optionalKey(Schema.Number),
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
  },
  events: {},
});

/** Minimal read seam so tests can use `MemoryTeamStore`. */
export type TeamStateStore = Pick<TeamStore, "get">;

export interface TeamStateHandlerOptions {
  /** Config `maxMembers`, surfaced as `capacity.limit`. */
  maxMembers?: number;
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
      state: projectTeamState(team, { maxMembers: options.maxMembers }),
    };
  };
}

/** Shape guard for clients that receive unvalidated JSON. */
export function isTeamState(value: unknown): value is TeamState {
  return (
    !!value &&
    typeof value === "object" &&
    (value as TeamState).schemaVersion === 1 &&
    typeof (value as TeamState).teamID === "string"
  );
}
