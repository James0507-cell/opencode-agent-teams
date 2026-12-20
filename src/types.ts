/**
 * Domain types for the OpenCode Agent Teams plugin.
 *
 * Everything stored in `ctx.storage` must be plain JSON. Keep these types
 * serializable: no functions, classes, or undefined-only required fields.
 */

export type Delivery = "steer" | "queue";

export type AgentMode = "subagent" | "primary" | "all";

export interface ModelRef {
  id: string;
  providerID: string;
  variant?: string;
}

export interface TokenUsage {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface TeamConfig {
  /** Opt-in switch. The plugin can be installed while disabled. */
  enabled: boolean;
  /** Maximum teammates per team, including starting/stopping members. */
  maxMembers: number;
  /** Maximum non-deleted tasks per team. */
  maxTasks: number;
  /** Maximum UTF-8 bytes in one peer message. */
  maxMessageBytes: number;
  /**
   * Retained terminal messages per team. Queued messages are never
   * dropped, so effective retention is max(queued count, maxMessages);
   * deleted tasks and removed members are likewise retained until disband.
   */
  maxMessages: number;
  /** Per-member cost cap in USD; 0 disables the guard. */
  maxMemberCostUsd: number;
  /** Per-member token cap (sum of all usage counters); 0 disables the guard. */
  maxMemberTokens: number;
  /** Team-wide cost cap in USD across every member record; 0 disables. */
  maxTeamCostUsd: number;
  /** Team-wide token cap across every member record; 0 disables. */
  maxTeamTokens: number;
  /** Agent used when `team_spawn` omits `agent`. */
  defaultAgent: string;
  /** Default delivery when `team_send` omits `delivery`. */
  defaultDelivery: Delivery;
  /** Default `team_wait` timeout. */
  waitTimeoutMs: number;
  /** Character budget for `team_spawn({ seed_context: true })`. */
  maxSeedContextChars: number;
  /**
   * Message a task's owner when the lead assigns/reassigns it to them, and
   * when a completion unblocks a task that already has an owner. Task
   * changes otherwise do not wake agents.
   */
  wakeOnTaskReady: boolean;
}

export type MemberStatus =
  | "starting"
  | "running"
  | "inactive"
  | "failed"
  | "removed";

/** The one budget test used by every enforcement path and surface. */
export function memberOverBudget(
  cost: number | undefined,
  cap: number,
): boolean {
  return cap > 0 && (cost ?? 0) >= cap;
}

/** Total tokens a member has consumed across every usage counter. */
export function totalTokens(tokens: TokenUsage | undefined): number {
  if (!tokens) return 0;
  return (
    tokens.input +
    tokens.output +
    tokens.reasoning +
    tokens.cacheRead +
    tokens.cacheWrite
  );
}

/** Per-member token cap test; mirrors `memberOverBudget`. */
export function tokenOverBudget(
  tokens: TokenUsage | undefined,
  cap: number,
): boolean {
  return cap > 0 && totalTokens(tokens) >= cap;
}

export type TaskStatus = "pending" | "in_progress" | "completed" | "deleted";

export interface TeamMember {
  name: string;
  sessionID: string;
  agent: string;
  model?: ModelRef;
  description: string;
  status: MemberStatus;
  createdAt: number;
  updatedAt: number;
  /** Set when the lead removes the member or its session disappears. */
  removedAt?: number;
  /** Last event timestamp applied to this member's status. */
  lastEventAt?: number;
  /** Last durable event sequence applied to this member's status. */
  lastEventSeq?: number;
  /** Last execution failure message, cleared when a new turn starts. */
  lastError?: string;
  /** Latest known cost in USD. */
  cost?: number;
  /** Latest known token usage. */
  tokens?: TokenUsage;
  /** When usage was last refreshed. */
  usageUpdatedAt?: number;
  /** Set once the member crosses the configured cost cap. */
  budgetExceeded?: boolean;
  /** Optional JSON Schema for the member's final result. */
  resultSchema?: Record<string, unknown>;
  /**
   * Latest structured result supplied with a `complete` task update,
   * validated against `resultSchema` when one is set. `value` may be any
   * JSON value (including null); the envelope distinguishes an explicit
   * null payload from no payload at all.
   */
  storedResult?: {
    value: unknown;
    taskID: string;
    completedAt: number;
  };
  /** Directory of the isolated Git worktree, when spawned with `worktree: true`. */
  worktree?: string;
  /** Git branch of the isolated worktree, when the host reports one at creation. */
  worktreeBranch?: string;
  /** True once a requested child-session deletion has succeeded. */
  sessionDeleted?: boolean;
  /** A requested child-session deletion is still owed (retryable via team_remove/disband). */
  sessionDeletePending?: boolean;
  /** True when the assignment included an excerpt of the lead's conversation. */
  seededContext?: boolean;
  /** Characters of parent conversation text included in the assignment. */
  contextSeedChars?: number;
}

export interface TaskOwner {
  sessionID: string;
  name: string;
}

export interface TeamTask {
  id: string;
  /** Team incarnation that created the task; rejects stale updates after re-creation. */
  generation: string;
  revision: number;
  subject: string;
  description: string;
  status: TaskStatus;
  owner?: TaskOwner;
  /** Who created the task (creator may edit/delete an unowned pending task). */
  createdBy?: TaskOwner;
  /** Who completed the task, and when; cleared on reopen. */
  completedBy?: TaskOwner;
  completedAt?: number;
  /** When the task last entered in_progress (claim or ready reassign); cleared when it leaves. */
  claimedAt?: number;
  blockedBy: string[];
  writeScopes: string[];
  createdAt: number;
  updatedAt: number;
}

/**
 * A task plus read-time liveness annotations (never persisted): the roster
 * status of its owner, and `stale: true` when the task is in_progress but its
 * owner is not currently running/starting (inactive, failed, or missing).
 * Visibility only — ownership is never released or reassigned automatically.
 */
export interface TeamTaskView extends TeamTask {
  ownerStatus?: MemberStatus;
  stale?: boolean;
}

export type MessageStatus = "queued" | "delivered" | "failed";

export interface TeamMessage {
  id: string;
  from: TaskOwner;
  to: TaskOwner;
  text: string;
  status: MessageStatus;
  createdAt: number;
  deliveredAt?: number;
  /** Prompt delivery mode recorded at send time (used again on resend). */
  delivery?: Delivery;
}

export interface TeamRecord {
  /** Bump only when a migration is available. */
  schemaVersion: 1;
  /** The lead session ID, which is also the team ID. */
  id: string;
  leadSessionID: string;
  /** Immutable per-team incarnation, used to keep prompt IDs unique across re-creation. */
  generation: string;
  /** Canonical project directory, when known. Used to ignore other locations' teams. */
  location?: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  members: TeamMember[];
  tasks: TeamTask[];
  messages: TeamMessage[];
  nextTaskNumber: number;
  nextMessageNumber: number;
  /**
   * Names of evicted removed members (#30). A removed member's full record
   * can be evicted once retained tombstones exceed the bound, but its name
   * stays reserved forever in this compact list — names are never recycled
   * within a team. Absent on records written before eviction existed.
   */
  reservedNames?: string[];
  /**
   * Cumulative cached usage of removed members whose tombstone rows were
   * evicted past MAX_REMOVED_MEMBERS_RETAINED (#73). Kept on the team record
   * so team budget totals never drop when tombstones are pruned; absent or
   * zero on teams that never evicted a tombstone.
   */
  retiredUsage?: TeamUsageTotal;
}

/** Cost/token totals used for team budget accounting. */
export interface TeamUsageTotal {
  cost: number;
  tokens: number;
}

/**
 * A plugin-owned artifact (child session or worktree) that must survive its
 * team record so the startup orphan sweep never treats it as unrecorded
 * (#46/#47/#48). The registry is sweep protection only: it carries no
 * disposition or TTL, entries are cleared only after a confirmed deletion,
 * and the sweep garbage-collects entries absent from a successfully fetched
 * runtime inventory. `key` is the session ID for sessions and the canonical
 * worktree path for worktrees.
 */
export interface RetainedArtifact {
  kind: "session" | "worktree";
  key: string;
  leadSessionID: string;
  name?: string;
  retainedAt: number;
}

export interface Actor {
  sessionID: string;
  name: string;
  isLead: boolean;
}

export interface SpawnInput {
  name?: string;
  agent?: string;
  task: string;
  description?: string;
  model?: ModelRef;
  resultSchema?: Record<string, unknown>;
  /** Create an isolated Git worktree and start the child session there. */
  worktree?: boolean;
  /** Prepend a text-only excerpt of the lead's recent conversation. */
  seedContext?: boolean;
}

export interface SendInput {
  to: string;
  message: string;
  delivery?: Delivery;
}

export interface CreateTaskInput {
  subject: string;
  description?: string;
  blockedBy?: string[];
  writeScopes?: string[];
  /**
   * Initial owner: a teammate name or "lead". The task starts pending;
   * ownership becomes actionable (claim) only once dependencies complete.
   * Setting another member as owner is lead-only (enforced by the service).
   */
  owner?: string;
}

export type TaskUpdateAction =
  | "claim"
  | "complete"
  | "release"
  | "reopen"
  | "edit"
  | "reassign"
  | "delete";

export interface UpdateTaskInput {
  id: string;
  generation?: string;
  revision: number;
  action: TaskUpdateAction;
  subject?: string;
  description?: string;
  blockedBy?: string[];
  writeScopes?: string[];
  owner?: string;
  /**
   * Structured result for `action: "complete"` (any JSON value). Required
   * when a schema-bearing member completes its own task; validated against
   * the member's result schema and stored as the member's latest result.
   * `undefined` means absent; explicit null is a present payload.
   */
  result?: unknown;
}

export interface TeamBudgetSummary {
  /** Sum of cached cost across every member record (removed included). */
  cost: number;
  /** Sum of cached total tokens across every member record (removed included). */
  tokens: number;
  /** Configured team cost cap in USD; 0 when disabled. */
  maxCostUsd: number;
  /** Configured team token cap; 0 when disabled. */
  maxTokens: number;
  /** True when a configured team cap has been reached. */
  exceeded: boolean;
}

export interface TeamSummary {
  teamID: string;
  generation: string;
  title: string;
  lead: { sessionID: string; name: "lead" };
  members: Array<{
    name: string;
    sessionID: string;
    agent: string;
    model?: ModelRef;
    status: MemberStatus;
    description: string;
    lastError?: string;
    cost?: number;
    tokens?: TokenUsage;
    budgetExceeded?: boolean;
    hasResultSchema?: boolean;
    hasStoredResult?: boolean;
    worktree?: string;
    worktreeBranch?: string;
    seededContext?: boolean;
    contextSeedChars?: number;
  }>;
  capacity: {
    /** Members in `starting` or `running`. */
    running: number;
    /** Members occupying quota slots (all non-removed members). */
    occupied: number;
    limit: number;
  };
  tasks: {
    total: number;
    pending: number;
    in_progress: number;
    completed: number;
  };
  messages: {
    queued: number;
    delivered: number;
    failed: number;
  };
  budget: TeamBudgetSummary;
  warnings: Array<{
    taskA: string;
    taskB: string;
    scopes: string[];
  }>;
}

export type WaitUntil =
  | "any"
  | "all_idle"
  | "member_idle"
  | "task_completed"
  | "all_tasks_completed";

/** Single source of truth for wait-timeout bounds across tool/service/RPC layers. */
export const WAIT_TIMEOUT_MIN_MS = 1_000;
export const WAIT_TIMEOUT_MAX_MS = 300_000;

/**
 * Retention bounds (#30, revised #46/#48): oldest deleted-task tombstones
 * past this count are evicted entirely (task IDs come from a monotonic
 * counter, so eviction can never recycle an ID), and removed-member
 * tombstones past this count are evicted into `TeamRecord.reservedNames`
 * so their names stay reserved. The removed-member bound applies to every
 * non-pending tombstone — retained sessions and verified-missing sessions
 * included — because sweep protection no longer depends on the tombstone
 * row: a retained session/worktree is registered in the retained-artifact
 * registry (`RetainedArtifact`) before its tombstone can be evicted, and
 * the startup orphan sweep consults that registry. Only tombstones still
 * owing a session deletion (`sessionDeletePending`) are exempt, since their
 * row is the retry inventory for the owed deletion. Queued messages are
 * bounded per target by `maxMessages` at send time.
 */
export const MAX_DELETED_TASKS_RETAINED = 100;
export const MAX_REMOVED_MEMBERS_RETAINED = 50;

export interface WaitOptions {
  timeoutMs?: number;
  /** Condition that ends the wait. Defaults to `"any"` (first team activity). */
  until?: WaitUntil;
  /** Teammate name for `until: "member_idle"`. */
  member?: string;
  /** Task ID for `until: "task_completed"`. */
  taskId?: string;
}

export interface WaitResult {
  timedOut: boolean;
  aborted: boolean;
  /** True when the requested `until` condition held when the wait returned. */
  satisfied?: boolean;
  team: TeamSummary;
}

export interface TeamResult {
  name: string;
  sessionID: string;
  text: string;
  json?: unknown;
  valid: boolean;
  errors?: Array<{ path: string; message: string }>;
  /** Where the result came from: a completion payload, or the last reply. */
  source?: "completion_payload" | "last_reply";
  /** Task whose completion supplied a `completion_payload` result. */
  taskID?: string;
}

export class TeamError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "TeamError";
    this.code = code;
    this.details = details;
  }
}

export function nowMs(): number {
  return Date.now();
}
