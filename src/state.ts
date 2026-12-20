/**
 * Read-only, bounded projection of a team for UI consumers.
 *
 * The TUI cannot read `ctx.storage`, and a polling UI must never receive full
 * message bodies or an unbounded task board. This module is pure: it takes a
 * `TeamRecord` and returns a compact JSON DTO with a stable schema version.
 */
import { writeScopeWarnings } from "./task-board";
import {
  memberOverBudget,
  tokenOverBudget,
  totalTokens,
  type MemberStatus,
  type ModelRef,
  type TaskStatus,
  type TeamRecord,
} from "./types";

/** Bump only together with a documented DTO migration. */
export const TEAM_STATE_SCHEMA_VERSION = 1 as const;

export const TEAM_STATE_LIMITS = {
  /** Maximum member rows in one payload. `memberCount` keeps the real total. */
  members: 50,
  /** Maximum task rows in one payload. Active tasks are kept first. */
  tasks: 100,
  /** Maximum write-scope warnings in one payload. */
  warnings: 20,
  /** Maximum blocked-by task IDs listed per task. `blockedByCount` is total. */
  blockedBy: 10,
  /** Maximum write scopes listed per warning. */
  warningScopes: 10,
  /** Maximum member description characters. */
  description: 160,
  /** Maximum task subject characters. */
  subject: 160,
  /** Maximum team title characters. */
  title: 160,
  /** Maximum member/task owner name characters. */
  name: 64,
} as const;

export interface TeamStateMember {
  readonly name: string;
  readonly sessionID: string;
  readonly agent: string;
  readonly model?: ModelRef;
  readonly status: MemberStatus;
  /** Capped to `TEAM_STATE_LIMITS.description`; full text stays server-side. */
  readonly description: string;
  readonly descriptionTruncated?: boolean;
  readonly cost?: number;
  readonly worktree?: string;
  readonly worktreeBranch?: string;
  readonly budgetExceeded?: boolean;
}

export interface TeamStateTask {
  readonly id: string;
  readonly generation: string;
  readonly subject: string;
  readonly subjectTruncated?: boolean;
  readonly status: TaskStatus;
  /** Owner display name, not the session ID. */
  readonly owner?: string;
  readonly revision: number;
  /** When the task last entered in_progress (claim/ready reassign). */
  readonly claimedAt?: number;
  /** Roster status of the owner when it is a teammate. */
  readonly ownerStatus?: MemberStatus;
  /** True when in_progress but the owner is not running/starting. */
  readonly stale?: boolean;
  /** Total number of dependencies, before the list cap. */
  readonly blockedByCount: number;
  /** At most `TEAM_STATE_LIMITS.blockedBy` dependency IDs. */
  readonly blockedBy: readonly string[];
}

export interface TeamStateWarning {
  readonly taskA: string;
  readonly taskB: string;
  readonly scopes: readonly string[];
  readonly scopesTruncated?: boolean;
}

export interface TeamStateBudget {
  /** Cached cost summed over every member record (removed included). */
  readonly cost: number;
  /** Cached total tokens summed over every member record (removed included). */
  readonly tokens: number;
  /** Configured team cost cap, or null when the caller did not provide it. */
  readonly maxCostUsd: number | null;
  /** Configured team token cap, or null when the caller did not provide it. */
  readonly maxTokens: number | null;
  /** True when a provided team cap has been reached. */
  readonly exceeded: boolean;
}

export interface TeamStateCapacity {
  /** Members in `starting` or `running`. */
  readonly running: number;
  /** Members occupying quota slots (all non-removed members). Optional for v1 payloads produced before this field existed. */
  readonly occupied?: number;
  /** Configured member cap, or null when the caller did not provide it. */
  readonly limit: number | null;
}

export interface TeamStateTruncation {
  readonly members: boolean;
  readonly tasks: boolean;
  readonly warnings: boolean;
}

export interface TeamState {
  readonly schemaVersion: typeof TEAM_STATE_SCHEMA_VERSION;
  readonly teamID: string;
  readonly generation: string;
  readonly title: string;
  readonly updatedAt: number;
  readonly memberCount: number;
  readonly members: readonly TeamStateMember[];
  readonly tasks: readonly TeamStateTask[];
  readonly capacity: TeamStateCapacity;
  readonly taskCounts: {
    readonly total: number;
    readonly pending: number;
    readonly in_progress: number;
    readonly completed: number;
  };
  readonly messageCounts: {
    readonly queued: number;
    readonly delivered: number;
    readonly failed: number;
  };
  /** Optional for v1 payloads produced before team budgets existed. */
  readonly budget?: TeamStateBudget;
  readonly warnings: readonly TeamStateWarning[];
  readonly truncated: TeamStateTruncation;
}

export interface TeamStateOptions {
  /** Config `maxMembers`; omitted by callers that only have the record. */
  maxMembers?: number;
  /**
   * Config `maxMemberCostUsd`. When provided, `budgetExceeded` is computed
   * live from cached cost (matching `team_list`); when omitted, the
   * persisted flag is projected as-is.
   */
  maxMemberCostUsd?: number;
  /** Config `maxMemberTokens`; combined with the cost cap for `budgetExceeded`. */
  maxMemberTokens?: number;
  /** Config `maxTeamCostUsd`; surfaced in `budget`. */
  maxTeamCostUsd?: number;
  /** Config `maxTeamTokens`; surfaced in `budget`. */
  maxTeamTokens?: number;
}

const TASK_STATUS_ORDER: Readonly<Record<TaskStatus, number>> = {
  in_progress: 0,
  pending: 1,
  completed: 2,
  deleted: 3,
};

function capText(
  value: string,
  limit: number,
): { text: string; truncated: boolean } {
  if (value.length <= limit) return { text: value, truncated: false };
  return { text: value.slice(0, limit), truncated: true };
}

function capName(value: string): string {
  return value.length <= TEAM_STATE_LIMITS.name
    ? value
    : value.slice(0, TEAM_STATE_LIMITS.name);
}

/**
 * Project one stored team into the RPC/TUI state DTO.
 *
 * The projection never mutates the record. Deleted tasks are omitted from the
 * `tasks` list and the task counts, matching the model-facing summary. Tasks
 * are ordered active-first so a bounded payload does not hide current work.
 */
export function projectTeamState(
  team: TeamRecord,
  options: TeamStateOptions = {},
): TeamState {
  const running = team.members.filter(
    (member) => member.status === "starting" || member.status === "running",
  ).length;
  const occupied = team.members.filter(
    (member) => member.status !== "removed",
  ).length;

  const members = [...team.members]
    .sort(
      (a, b) =>
        Number(a.status === "removed") - Number(b.status === "removed"),
    )
    .slice(0, TEAM_STATE_LIMITS.members)
    .map((member): TeamStateMember => {
      const description = capText(
        member.description,
        TEAM_STATE_LIMITS.description,
      );
      return {
        name: capName(member.name),
        sessionID: member.sessionID,
        agent: capName(member.agent),
        ...(member.model ? { model: member.model } : {}),
        status: member.status,
        description: description.text,
        ...(description.truncated ? { descriptionTruncated: true } : {}),
        ...(member.cost !== undefined ? { cost: member.cost } : {}),
        ...(member.worktree ? { worktree: member.worktree } : {}),
        ...(member.worktreeBranch
          ? { worktreeBranch: member.worktreeBranch }
          : {}),
        ...(options.maxMemberCostUsd !== undefined ||
        options.maxMemberTokens !== undefined
          ? memberOverBudget(member.cost, options.maxMemberCostUsd ?? 0) ||
            tokenOverBudget(member.tokens, options.maxMemberTokens ?? 0)
            ? { budgetExceeded: true }
            : {}
          : member.budgetExceeded
            ? { budgetExceeded: true }
            : {}),
      };
    });

  const visibleTasks = team.tasks.filter((task) => task.status !== "deleted");
  const orderedTasks = [...visibleTasks].sort((a, b) => {
    return TASK_STATUS_ORDER[a.status] - TASK_STATUS_ORDER[b.status];
  });
  const tasks = orderedTasks
    .slice(0, TEAM_STATE_LIMITS.tasks)
    .map((task): TeamStateTask => {
      const subject = capText(task.subject, TEAM_STATE_LIMITS.subject);
      // Read-time liveness annotation (matches the service's team_task_list):
      // up to 50 member records are projected, but liveness is computed from
      // the full team record so a sliced roster cannot hide the owner.
      const ownerMember =
        task.owner && task.owner.name !== "lead"
          ? team.members.find(
              (member) => member.sessionID === task.owner!.sessionID,
            )
          : undefined;
      const ownerStatus =
        task.owner && task.owner.name !== "lead"
          ? ownerMember?.status
          : undefined;
      const stale =
        task.status === "in_progress" &&
        task.owner !== undefined &&
        task.owner.name !== "lead" &&
        (ownerStatus === undefined ||
          (ownerStatus !== "running" && ownerStatus !== "starting"));
      return {
        id: task.id,
        generation: task.generation,
        subject: subject.text,
        ...(subject.truncated ? { subjectTruncated: true } : {}),
        status: task.status,
        ...(task.owner ? { owner: capName(task.owner.name) } : {}),
        revision: task.revision,
        ...(task.claimedAt !== undefined ? { claimedAt: task.claimedAt } : {}),
        ...(ownerStatus ? { ownerStatus } : {}),
        ...(stale ? { stale: true } : {}),
        blockedByCount: task.blockedBy.length,
        blockedBy: task.blockedBy.slice(0, TEAM_STATE_LIMITS.blockedBy),
      };
    });

  const scopeWarnings = writeScopeWarnings(team);
  const warnings = scopeWarnings
    .slice(0, TEAM_STATE_LIMITS.warnings)
    .map((warning): TeamStateWarning => {
      const scopes = warning.scopes.slice(
        0,
        TEAM_STATE_LIMITS.warningScopes,
      );
      return {
        taskA: warning.taskA,
        taskB: warning.taskB,
        scopes,
        ...(warning.scopes.length > scopes.length
          ? { scopesTruncated: true }
          : {}),
      };
    });

  const title = capText(team.title, TEAM_STATE_LIMITS.title);

  // Team budget totals include usage retired from evicted tombstones (#73)
  // and every surviving member record, matching service.teamBudgetSummary.
  let budgetCost = team.retiredUsage?.cost ?? 0;
  let budgetTokens = team.retiredUsage?.tokens ?? 0;
  for (const member of team.members) {
    budgetCost += member.cost ?? 0;
    budgetTokens += totalTokens(member.tokens);
  }
  const maxTeamCostUsd = options.maxTeamCostUsd;
  const maxTeamTokens = options.maxTeamTokens;
  const budgetExceeded =
    (maxTeamCostUsd !== undefined &&
      maxTeamCostUsd > 0 &&
      budgetCost >= maxTeamCostUsd) ||
    (maxTeamTokens !== undefined &&
      maxTeamTokens > 0 &&
      budgetTokens >= maxTeamTokens);

  return {
    schemaVersion: TEAM_STATE_SCHEMA_VERSION,
    teamID: team.id,
    generation: team.generation,
    title: title.text,
    updatedAt: team.updatedAt,
    memberCount: team.members.length,
    members,
    tasks,
    capacity: {
      running,
      occupied,
      limit: options.maxMembers ?? null,
    },
    taskCounts: {
      total: visibleTasks.length,
      pending: visibleTasks.filter((task) => task.status === "pending").length,
      in_progress: visibleTasks.filter((task) => task.status === "in_progress")
        .length,
      completed: visibleTasks.filter((task) => task.status === "completed")
        .length,
    },
    messageCounts: {
      queued: team.messages.filter((message) => message.status === "queued")
        .length,
      delivered: team.messages.filter(
        (message) => message.status === "delivered",
      ).length,
      failed: team.messages.filter((message) => message.status === "failed")
        .length,
    },
    budget: {
      cost: budgetCost,
      tokens: budgetTokens,
      maxCostUsd: maxTeamCostUsd ?? null,
      maxTokens: maxTeamTokens ?? null,
      exceeded: budgetExceeded,
    },
    warnings,
    truncated: {
      members: team.members.length > members.length,
      tasks: visibleTasks.length > tasks.length,
      warnings: scopeWarnings.length > TEAM_STATE_LIMITS.warnings,
    },
  };
}
