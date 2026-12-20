import Ajv from "ajv";
import type { Plugin } from "@opencode/plugin";
import { assertEnabled } from "./config";
import { missingTeamTools } from "./agent-policy";
import {
  createTask,
  dependenciesSatisfied,
  findTask,
  pruneDeletedTasks,
  taskSummary,
  updateTask,
  visibleTasks,
  writeScopeWarnings,
} from "./task-board";
import { nextMemberName, validateMemberName } from "./names";
import { canonicalPath, samePath } from "./paths";
import { memberPrompt } from "./prompts";
import {
  createTeamRecord,
  newGeneration,
  type TeamStore,
} from "./store";
import {
  delay,
  sharedTeamLocks,
  sharedTeamNotifier,
  type KeyedMutex,
  type TeamNotifier,
} from "./sync";
import { pruneMessages } from "./messages";
import type { RuntimeSession, TeamRuntime } from "./runtime";
import {
  optionalBoolean,
  optionalEnum,
  optionalInteger,
  optionalJsonObject,
  optionalJsonValue,
  optionalModel,
  optionalString,
  optionalStringArray,
  requireEnum,
  requireInteger,
  requireString,
} from "./validation";
import {
  TeamError,
  memberOverBudget,
  tokenOverBudget,
  totalTokens,
  MAX_REMOVED_MEMBERS_RETAINED,
  WAIT_TIMEOUT_MAX_MS,
  WAIT_TIMEOUT_MIN_MS,
  type Actor,
  type CreateTaskInput,
  type Delivery,
  type MessageStatus,
  type RetainedArtifact,
  type SendInput,
  type SpawnInput,
  type TaskStatus,
  type TeamBudgetSummary,
  type TeamConfig,
  type TeamMember,
  type TeamMessage,
  type TeamRecord,
  type TeamResult,
  type TeamSummary,
  type TeamTask,
  type TeamTaskView,
  type TokenUsage,
  type UpdateTaskInput,
  type WaitOptions,
  type WaitResult,
  type WaitUntil,
} from "./types";

const MAX_ASSIGNMENT_LENGTH = 100_000;

/**
 * Staleness bounds for status reconciliation (#35). A `starting` member whose
 * session shows no activity at all for this long was almost certainly killed
 * between session creation and assignment delivery; a `running` member whose
 * session busy timestamp, last status change, and last usage refresh are all
 * older than this bound is a busy-but-dead session (e.g. the host was killed
 * mid-tool-call and persisted the child as busy). Both are reconciled to
 * `failed` with an explanatory `lastError` instead of wedging capacity,
 * quota, and `team_wait` predicates forever. Bounds are deliberately
 * generous so legitimately long turns that keep reporting usage are spared.
 */
export const STALE_STARTING_RECONCILE_MS = 10 * 60_000;
export const STALE_RUNNING_RECONCILE_MS = 30 * 60_000;

/**
 * Orphan-sweep grace (#29): a provably plugin-created but unrecorded session
 * younger than this may belong to an in-flight spawn (phase 2 creates the
 * session/worktree before phase 3 persists the member), so the sweep leaves
 * it for a later startup. In-flight names additionally guarded by the
 * process-wide spawn reservation set regardless of age.
 */
export const ORPHAN_SWEEP_GRACE_MS = 120_000;
const ajv = new Ajv({ allErrors: true, strict: false, addUsedSchema: false });

/** Per-field monotonic merge: stale usage snapshots never lower counters. */
function maxTokenUsage(
  current: TokenUsage | undefined,
  next: TokenUsage,
): TokenUsage {
  if (!current) return { ...next };
  return {
    input: Math.max(current.input, next.input),
    output: Math.max(current.output, next.output),
    reasoning: Math.max(current.reasoning, next.reasoning),
    cacheRead: Math.max(current.cacheRead, next.cacheRead),
    cacheWrite: Math.max(current.cacheWrite, next.cacheWrite),
  };
}

function sameTokenUsage(
  a: TokenUsage | undefined,
  b: TokenUsage,
): boolean {
  return (
    a !== undefined &&
    a.input === b.input &&
    a.output === b.output &&
    a.reasoning === b.reasoning &&
    a.cacheRead === b.cacheRead &&
    a.cacheWrite === b.cacheWrite
  );
}

/** Live usage events report cache counters as `cache.{read,write}`. */
function normalizeEventTokens(tokens: {
  input: number;
  output: number;
  reasoning: number;
  cacheRead?: number;
  cacheWrite?: number;
  cache?: { read?: number; write?: number };
}): TokenUsage {
  return {
    input: tokens.input,
    output: tokens.output,
    reasoning: tokens.reasoning,
    cacheRead: tokens.cacheRead ?? tokens.cache?.read ?? 0,
    cacheWrite: tokens.cacheWrite ?? tokens.cache?.write ?? 0,
  };
}

export interface TeamServiceOptions {
  store: TeamStore;
  runtime: TeamRuntime;
  config: TeamConfig;
  notifier?: TeamNotifier;
  now?: () => number;
  /** Initial and steady-state delay between event-stream reconnect attempts. */
  reconnectDelayMs?: number;
  /** Location directory for this plugin instance; teams from other locations are ignored. */
  location?: string;
  /** Test seam for deterministic team generations. */
  newGeneration?: () => string;
  /**
   * Lock table seam. Production uses the process-wide shared table. Tests
   * inject separate tables to simulate separate processes sharing storage
   * (#27 characterization).
   */
  locks?: KeyedMutex;
}

export class TeamService {
  private readonly store: TeamStore;
  private readonly runtime: TeamRuntime;
  private readonly config: TeamConfig;
  private readonly notifier: TeamNotifier;
  private readonly now: () => number;
  private readonly reconnectDelayMs: number;
  private readonly location?: string;
  private readonly newGeneration: () => string;
  private readonly locks: KeyedMutex;
  private readonly sessionIndex = new Map<string, string>();

  constructor(options: TeamServiceOptions) {
    this.store = options.store;
    this.runtime = options.runtime;
    this.config = options.config;
    this.notifier = options.notifier ?? sharedTeamNotifier;
    this.now = options.now ?? (() => Date.now());
    this.reconnectDelayMs = options.reconnectDelayMs ?? 1_000;
    this.location = options.location
      ? canonicalPath(options.location)
      : options.location;
    this.newGeneration = options.newGeneration ?? newGeneration;
    this.locks = options.locks ?? sharedTeamLocks;
  }

  /** Rebuild the session -> team index after a restart. Never auto-resumes work. */
  async hydrate(): Promise<void> {
    const teams = await this.store.list();
    for (const listed of teams) {
      if (
        this.location &&
        listed.location &&
        !samePath(listed.location, this.location)
      ) {
        continue;
      }
      // Session lookups run unlocked (hydrateTeam snapshots first, then
      // reloads and applies under the shared lock) so a slow or hung host
      // lookup cannot stall every other operation for the team (#28).
      const budgetInterrupts = await this.hydrateTeam(listed.id);
      await this.interruptBudgetMembers(budgetInterrupts);
    }
    await this.sweepOrphanedArtifacts();
  }

  /**
   * Startup reconciliation sweep (#29): a hard kill between phase-2 creation
   * (worktree/session) and phase-3 member commit leaves artifacts no team
   * record points at. Inventory sessions/worktrees through the runtime seam
   * and remove only what is provably plugin-created AND unrecorded:
   * sessions parented to a known lead of this location with the spawn title
   * pattern, and worktrees whose basename carries the `agent-teams-` prefix.
   * Anything referenced by ANY team record (the worktree inventory is
   * project-scoped, so other locations' recorded worktrees must be
   * protected too), reserved by an in-flight spawn in this process, or
   * younger than the grace bound is never touched. An artifact with no
   * reported creation time has no age proof and is never touched either.
   * Guards are re-read immediately before each removal so a spawn that
   * commits during the sweep is protected. When the runtime cannot list
   * (older hosts), the sweep skips silently.
   */
  private async sweepOrphanedArtifacts(): Promise<void> {
    if (!this.runtime.listSessions && !this.runtime.listWorktrees) return;
    let teams: TeamRecord[];
    try {
      teams = await this.store.list();
    } catch (error) {
      console.error("[agent-teams] orphan sweep skipped; could not list teams", error);
      return;
    }
    // Guards union live team records with the retained-artifact registry
    // (#47): a disband-/eviction-retained session or worktree is protected
    // even when no team record points at it any more. A registry read
    // failure aborts removals (refreshGuards returns false / the initial
    // collect throws into the catch below) rather than sweeping blind.
    const collectGuards = async (list: TeamRecord[]) => {
      const retainedArtifacts = await this.store.listRetainedArtifacts();
      const leadSessionIDs = new Set<string>();
      const referencedSessions = new Set<string>();
      const referencedWorktrees = new Set<string>();
      for (const team of list) {
        referencedSessions.add(team.leadSessionID);
        if (
          !this.location ||
          !team.location ||
          samePath(team.location, this.location)
        ) {
          leadSessionIDs.add(team.leadSessionID);
        }
        for (const member of team.members) {
          referencedSessions.add(member.sessionID);
          if (member.worktree) {
            referencedWorktrees.add(canonicalPath(member.worktree));
          }
        }
      }
      for (const artifact of retainedArtifacts) {
        if (artifact.kind === "session") {
          referencedSessions.add(artifact.key);
        } else {
          referencedWorktrees.add(canonicalPath(artifact.key));
        }
      }
      const inFlightNames = new Set<string>();
      for (const names of spawnReservations.values()) {
        for (const name of names) inFlightNames.add(name);
      }
      return { leadSessionIDs, referencedSessions, referencedWorktrees, inFlightNames, retainedArtifacts };
    };
    let guards: Awaited<ReturnType<typeof collectGuards>>;
    try {
      guards = await collectGuards(teams);
    } catch (error) {
      console.error(
        "[agent-teams] orphan sweep skipped; could not list retained artifacts",
        error,
      );
      return;
    }
    // GC eligibility is frozen at this initial snapshot (#46 review): an
    // entry registered mid-sweep cannot be judged against inventories
    // fetched before it existed, so deferred entries wait for the next
    // sweep instead of losing protection to the race.
    const initialRetainedIdentities = new Set(
      guards.retainedArtifacts.map(
        (artifact) => `${artifact.kind}:${artifact.key}`,
      ),
    );
    const refreshGuards = async (): Promise<boolean> => {
      try {
        guards = await collectGuards(await this.store.list());
        return true;
      } catch (error) {
        console.error(
          "[agent-teams] orphan sweep skipped removal; could not re-list teams",
          error,
        );
        return false;
      }
    };
    const worktreeInFlight = (base: string): boolean => {
      for (const name of guards.inFlightNames) {
        // Names are sanitized by worktreeName(), so compare against the same
        // slug (e.g. "a--b" → "a-b"); a raw name never matches its directory.
        if (base.startsWith(`agent-teams-${worktreeSlug(name)}-`)) return true;
      }
      return false;
    };
    const now = this.now();
    const removedSessions: string[] = [];
    const removedWorktrees: string[] = [];
    // #49 C6: team names whose session cleanup failed (interrupt or
    // removal); their worktrees must not be dismantled underneath a
    // possibly-live session.
    const skippedTeamNames = new Set<string>();
    let sessionInventoryOK = false;
    let sessionInventory: Set<string> | undefined;
    let worktreeInventoryOK = false;
    let worktreeInventory: Set<string> | undefined;

    if (this.runtime.listSessions) {
      let summaries: Awaited<ReturnType<NonNullable<TeamRuntime["listSessions"]>>>;
      try {
        summaries = await this.runtime.listSessions();
        sessionInventoryOK = true;
        sessionInventory = new Set(summaries.map((session) => session.id));
      } catch (error) {
        console.error("[agent-teams] orphan sweep could not list sessions; skipping session sweep", error);
        summaries = [];
      }
      for (const session of summaries) {
        if (guards.referencedSessions.has(session.id)) continue;
        if (!session.parentID || !guards.leadSessionIDs.has(session.parentID)) continue;
        const titleMatch = /^Team ([a-z][a-z0-9-]{0,31}): /.exec(session.title ?? "");
        if (!titleMatch) continue;
        if (guards.inFlightNames.has(titleMatch[1]!)) continue;
        if (
          session.createdAt === undefined ||
          now - session.createdAt < ORPHAN_SWEEP_GRACE_MS
        ) {
          continue;
        }
        if (!(await refreshGuards())) break;
        if (guards.referencedSessions.has(session.id)) continue;
        if (!session.parentID || !guards.leadSessionIDs.has(session.parentID)) continue;
        if (guards.inFlightNames.has(titleMatch[1]!)) continue;
        console.error(
          `[agent-teams] orphan sweep: removing unrecorded plugin session ${session.id} (parent ${session.parentID}, title "${session.title ?? ""}")`,
        );
        try {
          await this.runtime.interrupt(session.id);
        } catch (error) {
          // Never delete a possibly-live session we could not stop: the
          // title pattern is a heuristic, not proof of plugin origin.
          console.error(
            `[agent-teams] orphan sweep: interrupt of ${session.id} failed; skipping session deletion`,
            error,
          );
          skippedTeamNames.add(titleMatch[1]!);
          continue;
        }
        try {
          await this.runtime.removeSession(session.id);
          removedSessions.push(session.id);
        } catch (error) {
          console.error(
            `[agent-teams] orphan sweep: could not remove orphan session ${session.id}`,
            error,
          );
          skippedTeamNames.add(titleMatch[1]!);
        }
      }
    }

    if (this.runtime.listWorktrees) {
      let entries: Awaited<ReturnType<NonNullable<TeamRuntime["listWorktrees"]>>>;
      try {
        entries = await this.runtime.listWorktrees();
        worktreeInventoryOK = true;
        worktreeInventory = new Set(
          entries.map((entry) => canonicalPath(entry.directory)),
        );
      } catch (error) {
        console.error("[agent-teams] orphan sweep could not list worktrees; skipping worktree sweep", error);
        entries = [];
      }
      const skippedForWorktree = (base: string): string | undefined => {
        for (const name of skippedTeamNames) {
          if (base.startsWith(`agent-teams-${worktreeSlug(name)}-`)) return name;
        }
        return undefined;
      };
      for (const entry of entries) {
        if (guards.referencedWorktrees.has(canonicalPath(entry.directory))) continue;
        const base =
          entry.directory.split(/[\\/]/).filter(Boolean).pop() ?? "";
        if (!base.startsWith("agent-teams-")) continue;
        if (worktreeInFlight(base)) continue;
        if (
          entry.createdAt === undefined ||
          now - entry.createdAt < ORPHAN_SWEEP_GRACE_MS
        ) {
          continue;
        }
        if (!(await refreshGuards())) break;
        if (guards.referencedWorktrees.has(canonicalPath(entry.directory))) continue;
        if (worktreeInFlight(base)) continue;
        // #49 C6: rechecked after the guard refresh — a session that may
        // still be live keeps its worktree.
        const skippedName = skippedForWorktree(base);
        if (skippedName) {
          console.error(
            `[agent-teams] orphan sweep: skipping worktree ${entry.directory}; session for team "${skippedName}" could not be removed and may still be live there`,
          );
          continue;
        }
        console.error(
          `[agent-teams] orphan sweep: removing unrecorded plugin worktree ${entry.directory}`,
        );
        try {
          await this.runtime.removeWorktree(entry.directory);
          removedWorktrees.push(entry.directory);
        } catch (error) {
          console.error(
            `[agent-teams] orphan sweep: could not remove orphan worktree ${entry.directory}`,
            error,
          );
        }
      }
    }

    if (removedSessions.length > 0 || removedWorktrees.length > 0) {
      console.error(
        `[agent-teams] orphan sweep removed ${removedSessions.length} session(s) and ${removedWorktrees.length} worktree(s) left by interrupted spawns`,
      );
    }

    // Registry GC (#47): when an inventory was fetched successfully, drop
    // per-kind entries for artifacts absent from it (deleted outside the
    // plugin). Only entries present in the INITIAL guard snapshot are
    // eligible: refreshGuards may have re-read newer entries during the
    // loops, but an entry registered mid-sweep was not necessarily in the
    // inventory snapshot taken at loop start, so judging it here could
    // drop live protection. Deferred entries are GC'd by the next sweep.
    // A failed/absent inventory never GCs that kind.
    const staleArtifacts = guards.retainedArtifacts.filter((artifact) => {
      if (
        !initialRetainedIdentities.has(`${artifact.kind}:${artifact.key}`)
      ) {
        return false;
      }
      if (artifact.kind === "session") {
        return sessionInventoryOK && !sessionInventory?.has(artifact.key);
      }
      return (
        worktreeInventoryOK &&
        !worktreeInventory?.has(canonicalPath(artifact.key))
      );
    });
    if (staleArtifacts.length > 0) {
      try {
        await this.store.removeRetainedArtifacts(staleArtifacts);
      } catch (error) {
        console.error(
          "[agent-teams] orphan sweep could not garbage-collect stale retained artifacts",
          error,
        );
      }
    }
  }

  private async hydrateTeam(
    teamID: string,
  ): Promise<Array<{ teamID: string; sessionID: string }>> {
    const budgetInterrupts: Array<{ teamID: string; sessionID: string }> = [];
    const team = await this.store.get(teamID);
    if (!team) return budgetInterrupts;
    if (this.location && team.location && !samePath(team.location, this.location)) {
      return budgetInterrupts;
    }
    const legacyLocation =
      this.location !== undefined && team.location === undefined;

    const lead = await this.lookupSession(team.leadSessionID);
    if (lead.missing) {
      if (legacyLocation) {
        console.error(
          "[agent-teams] skipping legacy team with no location; lead not visible here",
          team.id,
        );
        return budgetInterrupts;
      }
      await this.cleanupLeadMissingTeam(team.id, team.generation, team.leadSessionID);
      return budgetInterrupts;
    }
    if (lead.unknown) {
      console.error(
        "[agent-teams] could not verify lead session",
        team.leadSessionID,
      );
      if (legacyLocation) return budgetInterrupts;
    }

    // Snapshot member sessions outside the lock; the locked apply below
    // reloads and re-validates, so a concurrent mutation cannot be
    // overwritten by this stale snapshot.
    const checks: Array<{
      sessionID: string;
      missing: boolean;
      unknown: boolean;
      session?: Awaited<ReturnType<TeamRuntime["getSession"]>>;
    }> = [];
    for (const member of team.members) {
      if (member.status === "removed") continue;
      const check = await this.lookupSession(member.sessionID);
      if (check.unknown) {
        console.error(
          "[agent-teams] could not verify teammate session",
          member.sessionID,
        );
      }
      checks.push({
        sessionID: member.sessionID,
        missing: check.missing,
        unknown: check.unknown,
        ...(check.session ? { session: check.session } : {}),
      });
    }

    // Verified-missing cross-check (#48), fetched once outside the lock:
    // a session still present in the inventory is never treated as deleted.
    const inventory = checks.some((check) => check.missing)
      ? await this.sessionInventory()
      : undefined;

    await this.locks.run(team.id, async () => {
      const current = await this.store.get(team.id);
      if (!current || current.generation !== team.generation) return;
      if (
        this.location &&
        current.location &&
        !samePath(current.location, this.location)
      ) {
        return;
      }
      this.indexTeam(current);
      let dirty = false;
      if (legacyLocation && current.location === undefined) {
        current.location = this.location;
        dirty = true;
      }

      const retained = pruneMessages(current.messages, this.config.maxMessages);
      if (retained.length !== current.messages.length) {
        current.messages = retained;
        dirty = true;
      }
      if (pruneDeletedTasks(current)) dirty = true;
      if (await this.pruneRemovedMembers(current)) dirty = true;

      const verifiedMissingArtifacts: RetainedArtifact[] = [];
      const verifiedMissingRemovals: RetainedArtifact[] = [];
      for (const check of checks) {
        const member = current.members.find(
          (item) => item.sessionID === check.sessionID,
        );
        if (!member || member.status === "removed") continue;
        if (check.unknown) {
          // No evidence about the session: leave the stored status alone
          // rather than reporting a possibly busy member as idle.
          continue;
        }
        if (check.missing) {
          this.markMemberRemoved(current, member);
          // #48: proven-missing sessions owe no cleanup and must be
          // evictable — unless the inventory still lists the session, in
          // which case it is registered and never marked deleted (#43).
          if (inventory?.has(member.sessionID)) {
            verifiedMissingArtifacts.push(
              ...this.artifactsForMember(current, member),
            );
          } else {
            member.sessionDeleted = true;
            member.sessionDeletePending = undefined;
            verifiedMissingArtifacts.push(
              ...this.artifactsForMember(current, member),
            );
            verifiedMissingRemovals.push(
              this.sessionArtifact(current, member.sessionID, member.name),
            );
          }
          dirty = true;
          continue;
        }
        if (!check.session) continue;
        const usage = this.applyUsage(member, check.session);
        if (usage.dirty) {
          dirty = true;
        }
        if (usage.shouldInterrupt) {
          budgetInterrupts.push({ teamID: current.id, sessionID: member.sessionID });
        }
        if (this.reconcileStatusFromSession(member, check.session)) {
          dirty = true;
        }
      }

      // Prune again (#46/#48): newly tombstoned verified-missing members
      // are evictable now, so the bound holds when this put lands.
      if (await this.pruneRemovedMembers(current)) dirty = true;
      // Registry-first: persist protections/removals before the team record.
      if (verifiedMissingArtifacts.length > 0) {
        await this.store.putRetainedArtifacts(verifiedMissingArtifacts);
      }
      if (verifiedMissingRemovals.length > 0) {
        await this.store.removeRetainedArtifacts(verifiedMissingRemovals);
      }

      if (dirty) {
        current.updatedAt = this.now();
        await this.store.put(current);
      }
    });
    return budgetInterrupts;
  }

  /**
   * Lead-missing teardown (#34): the lead session is gone, so the team can
   * never be addressed again — but the record is still the only inventory of
   * member sessions and worktrees. Interrupt every non-removed member and
   * delete its session/worktree FIRST (outside the lock, generation-checked);
   * only then delete the record. Cleanup failures keep the record so the
   * next hydrate/resync retries instead of orphaning the artifacts.
   */
  private async cleanupLeadMissingTeam(
    teamID: string,
    generation: string,
    leadSessionID: string,
  ): Promise<void> {
    type CleanupTarget = {
      name: string;
      sessionID: string;
      worktree?: string;
      /** Removed member still owing a session deletion (#46): interrupt +
       * removeSession only — its worktree is retained, not dismantled. */
      pendingSessionDelete?: boolean;
    };
    const isCleanupTarget = (member: TeamMember): boolean =>
      member.status !== "removed" ||
      (member.sessionDeletePending === true && !member.sessionDeleted);
    const toCleanupTarget = (member: TeamMember): CleanupTarget => ({
      name: member.name,
      sessionID: member.sessionID,
      worktree: member.worktree,
      ...(member.status === "removed" && member.sessionDeletePending
        ? { pendingSessionDelete: true as const }
        : {}),
    });
    const lockedSnapshot = async (): Promise<CleanupTarget[] | undefined> => {
      return this.locks.run(teamID, async () => {
        const current = await this.store.get(teamID);
        if (
          !current ||
          current.generation !== generation ||
          current.leadSessionID !== leadSessionID
        ) {
          return undefined;
        }
        return current.members
          .filter(isCleanupTarget)
          .map(toCleanupTarget);
      });
    };

    const errors: string[] = [];
    let errorsReported = false;
    // #49 C7: report cleanup errors exactly once on every terminal return,
    // including concurrent record loss; never on delta/late loopbacks.
    const reportErrors = (): void => {
      if (errorsReported) return;
      errorsReported = true;
      if (errors.length > 0) {
        console.error(
          "[agent-teams] lead-missing member cleanup reported errors",
          errors,
        );
      }
    };

    const initial = await lockedSnapshot();
    if (!initial) {
      reportErrors();
      return;
    }

    console.error(
      `[agent-teams] lead session ${leadSessionID} is gone; interrupting and cleaning up ${initial.length} member(s) before deleting team ${teamID} record`,
      initial,
    );
    let cleanupFailed = false;
    const processed = new Set<string>();
    const seenWorktrees = new Set<string>();
    const deletedPendingSessionIDs = new Set<string>();
    // #49 C6: session deletions that failed this run leave a possibly-live
    // session in its worktree; that worktree must survive so a retry does
    // not dismantle the checkout underneath it.
    const failedSessionDeletes = new Set<string>();

    // Delta loop (mirrors disband): a spawn committing during cleanup adds
    // a member whose session/worktree would otherwise be deleted with the
    // record without ever being cleaned up. Re-snapshot after each batch
    // and loop the new members through cleanup; the final locked delete
    // re-checks inside the lock and loops back instead of deleting.
    let pending = initial;
    for (;;) {
      for (const target of pending) {
        if (processed.has(target.sessionID)) continue;
        processed.add(target.sessionID);
        try {
          await this.runtime.interrupt(target.sessionID);
        } catch (error) {
          // Interrupt failures alone do not block record deletion (mirrors
          // disband): the session is being deleted next anyway.
          errors.push(`${target.name}: interrupt failed: ${String(error)}`);
        }
      }
      for (const target of pending) {
        let sessionDeleted = false;
        try {
          await this.runtime.removeSession(target.sessionID);
          sessionDeleted = true;
        } catch (error) {
          cleanupFailed = true;
          failedSessionDeletes.add(target.sessionID);
          errors.push(
            `${target.name}: session delete failed: ${String(error)}`,
          );
        }
        if (!sessionDeleted) continue;
        if (!target.pendingSessionDelete) continue;
        deletedPendingSessionIDs.add(target.sessionID);
        // #46: persist the cleared pending state (locked commit, registry
        // first) so a briefly-kept record no longer owes this deletion.
        try {
          await this.locks.run(teamID, async () => {
            const current = await this.store.get(teamID);
            if (
              !current ||
              current.generation !== generation ||
              current.leadSessionID !== leadSessionID
            ) {
              await this.store.removeRetainedArtifacts([
                {
                  kind: "session",
                  key: target.sessionID,
                  leadSessionID,
                  name: target.name,
                  retainedAt: this.now(),
                },
              ]);
              return;
            }
            await this.store.removeRetainedArtifacts([
              this.sessionArtifact(current, target.sessionID, target.name),
            ]);
            const member = current.members.find(
              (item) => item.sessionID === target.sessionID,
            );
            if (member && !member.sessionDeleted) {
              member.sessionDeleted = true;
              member.sessionDeletePending = undefined;
              member.updatedAt = this.now();
              current.updatedAt = this.now();
              await this.pruneRemovedMembers(current);
              await this.store.put(current);
            }
          });
        } catch (error) {
          cleanupFailed = true;
          errors.push(
            `${target.name}: session deleted but could not persist cleared pending state: ${String(error)}`,
          );
        }
      }
      for (const target of pending) {
        // Pending tombstones: session deletion only (#46); their worktree
        // is retained and registered at the final delete.
        if (target.pendingSessionDelete) continue;
        // A session whose requested deletion failed this run may still be
        // live; keep its worktree for the retry (mirrors the orphan sweep's
        // #49 C6 guard).
        if (failedSessionDeletes.has(target.sessionID)) continue;
        if (!target.worktree || seenWorktrees.has(target.worktree)) continue;
        seenWorktrees.add(target.worktree);
        try {
          await this.runtime.removeWorktree(target.worktree);
        } catch (error) {
          cleanupFailed = true;
          errors.push(
            `${target.name}: worktree remove failed: ${String(error)}`,
          );
        }
      }

      const next = await lockedSnapshot();
      if (!next) {
        reportErrors();
        return;
      }
      const delta = next.filter(
        (member) => !processed.has(member.sessionID),
      );
      if (delta.length > 0) {
        pending = delta;
        continue;
      }

      if (cleanupFailed) {
        reportErrors();
        console.error(
          `[agent-teams] lead-missing cleanup incomplete for team ${teamID}; keeping the team record so cleanup can be retried on the next startup/resync`,
        );
        return;
      }

      // Final locked delete. A spawn whose commit lands between the last
      // snapshot and this lock would otherwise be deleted uncleaned, so
      // re-check inside the lock: late members loop back through cleanup
      // instead of deleting.
      const outcome = await this.locks.run(teamID, async () => {
        const current = await this.store.get(teamID);
        if (
          !current ||
          current.generation !== generation ||
          current.leadSessionID !== leadSessionID
        ) {
          return { deleted: false as const, late: undefined };
        }
        const late = current.members
          .filter(
            (member) =>
              isCleanupTarget(member) && !processed.has(member.sessionID),
          )
          .map(toCleanupTarget);
        if (late.length > 0) return { deleted: false as const, late };
        // Removed (tombstoned) members other than pending-deletion retries
        // are excluded from cleanup above, so any retained session/worktree
        // would be orphaned by this deletion. Register their surviving
        // artifacts first (#47/#48) so the sweep keeps protecting them, and
        // never silently: name them before the record goes away.
        const removed = current.members.filter(
          (member) => member.status === "removed",
        );
        if (removed.length > 0) {
          const detail = removed
            .map(
              (member) =>
                `${member.name} (session ${member.sessionID}, sessionRetained=${!member.sessionDeleted && !member.sessionDeletePending}, sessionDeletePending=${member.sessionDeletePending === true}, worktree=${member.worktree ?? "none"})`,
            )
            .join("; ");
          console.error(
            `[agent-teams] lead-missing cleanup deleting team ${teamID} record; ${removed.length} removed member(s) excluded from cleanup (orphaned if retained): ${detail}`,
          );
        }
        const survivingArtifacts = removed.flatMap((member) =>
          this.artifactsForMember(current, member, {
            deletedSessionIDs: deletedPendingSessionIDs,
          }),
        );
        if (survivingArtifacts.length > 0) {
          await this.store.putRetainedArtifacts(survivingArtifacts);
        }
        if (deletedPendingSessionIDs.size > 0) {
          await this.store.removeRetainedArtifacts(
            [...deletedPendingSessionIDs].map((sessionID) =>
              this.sessionArtifact(current, sessionID),
            ),
          );
        }
        await this.store.remove(teamID);
        this.forgetTeam(current);
        this.notifier.notify(teamID);
        return { deleted: true as const, late: undefined };
      });
      if (outcome.late) {
        pending = outcome.late;
        continue;
      }
      if (!outcome.deleted) {
        reportErrors();
        return;
      }
      reportErrors();
      return;
    }
  }

  async list(actorSessionID: string): Promise<TeamSummary> {
    try {
      return this.summary(await this.resolveTeam(actorSessionID, false));
    } catch (error) {
      if (isTeamNotFound(error)) return this.emptySummary(actorSessionID);
      throw error;
    }
  }

  async spawn(
    actorSessionID: string,
    input: SpawnInput,
    signal?: AbortSignal,
  ): Promise<{ member: TeamMember; summary: TeamSummary }> {
    assertEnabled(this.config);
    throwIfAborted(signal);
    const requestedName = optionalString(input.name, "name", {
      maxLength: 32,
    });
    const requestedAgent = optionalString(input.agent, "agent", {
      maxLength: 200,
    });
    const taskText = requireString(input.task, "task", {
      maxLength: MAX_ASSIGNMENT_LENGTH,
    }).trim();
    if (!taskText) {
      throw new TeamError("TASK_REQUIRED", "A teammate task is required.");
    }
    const requestedDescription = optionalString(input.description, "description", {
      maxLength: 500,
      allowEmpty: true,
    });
    const seedContext =
      optionalBoolean(input.seedContext, "seedContext") ?? false;
    const requestedModel = optionalModel(input.model);
    const requestedWorktree =
      optionalBoolean(input.worktree, "worktree") ?? false;
    const requestedResultSchema = optionalJsonObject(
      input.resultSchema,
      "resultSchema",
    );
    if (requestedResultSchema) {
      if (requestedResultSchema.$async === true) {
        throw new TeamError(
          "INVALID_RESULT_SCHEMA",
          "Async JSON Schemas are not supported for teammate results.",
        );
      }
      try {
        ajv.compile(requestedResultSchema);
      } catch (error) {
        throw new TeamError(
          "INVALID_RESULT_SCHEMA",
          "The provided result schema is not a valid JSON Schema.",
          { cause: String(error) },
        );
      }
    }

    const team = await this.resolveTeam(actorSessionID, true);
    const expectedGeneration = team.generation;
    const task = taskText;

    // Advisory authorization on the resolved snapshot so agent validation
    // keeps its historical precedence (lead-only before agent errors); the
    // reservation phase below re-authorizes authoritatively under the lock.
    this.requireLead(this.actorFor(team, actorSessionID));
    this.assertTeamAdmission(team, "spawning a teammate");

    // Agent validation is independent of team state and runs unlocked; the
    // team lock is no longer held across any runtime I/O in spawn (only
    // short reload/persist phases take it), so a slow or hung runtime call
    // cannot freeze every other operation for this team.
    const agentID = (requestedAgent ?? this.config.defaultAgent).trim();
    if (!agentID) {
      throw new TeamError("AGENT_REQUIRED", "A teammate agent is required.");
    }
    const agent = await this.runtime.getAgent(agentID);
    if (!agent) {
      throw new TeamError(
        "AGENT_NOT_FOUND",
        `Agent "${agentID}" is not available.`,
      );
    }
    if (agent.mode === "primary") {
      throw new TeamError(
        "AGENT_NOT_SUBAGENT",
        `Agent "${agentID}" is primary-only; choose an agent with mode "subagent" or "all".`,
      );
    }
    const missingTools = missingTeamTools(agent.permissions);
    if (missingTools.length > 0) {
      throw new TeamError(
        "AGENT_MISSING_TEAM_TOOLS",
        `Agent "${agentID}" cannot use required team tools (${missingTools.join(", ")}). Choose an agent whose permission policy allows the team tool surface, such as "general".`,
        { agent: agentID, missingTools },
      );
    }
    throwIfAborted(signal);

    // Phase 1 (locked, short): re-authorize and reserve the member name and
    // capacity slot so concurrent spawns cannot double-book either. The
    // reservation is released on every failure path below and converted to
    // the persisted member inside the commit-phase lock.
    const reservation = await this.locks.run(team.id, async () => {
      throwIfAborted(signal);
      const current = await this.reload(team.id);
      this.assertGeneration(current, expectedGeneration);
      const actor = this.actorFor(current, actorSessionID);
      this.requireLead(actor);
      this.assertTeamAdmission(current, "spawning a teammate");
      const reserved = spawnReservationSet(team.id, current.generation);
      const occupied =
        current.members.filter((member) => member.status !== "removed").length +
        reserved.size;
      if (occupied >= this.config.maxMembers) {
        throw new TeamError(
          "TEAM_FULL",
          `The team already has ${occupied} members occupying quota slots (limit ${this.config.maxMembers}); finished and failed members keep their slots until removed — remove one or raise maxMembers.`,
          { occupied, limit: this.config.maxMembers },
        );
      }
      const reservedName = requestedName
        ? validateMemberName(requestedName)
        : nextMemberName(current.members, new Set([
            ...reserved,
            ...(current.reservedNames ?? []),
          ]));
      if (
        current.members.some((member) => member.name === reservedName) ||
        reserved.has(reservedName) ||
        (current.reservedNames?.includes(reservedName) ?? false)
      ) {
        throw new TeamError(
          "MEMBER_NAME_TAKEN",
          `Teammate name "${reservedName}" is already in use, including by a removed member.`,
        );
      }
      reserved.add(reservedName);
      return { name: reservedName, generation: current.generation };
    });
    const releaseReservation = () =>
      releaseSpawnReservation(team.id, reservation.generation, reservation.name);
    const name = reservation.name;

    // Phase 2 (unlocked): seed context, worktree, and child-session creation.
    // Any failure releases the Phase 1 reservation; cleanup inside each
    // block is unchanged from the previous all-in-lock implementation.
    let parentContext: string | undefined;
    let worktree: string | undefined;
    let worktreeBranch: string | undefined;
    let created: { sessionID: string };
    try {
      // The handoff is optional and text-only. Never fail the spawn because the
      // parent transcript could not be read; fall back to a fresh assignment.
      // Read it before creating a worktree so an abort here cannot leak one.
      if (seedContext) {
        try {
          const excerpt = (
            await this.runtime.getConversationText(
              actorSessionID,
              this.config.maxSeedContextChars,
              signal,
            )
          )?.trim();
          if (excerpt) {
            parentContext = excerpt.slice(0, this.config.maxSeedContextChars);
          }
        } catch {
          // Context seeding is best-effort; the assignment is still complete.
        }
        throwIfAborted(signal);
      }

      if (requestedWorktree) {
        try {
          const createdWorktree = await this.runtime.createWorktree(
            worktreeName(team, name),
            signal,
          );
          worktree = createdWorktree.directory;
          worktreeBranch = createdWorktree.branch;
        } catch (error) {
          if (signal?.aborted) {
            throw new TeamError(
              "ABORTED",
              `Worktree creation for teammate "${name}" was aborted.`,
            );
          }
          throw new TeamError(
            "WORKTREE_CREATE_FAILED",
            `Could not create an isolated worktree for teammate "${name}".`,
            { cause: String(error) },
          );
        }
        if (signal?.aborted) {
          const worktreeRemoveError = await this.removeWorktreeBestEffort(worktree);
          throw new TeamError("ABORTED", "Teammate creation was aborted.", {
            worktree,
            ...(worktreeRemoveError ? { worktreeRemoveError } : {}),
          });
        }
      }

      try {
        created = await this.runtime.createChild({
          parentID: team.leadSessionID,
          agent: agentID,
          title: `Team ${name}: ${task.slice(0, 80)}`,
          model: requestedModel,
          ...(worktree ? { location: { directory: worktree } } : {}),
          signal,
        });
      } catch (error) {
        const worktreeRemoveError = worktree
          ? await this.removeWorktreeBestEffort(worktree)
          : undefined;
        if (signal?.aborted) {
          throw new TeamError("ABORTED", "Teammate creation was aborted.", {
            ...(worktree ? { worktree } : {}),
            ...(worktreeRemoveError ? { worktreeRemoveError } : {}),
          });
        }
        throw new TeamError(
          "SESSION_CREATE_FAILED",
          `Could not create a session for teammate "${name}".`,
          {
            ...(worktree ? { worktree } : {}),
            ...(worktreeRemoveError ? { worktreeRemoveError } : {}),
            cause: String(error),
          },
        );
      }
    } catch (error) {
      releaseReservation();
      throw error;
    }

    const member: TeamMember = {
      name,
      sessionID: created.sessionID,
      agent: agentID,
      model: requestedModel,
      description: requestedDescription?.trim() || task.slice(0, 160),
      status: "starting",
      createdAt: this.now(),
      updatedAt: this.now(),
      cost: 0,
      tokens: {
        input: 0,
        output: 0,
        reasoning: 0,
        cacheRead: 0,
        cacheWrite: 0,
      },
      usageUpdatedAt: this.now(),
      ...(worktree ? { worktree } : {}),
      ...(worktreeBranch ? { worktreeBranch } : {}),
      ...(requestedResultSchema
        ? { resultSchema: requestedResultSchema }
        : {}),
      ...(parentContext
        ? {
            seededContext: true,
            contextSeedChars: parentContext.length,
          }
        : {}),
    };

    // Phase 3 (locked, short): persist the starting member. Revalidation
    // failures (team changed incarnation, slot/name taken meanwhile) and
    // store failures compensate the just-created session and worktree
    // outside the lock, as before.
    let committedTeam: TeamRecord;
    try {
      committedTeam = await this.locks.run(team.id, async () => {
        const current = await this.reload(team.id);
        this.assertGeneration(current, expectedGeneration);
        const actor = this.actorFor(current, actorSessionID);
        this.requireLead(actor);
        const reserved = spawnReservationSet(team.id, current.generation);
        const occupied =
          current.members.filter((item) => item.status !== "removed").length +
          Math.max(0, reserved.size - 1);
        if (occupied >= this.config.maxMembers) {
          throw new TeamError(
            "TEAM_FULL",
            `The team already has ${occupied} members occupying quota slots (limit ${this.config.maxMembers}); finished and failed members keep their slots until removed — remove one or raise maxMembers.`,
            { occupied, limit: this.config.maxMembers },
          );
        }
        if (
          current.members.some((item) => item.name === name) ||
          (current.reservedNames?.includes(name) ?? false)
        ) {
          throw new TeamError(
            "MEMBER_NAME_TAKEN",
            `Teammate name "${name}" is already in use, including by a removed member.`,
          );
        }
        await this.pruneRemovedMembers(current);
        current.members.push(member);
        current.updatedAt = this.now();
        await this.store.put(current);
        this.indexTeam(current);
        // Convert the reservation into the persisted member atomically, so
        // the name and slot never look free between the two states.
        reserved.delete(name);
        if (reserved.size === 0) {
          spawnReservations.delete(reservationKey(team.id, current.generation));
        }
        return current;
      });
    } catch (error) {
      let sessionRemoveError: string | undefined;
      try {
        // No abort signal: cleanup must still work for an aborted spawn.
        await this.runtime.removeSession(member.sessionID);
      } catch (caught) {
        // The recovery failure is secondary; the original error is reported.
        sessionRemoveError = String(caught);
      }
      const worktreeRemoveError = worktree
        ? await this.removeWorktreeBestEffort(worktree)
        : undefined;
      releaseReservation();
      if (error instanceof TeamError) {
        // Preserve the typed failure, but do not swallow compensation errors.
        throw new TeamError(error.code, error.message, {
          ...error.details,
          ...(worktree ? { worktree } : {}),
          ...(sessionRemoveError ? { sessionRemoveError } : {}),
          ...(worktreeRemoveError ? { worktreeRemoveError } : {}),
        });
      }
      throw new TeamError(
        "SPAWN_STORE_FAILED",
        `Teammate "${name}" was created but could not be persisted; child-session and worktree cleanup was attempted.`,
        {
          sessionID: member.sessionID,
          ...(worktree ? { worktree } : {}),
          ...(sessionRemoveError ? { sessionRemoveError } : {}),
          ...(worktreeRemoveError ? { worktreeRemoveError } : {}),
          cause: String(error),
        },
      );
    }

    // Phase 4 (unlocked): deliver the assignment, send-style. Revalidate the
    // persisted starting member first so a member removed (or a team that
    // changed incarnation) since commit is never prompted. The prompt ID is
    // unchanged, so a retry of this phase cannot double-deliver.
    let promptError: TeamError | null = null;
    const promptTarget = await this.store.get(team.id);
    const targetValid =
      promptTarget !== undefined &&
      promptTarget.generation === expectedGeneration &&
      promptTarget.members.some(
        (item) =>
          item.sessionID === member.sessionID &&
          item.name === name &&
          item.status === "starting",
      );
    if (!targetValid) {
      promptError = new TeamError(
        "SPAWN_PROMPT_FAILED",
        `Teammate "${name}" was created but its assignment could not be delivered.`,
        { sessionID: member.sessionID },
      );
    } else {
      try {
        await this.runtime.prompt({
          sessionID: member.sessionID,
          id: promptID(committedTeam.id, committedTeam.generation, `assignment_${member.sessionID}`),
          text: memberPrompt(committedTeam, member, task, parentContext),
          delivery: "queue",
          resume: true,
          metadata: { teamID: committedTeam.id, teamMessage: "assignment" },
          signal,
        });
      } catch (error) {
        promptError = signal?.aborted
          ? new TeamError(
              "ABORTED",
              `Teammate "${name}" was created but its assignment was aborted.`,
              { sessionID: member.sessionID },
            )
          : new TeamError(
              "SPAWN_PROMPT_FAILED",
              `Teammate "${name}" was created but its assignment could not be delivered.`,
              { sessionID: member.sessionID, cause: String(error) },
            );
      }
    }

    // Phase 5 (locked, short): finalize from the prompt outcome. Only a
    // still-starting member transitions; an event-driven status or a
    // removal that landed during the unlocked prompt is left alone.
    let finalized: { member: TeamMember; summary: TeamSummary };
    try {
      finalized = await this.locks.run(team.id, async () => {
        const current = await this.reload(team.id);
        this.assertGeneration(current, expectedGeneration);
        const target = current.members.find(
          (item) => item.sessionID === member.sessionID,
        );
        if (!target) {
          throw new TeamError(
            "SPAWN_PROMPT_FAILED",
            `Teammate "${name}" was created but its assignment could not be delivered.`,
            { sessionID: member.sessionID },
          );
        }
        if (target.status === "starting") {
          target.status = promptError ? "failed" : "running";
          target.updatedAt = this.now();
          current.updatedAt = this.now();
          await this.store.put(current);
          this.notifier.notify(current.id);
        }
        return { member: target, summary: this.summary(current) };
      });
    } catch (error) {
      if (promptError) throw promptError;
      throw error;
    }
    if (promptError) throw promptError;
    if (finalized.member.status === "removed") {
      throw new TeamError(
        "SPAWN_PROMPT_FAILED",
        `Teammate "${name}" was removed before its assignment completed.`,
        { sessionID: member.sessionID },
      );
    }
    return finalized;
  }

  async send(
    actorSessionID: string,
    input: SendInput,
    signal?: AbortSignal,
  ): Promise<{ messageID: string; to: string; summary: TeamSummary }> {
    assertEnabled(this.config);
    throwIfAborted(signal);
    const to = requireString(input.to, "to", { maxLength: 64 });
    const rawText = requireString(input.message, "message");
    const delivery = optionalEnum(
      input.delivery,
      ["steer", "queue"] as const,
      "delivery",
    );
    // Cheap input validation first, so callers fix the message they sent
    // rather than a downstream budget/target refusal.
    const text = rawText.trim();
    if (!text) {
      throw new TeamError("MESSAGE_REQUIRED", "Message text cannot be empty.");
    }
    const bytes = new TextEncoder().encode(text).length;
    if (bytes > this.config.maxMessageBytes) {
      throw new TeamError(
        "MESSAGE_TOO_LARGE",
        `Message is ${bytes} bytes; the limit is ${this.config.maxMessageBytes}.`,
      );
    }
    const team = await this.resolveTeam(actorSessionID, false);
    const expectedGeneration = team.generation;
    const initialTarget = this.resolveTarget(team, to);
    const initialActor = this.actorFor(team, actorSessionID);
    if (initialTarget.sessionID === initialActor.sessionID) {
      throw new TeamError("MESSAGE_TO_SELF", "Cannot send a message to yourself.");
    }
    // Team-budget admission is checked before the per-member cap so the
    // reported code is consistent across every new-work path (#73).
    if (initialTarget.name !== "lead") {
      this.assertTeamAdmission(team, "sending work to a teammate");
    }
    this.assertTargetBudget(team, initialTarget.name);

    const stored = await this.locks.run(team.id, async () => {
      const current = await this.reload(team.id);
      this.assertGeneration(current, expectedGeneration);
      const actor = this.actorFor(current, actorSessionID);
      const currentTarget = this.resolveTarget(current, to);
      if (currentTarget.sessionID === actor.sessionID) {
        throw new TeamError("MESSAGE_TO_SELF", "Cannot send a message to yourself.");
      }
      if (currentTarget.name !== "lead") {
        this.assertTeamAdmission(current, "sending work to a teammate");
      }
      this.assertTargetBudget(current, currentTarget.name);
      this.assertTargetQueueSpace(current, currentTarget);
      const id = `msg-${current.nextMessageNumber}`;
      current.nextMessageNumber += 1;
      current.messages.push({
        id,
        from: { sessionID: actor.sessionID, name: actor.name },
        to: { sessionID: currentTarget.sessionID, name: currentTarget.name },
        text,
        status: "queued",
        createdAt: this.now(),
        delivery: delivery ?? this.config.defaultDelivery,
      });
      current.messages = pruneMessages(current.messages, this.config.maxMessages);
      current.updatedAt = this.now();
      await this.store.put(current);
      const targetMember =
        currentTarget.name === "lead"
          ? undefined
          : this.findActiveMember(current, currentTarget.name);
      return {
        messageID: id,
        generation: current.generation,
        targetName: currentTarget.name,
        targetSessionID: currentTarget.sessionID,
        text,
        senderName: actor.name,
        senderSessionID: actor.sessionID,
        delivery: delivery ?? this.config.defaultDelivery,
        // Idle (or not-yet-running) targets are resumed by the prompt;
        // the lead is always resumable.
        resume:
          currentTarget.name === "lead" || targetMember?.status !== "running",
      };
    });

    return this.deliverStoredMessage(team, stored, signal);
  }

  /**
   * Unlocked delivery tail shared by `send` and `resendMessage`: revalidate
   * the target, prompt with the stable per-message prompt ID, and mark the
   * stored record. When a mark fails, errors carry the record's actual
   * stored status (read back) instead of a guess.
   */
  private async deliverStoredMessage(
    team: TeamRecord,
    stored: {
      messageID: string;
      generation: string;
      targetName: string;
      targetSessionID: string;
      text: string;
      senderName: string;
      senderSessionID: string;
      delivery: Delivery;
      resume: boolean;
    },
    signal?: AbortSignal,
  ): Promise<{ messageID: string; to: string; summary: TeamSummary }> {
    const failureDetails = async (
      marked: boolean,
    ): Promise<Record<string, unknown>> => ({
      messageID: stored.messageID,
      target: stored.targetName,
      ...(marked
        ? {}
        : {
            storedStatus: await this.storedMessageStatus(
              team.id,
              stored.generation,
              stored.messageID,
            ),
          }),
    });

    const beforePrompt = await this.store.get(team.id);
    const targetStillValid =
      beforePrompt !== undefined &&
      beforePrompt.generation === stored.generation &&
      (stored.targetName === "lead"
        ? beforePrompt.leadSessionID === stored.targetSessionID
        : this.findActiveMember(beforePrompt, stored.targetName)?.sessionID ===
          stored.targetSessionID);
    if (!targetStillValid) {
      const markedFailed = await this.markMessage(
        team.id,
        stored.generation,
        stored.messageID,
        "failed",
      );
      throw new TeamError(
        "MESSAGE_DELIVERY_FAILED",
        `Message "${stored.messageID}" was stored but the target changed before delivery.`,
        await failureDetails(markedFailed),
      );
    }

    try {
      await this.runtime.prompt({
        sessionID: stored.targetSessionID,
        id: promptID(team.id, stored.generation, stored.messageID),
        text: `Agent ${stored.senderName} sent a message:\n\n${stored.text}`,
        delivery: stored.delivery,
        resume: stored.resume,
        metadata: {
          teamID: team.id,
          teamGeneration: stored.generation,
          teamMessageID: stored.messageID,
          senderSessionID: stored.senderSessionID,
          senderName: stored.senderName,
        },
        signal,
      });
    } catch (error) {
      const markedFailed = await this.markMessage(
        team.id,
        stored.generation,
        stored.messageID,
        "failed",
      );
      this.notifier.notify(team.id);
      const details = await failureDetails(markedFailed);
      if (signal?.aborted) {
        throw new TeamError(
          "ABORTED",
          `Message "${stored.messageID}" was stored but delivery was aborted.`,
          details,
        );
      }
      throw new TeamError(
        "MESSAGE_DELIVERY_FAILED",
        `Message "${stored.messageID}" was stored but could not be delivered to "${stored.targetName}".`,
        { ...details, cause: String(error) },
      );
    }

    const marked = await this.markMessage(
      team.id,
      stored.generation,
      stored.messageID,
      "delivered",
    );
    this.notifier.notify(team.id);
    if (!marked) {
      // Defence in depth (#50): a concurrent delivery of the same message
      // may have already marked it delivered. That is success, not a
      // removal race — do not report the misleading removal failure.
      const storedStatus = await this.storedMessageStatus(
        team.id,
        stored.generation,
        stored.messageID,
      );
      if (storedStatus === "delivered") {
        const current = await this.store.get(team.id);
        return {
          messageID: stored.messageID,
          to: stored.targetName,
          summary: this.summary(current ?? team),
        };
      }
      throw new TeamError(
        "MESSAGE_DELIVERY_FAILED",
        `Message "${stored.messageID}" reached the inbox but its delivery record changed (team removed or member removed).`,
        await failureDetails(false),
      );
    }
    const current = await this.store.get(team.id);
    return {
      messageID: stored.messageID,
      to: stored.targetName,
      summary: this.summary(current ?? team),
    };
  }

  /** Actual stored status of a message, or "absent" if the record is gone. */
  private async storedMessageStatus(
    teamID: string,
    generation: string,
    messageID: string,
  ): Promise<string> {
    const team = await this.store.get(teamID);
    if (!team || team.generation !== generation) return "absent";
    return (
      team.messages.find((item) => item.id === messageID)?.status ?? "absent"
    );
  }

  /**
   * Retry delivery of a stored failed/queued message under its ORIGINAL
   * message ID and prompt ID, so host inbox dedup can collapse an
   * accept-then-error first attempt instead of delivering a duplicate.
   * Only the original sender or the lead may resend.
   */
  async resendMessage(
    actorSessionID: string,
    rawMessageID: string,
    options?: { delivery?: SendInput["delivery"]; signal?: AbortSignal },
  ): Promise<{ messageID: string; to: string; summary: TeamSummary }> {
    assertEnabled(this.config);
    throwIfAborted(options?.signal);
    const messageID = requireString(rawMessageID, "messageID", {
      maxLength: 128,
    });
    const delivery = optionalEnum(
      options?.delivery,
      ["steer", "queue"] as const,
      "delivery",
    );
    const team = await this.resolveTeam(actorSessionID, false);
    const expectedGeneration = team.generation;

    // Serialize concurrent resends of the same message (#50): a second
    // caller waits here, then re-checks the stored status under the team
    // lock and takes the MESSAGE_ALREADY_DELIVERED guard (or re-prompts
    // after a failed first attempt) instead of issuing a duplicate
    // prompt. The per-message key is distinct from the team.id lock used
    // by markMessage (no reentrancy into the same key), and lock order is
    // always resend -> team, so this cannot self-deadlock. The default
    // acquire timeout applies.
    return this.locks.run(
      `resend:${team.id}:${expectedGeneration}:${messageID}`,
      async () => {
        const stored = await this.locks.run(team.id, async () => {
          const current = await this.reload(team.id);
          this.assertGeneration(current, expectedGeneration);
          const actor = this.actorFor(current, actorSessionID);
          const message = current.messages.find(
            (item) => item.id === messageID,
          );
          if (!message) {
            throw new TeamError(
              "MESSAGE_NOT_FOUND",
              `Message "${messageID}" was not found or was pruned.`,
            );
          }
          if (!actor.isLead && message.from.sessionID !== actorSessionID) {
            throw new TeamError(
              "MESSAGE_FORBIDDEN",
              `Only the original sender or the lead may resend message "${messageID}".`,
            );
          }
          if (message.status === "delivered") {
            throw new TeamError(
              "MESSAGE_ALREADY_DELIVERED",
              `Message "${messageID}" was already delivered.`,
            );
          }
          const targetValid =
            message.to.name === "lead"
              ? current.leadSessionID === message.to.sessionID
              : this.findActiveMember(current, message.to.name)?.sessionID ===
                message.to.sessionID;
          if (!targetValid) {
            message.status = "failed";
            current.updatedAt = this.now();
            await this.store.put(current);
            throw new TeamError(
              "MESSAGE_DELIVERY_FAILED",
              `Message "${messageID}" was stored but the target changed before delivery.`,
              { messageID, target: message.to.name },
            );
          }
          if (message.to.name !== "lead") {
            this.assertTeamAdmission(current, "resending work to a teammate");
          }
          this.assertTargetBudget(current, message.to.name);
          if (message.status === "failed") {
            this.assertTargetQueueSpace(current, message.to);
            message.status = "queued";
            current.updatedAt = this.now();
            await this.store.put(current);
          }
          const targetMember =
            message.to.name === "lead"
              ? undefined
              : this.findActiveMember(current, message.to.name);
          return {
            messageID: message.id,
            generation: current.generation,
            targetName: message.to.name,
            targetSessionID: message.to.sessionID,
            text: message.text,
            senderName: message.from.name,
            senderSessionID: message.from.sessionID,
            // Preserve the original delivery mode unless the resend overrides it.
            delivery:
              delivery ?? message.delivery ?? this.config.defaultDelivery,
            resume:
              message.to.name === "lead" || targetMember?.status !== "running",
          };
        });

        return this.deliverStoredMessage(team, stored, options?.signal);
      },
    );
  }

  async wait(
    actorSessionID: string,
    timeoutMsOrOptions: number | WaitOptions | undefined,
    signal?: AbortSignal,
  ): Promise<WaitResult> {
    const options: WaitOptions =
      typeof timeoutMsOrOptions === "object" && timeoutMsOrOptions !== null
        ? timeoutMsOrOptions
        : { timeoutMs: timeoutMsOrOptions };
    const requestedTimeout = optionalInteger(options.timeoutMs, "timeoutMs", {
      min: WAIT_TIMEOUT_MIN_MS,
      max: WAIT_TIMEOUT_MAX_MS,
    });
    const until: WaitUntil =
      optionalEnum(
        options.until,
        ["any", "all_idle", "member_idle", "task_completed", "all_tasks_completed"] as const,
        "until",
      ) ?? "any";
    const memberName =
      until === "member_idle"
        ? requireString(options.member, "member", { maxLength: 32 })
        : undefined;
    const taskID =
      until === "task_completed"
        ? requireString(options.taskId, "taskId", { maxLength: 128 })
        : undefined;

    const knownTeamID = this.sessionIndex.get(actorSessionID);
    const initialVersion =
      knownTeamID !== undefined
        ? this.notifier.version(knownTeamID)
        : undefined;
    const team = await this.resolveTeam(actorSessionID, false);
    const timeout =
      requestedTimeout ??
      Math.min(
        WAIT_TIMEOUT_MAX_MS,
        Math.max(WAIT_TIMEOUT_MIN_MS, this.config.waitTimeoutMs),
      );

    // Validate predicate targets up front so a typo fails immediately
    // instead of burning the whole timeout.
    if (memberName !== undefined && !team.members.some((m) => m.name === memberName)) {
      throw new TeamError("MEMBER_NOT_FOUND", `Unknown teammate "${memberName}".`);
    }
    if (taskID !== undefined && !findTask(team, taskID)) {
      throw new TeamError("TASK_NOT_FOUND", `Task "${taskID}" not found.`);
    }

    if (until === "any") {
      const version =
        initialVersion !== undefined && knownTeamID === team.id
          ? initialVersion
          : this.notifier.version(team.id);
      const outcome = await this.notifier.wait(team.id, timeout, signal, version);
      const current = await this.reloadWaitTeam(team, actorSessionID);
      return {
        timedOut: outcome === "timeout",
        aborted: outcome === "aborted",
        satisfied: outcome === "signaled",
        team: this.summary(current),
      };
    }

    // Predicate wait: loop on notifier wakes inside this call until the
    // condition holds, the deadline passes, or the caller aborts. Elapsed
    // time uses the real clock (the injected domain clock may be frozen).
    const startedAt = Date.now();
    let current = team;
    for (;;) {
      if (waitSatisfied(current, until, memberName, taskID)) {
        return {
          timedOut: false,
          aborted: false,
          satisfied: true,
          team: this.summary(current),
        };
      }
      const remaining = timeout - (Date.now() - startedAt);
      if (remaining <= 0) {
        return {
          timedOut: true,
          aborted: false,
          satisfied: false,
          team: this.summary(current),
        };
      }
      const version = this.notifier.version(team.id);
      const outcome = await this.notifier.wait(team.id, remaining, signal, version);
      current = await this.reloadWaitTeam(team, actorSessionID);
      if (outcome === "aborted") {
        return {
          timedOut: false,
          aborted: true,
          satisfied: false,
          team: this.summary(current),
        };
      }
      if (outcome === "timeout") {
        // timedOut implies not satisfied, even if the predicate flipped
        // during the final reload; the caller re-waits to observe it.
        return {
          timedOut: true,
          aborted: false,
          satisfied: false,
          team: this.summary(current),
        };
      }
    }
  }

  private async reloadWaitTeam(
    team: TeamRecord,
    actorSessionID: string,
  ): Promise<TeamRecord> {
    const current = await this.store.get(team.id);
    if (!current) {
      throw new TeamError("TEAM_NOT_FOUND", `Team "${team.id}" no longer exists.`);
    }
    if (current.generation !== team.generation) {
      throw new TeamError(
        "TEAM_GENERATION_CHANGED",
        "The team was disbanded or re-created while waiting. Re-read the team.",
      );
    }
    this.assertTeamActor(current, actorSessionID);
    return current;
  }

  async listMessages(
    actorSessionID: string,
    filter?: { id?: string; status?: MessageStatus; limit?: number },
  ): Promise<{ messages: Array<TeamMessage & { textTruncated?: true }>; total: number }> {
    const id = optionalString(filter?.id, "id", { maxLength: 128 });
    const status = optionalEnum(
      filter?.status,
      ["queued", "delivered", "failed"] as const,
      "status",
    );
    const requestedLimit = optionalInteger(filter?.limit, "limit", {
      min: 1,
      max: 100,
    });
    let team: TeamRecord;
    try {
      team = await this.resolveTeam(actorSessionID, false);
    } catch (error) {
      if (isTeamNotFound(error) && !id) {
        return { messages: [], total: 0 };
      }
      throw error;
    }
    if (id) {
      const message = team.messages.find((item) => item.id === id);
      if (!message) {
        throw new TeamError(
          "MESSAGE_NOT_FOUND",
          `Message "${id}" was not found or was pruned.`,
        );
      }
      return { messages: [message], total: 1 };
    }

    const filtered = status
      ? team.messages.filter((item) => item.status === status)
      : team.messages;
    const limit = requestedLimit ?? 20;
    const messages = filtered.slice(-limit).map((message) => {
      if (message.text.length <= 2_000) return message;
      return {
        ...message,
        text: `${message.text.slice(0, 1_997)}...`,
        textTruncated: true as const,
      };
    });
    return { messages, total: filtered.length };
  }

  async interrupt(
    actorSessionID: string,
    rawTarget: string,
    signal?: AbortSignal,
    generation?: string,
  ): Promise<{ member: TeamMember; interrupted: boolean; summary: TeamSummary }> {
    throwIfAborted(signal);
    const targetName = requireString(rawTarget, "to", { maxLength: 32 });
    const team = await this.resolveTeam(actorSessionID, false);
    if (generation && generation !== team.generation) {
      throw new TeamError(
        "TEAM_GENERATION_CHANGED",
        "The team was disbanded or re-created. Re-read the roster and retry.",
      );
    }
    const expectedGeneration = team.generation;
    const actor = this.actorFor(team, actorSessionID);
    this.requireLead(actor);
    const member = this.findActiveMember(team, targetName);
    if (!member) {
      throw new TeamError("MEMBER_NOT_FOUND", `Unknown teammate "${targetName}".`);
    }
    let interrupted: boolean;
    try {
      const result = await this.runtime.interrupt(member.sessionID, signal);
      interrupted = result.interrupted;
    } catch (error) {
      if (signal?.aborted) {
        throw new TeamError("ABORTED", "Interrupt was aborted.");
      }
      throw new TeamError(
        "INTERRUPT_FAILED",
        `Could not interrupt teammate "${targetName}".`,
        { cause: String(error) },
      );
    }
    return this.locks.run(team.id, async () => {
      const current = await this.reload(team.id);
      this.assertGeneration(current, expectedGeneration);
      const target = current.members.find(
        (item) => item.sessionID === member.sessionID,
      );
      if (!target || target.status === "removed") {
        throw new TeamError("MEMBER_NOT_FOUND", `Unknown teammate "${targetName}".`);
      }
      if (interrupted) {
        target.status = "inactive";
        target.updatedAt = this.now();
        if (target.lastError) target.lastError = undefined;
        current.updatedAt = this.now();
        await this.store.put(current);
      }
      this.notifier.notify(current.id);
      return { member: target, interrupted, summary: this.summary(current) };
    });
  }

  async removeMember(
    actorSessionID: string,
    rawTarget: string,
    options?: {
      signal?: AbortSignal;
      deleteSession?: boolean;
      removeWorktree?: boolean;
      generation?: string;
    },
  ): Promise<{
    member: TeamMember;
    releasedTasks: string[];
    failedMessages: number;
    interruptError?: string;
    sessionDeleteError?: string;
    worktreeRemoved?: string;
    worktreeRemoveError?: string;
    summary: TeamSummary;
  }> {
    throwIfAborted(options?.signal);
    const targetName = requireString(rawTarget, "name", { maxLength: 32 });
    const team = await this.resolveTeam(actorSessionID, false);
    if (options?.generation && options.generation !== team.generation) {
      throw new TeamError(
        "TEAM_GENERATION_CHANGED",
        "The team was disbanded or re-created. Re-read the roster and retry.",
      );
    }
    const expectedGeneration = team.generation;
    this.requireLead(this.actorFor(team, actorSessionID));
    const snapshot = team.members.find((item) => item.name === targetName);
    if (!snapshot) {
      throw new TeamError("MEMBER_NOT_FOUND", `Unknown teammate "${targetName}".`);
    }
    // Re-removing an already-removed member is a cleanup retry: it is only
    // allowed while cleanup is still owed (pending session deletion, a
    // not-yet-deleted session requested now, or a worktree requested now).
    const alreadyRemoved = snapshot.status === "removed";
    const cleanupOwed =
      snapshot.sessionDeletePending === true ||
      (options?.deleteSession === true && !snapshot.sessionDeleted) ||
      (options?.removeWorktree === true && snapshot.worktree !== undefined);
    if (alreadyRemoved && !cleanupOwed) {
      throw new TeamError("MEMBER_NOT_FOUND", `Unknown teammate "${targetName}".`);
    }

    let interruptError: string | undefined;
    if (!alreadyRemoved) {
      try {
        await this.runtime.interrupt(snapshot.sessionID, options?.signal);
      } catch (error) {
        // Removal is still correct when the session is already gone.
        interruptError = String(error);
      }
    }

    throwIfAborted(options?.signal);

    let worktreeRemoved: string | undefined;
    let worktreeRemoveError: string | undefined;
    const removed = await this.locks.run(team.id, async () => {
      const current = await this.reload(team.id);
      this.assertGeneration(current, expectedGeneration);
      this.requireLead(this.actorFor(current, actorSessionID));
      const member = current.members.find(
        (item) => item.sessionID === snapshot.sessionID,
      );
      if (!member) {
        throw new TeamError("MEMBER_NOT_FOUND", `Unknown teammate "${targetName}".`);
      }
      const cleanup =
        member.status === "removed"
          ? { releasedTasks: [] as string[], failedMessages: 0 }
          : this.markMemberRemoved(current, member);
      if (options?.deleteSession && !member.sessionDeleted) {
        member.sessionDeletePending = true;
      }
      // Registry-first (#46/#47/#48): protect the retained/pending session
      // and any worktree before the tombstone record (which the prune may
      // immediately evict) is persisted.
      const artifacts = this.artifactsForMember(current, member);
      if (artifacts.length > 0) {
        await this.store.putRetainedArtifacts(artifacts);
      }
      await this.pruneRemovedMembers(current);
      current.updatedAt = this.now();
      await this.store.put(current);
      this.notifier.notify(current.id);
      return {
        member,
        cleanup,
        pendingWorktree:
          options?.removeWorktree && member.worktree
            ? member.worktree
            : undefined,
        summary: this.summary(current),
      };
    });

    // Post-commit re-interrupt (#36): an in-flight delivery that passed its
    // target revalidation before the tombstone committed may still prompt
    // this member's retained session. Interrupting again AFTER the commit,
    // outside the lock and before worktree/session cleanup, stops that turn.
    if (!alreadyRemoved) {
      try {
        await this.runtime.interrupt(
          removed.member.sessionID,
          options?.signal,
        );
      } catch (error) {
        if (!interruptError) interruptError = String(error);
      }
    }

    if (removed.pendingWorktree && !options?.signal?.aborted) {
      try {
        await this.runtime.removeWorktree(
          removed.pendingWorktree,
          options?.signal,
        );
        worktreeRemoved = removed.pendingWorktree;
        removed.member.worktree = undefined;
        const refreshed = await this.locks.run(team.id, async () => {
          const current = await this.store.get(team.id);
          if (!current) return undefined;
          // Confirmed removal: unregister before the team-record put (#48).
          await this.store.removeRetainedArtifacts([
            this.worktreeArtifact(current, worktreeRemoved!, removed.member.name),
          ]);
          const member = current.members.find(
            (item) => item.sessionID === removed.member.sessionID,
          );
          if (member && member.worktree === worktreeRemoved) {
            member.worktree = undefined;
            member.updatedAt = this.now();
            current.updatedAt = this.now();
            await this.pruneRemovedMembers(current);
            await this.store.put(current);
          }
          return this.summary(current);
        });
        if (refreshed) removed.summary = refreshed;
      } catch (error) {
        worktreeRemoveError = String(error);
      }
    }

    let sessionDeleteError: string | undefined;
    if (
      (options?.deleteSession || removed.member.sessionDeletePending) &&
      !options?.signal?.aborted &&
      !removed.member.sessionDeleted
    ) {
      try {
        await this.runtime.removeSession(removed.member.sessionID, options?.signal);
        removed.member.sessionDeleted = true;
        removed.member.sessionDeletePending = undefined;
        const refreshed = await this.locks.run(team.id, async () => {
          const current = await this.store.get(team.id);
          if (!current) return undefined;
          // Confirmed deletion: unregister before the team-record put, and
          // prune here so the bound holds when removeMember returns (#46).
          await this.store.removeRetainedArtifacts([
            this.sessionArtifact(current, removed.member.sessionID, removed.member.name),
          ]);
          const member = current.members.find(
            (item) => item.sessionID === removed.member.sessionID,
          );
          if (member && !member.sessionDeleted) {
            member.sessionDeleted = true;
            member.sessionDeletePending = undefined;
            member.updatedAt = this.now();
            current.updatedAt = this.now();
            await this.pruneRemovedMembers(current);
            await this.store.put(current);
          }
          return this.summary(current);
        });
        if (refreshed) removed.summary = refreshed;
      } catch (error) {
        // sessionDeletePending stays set in the tombstone record, so the
        // deletion can be retried with team_remove or team_disband.
        sessionDeleteError = String(error);
      }
    }

    return {
      member: removed.member,
      ...removed.cleanup,
      ...(interruptError ? { interruptError } : {}),
      ...(sessionDeleteError ? { sessionDeleteError } : {}),
      ...(worktreeRemoved ? { worktreeRemoved } : {}),
      ...(worktreeRemoveError ? { worktreeRemoveError } : {}),
      summary: removed.summary,
    };
  }

  async disband(
    actorSessionID: string,
    options?: {
      signal?: AbortSignal;
      deleteSessions?: boolean;
      removeWorktrees?: boolean;
      generation?: string;
    },
  ): Promise<{
    teamID: string;
    members: number;
    interrupted: string[];
    deletedSessions: string[];
    removedWorktrees: string[];
    errors: string[];
  }> {
    throwIfAborted(options?.signal);
    const team = await this.resolveTeam(actorSessionID, false);
    if (options?.generation && options.generation !== team.generation) {
      throw new TeamError(
        "TEAM_GENERATION_CHANGED",
        "The team was disbanded or re-created. Re-read the roster and retry.",
      );
    }
    const expectedGeneration = team.generation;
    this.requireLead(this.actorFor(team, actorSessionID));

    const interrupted: string[] = [];
    const interruptedNames = new Set<string>();
    const errors: string[] = [];
    const deletedSessions: string[] = [];
    const removedWorktrees: string[] = [];
    // Identity-tracked successes (#47): survivors at the final delete are
    // everyone else; these two artifacts are unregistered there instead.
    const deletedSessionIDs = new Set<string>();
    const removedWorktreeKeys = new Set<string>();
    const seenWorktrees = new Set<string>();
    const processed = new Set<string>();
    // #49 C6: members whose requested session deletion failed this run keep
    // their worktrees; the directory is not dismantled under a possibly-live
    // session, and the kept record makes the disband retryable.
    const failedSessionDeletes = new Set<string>();
    let cleanupFailed = false;

    const lockedSnapshot = async (): Promise<TeamMember[]> => {
      return this.locks.run(team.id, async () => {
        const current = await this.reload(team.id);
        this.assertGeneration(current, expectedGeneration);
        this.requireLead(this.actorFor(current, actorSessionID));
        return [...current.members];
      });
    };

    // Cleanup runs BEFORE the team record is deleted, so an abort or a
    // cleanup failure leaves the record (the only inventory of sessions
    // and worktrees to clean) intact and the disband retryable. Members
    // spawned during cleanup are picked up by the delta loop, including
    // a spawn whose commit lands inside the final locked delete (the
    // delete re-checks inside the lock and loops back instead); a spawn
    // committing after the delete fails its own generation revalidation
    // against the gone record. Session deletion is idempotent (the
    // runtime adapter treats not-found as success).
    let pending = await lockedSnapshot();
    for (;;) {
      for (const member of pending) {
        if (processed.has(member.sessionID)) continue;
        processed.add(member.sessionID);
        if (member.status === "removed") continue;
        try {
          const result = await this.runtime.interrupt(
            member.sessionID,
            options?.signal,
          );
          if (result.interrupted && !interruptedNames.has(member.name)) {
            interrupted.push(member.name);
            interruptedNames.add(member.name);
          }
        } catch (error) {
          errors.push(`${member.name}: ${String(error)}`);
        }
      }
      throwIfAborted(options?.signal);

      if (options?.deleteSessions) {
        for (const member of pending) {
          // Removed members are included: their sessions were deleted only
          // if actually requested (sessionDeleted), never by assumption.
          if (member.sessionDeleted) continue;
          try {
            await this.runtime.removeSession(member.sessionID, options.signal);
            deletedSessions.push(member.name);
            deletedSessionIDs.add(member.sessionID);
          } catch (error) {
            cleanupFailed = true;
            failedSessionDeletes.add(member.sessionID);
            errors.push(`${member.name}: ${String(error)}`);
          }
        }
      }

      if (options?.removeWorktrees) {
        for (const member of pending) {
          if (!member.worktree || seenWorktrees.has(member.worktree)) continue;
          // Session deletion for this member failed above: it may still be
          // live in the worktree, so keep the worktree for the retry.
          if (failedSessionDeletes.has(member.sessionID)) continue;
          seenWorktrees.add(member.worktree);
          const directory = member.worktree;
          try {
            await this.runtime.removeWorktree(directory, options.signal);
            removedWorktrees.push(directory);
            removedWorktreeKeys.add(canonicalPath(directory));
            // Persist the per-member success immediately (#37): a retry after
            // a later member's cleanup failure must not re-remove (and
            // potentially re-fail on) worktrees already gone.
            try {
              await this.locks.run(team.id, async () => {
                const current = await this.store.get(team.id);
                const stored = current?.members.find(
                  (item) => item.sessionID === member.sessionID,
                );
                if (current && stored && stored.worktree === directory) {
                  stored.worktree = undefined;
                  stored.updatedAt = this.now();
                  current.updatedAt = this.now();
                  await this.store.put(current);
                }
              });
            } catch (error) {
              cleanupFailed = true;
              errors.push(
                `${member.name} worktree: removed but could not persist cleared state: ${String(error)}`,
              );
            }
          } catch (error) {
            cleanupFailed = true;
            errors.push(`${member.name} worktree: ${String(error)}`);
          }
        }
      }
      throwIfAborted(options?.signal);

      const next = await lockedSnapshot();
      const delta = next.filter((item) => !processed.has(item.sessionID));
      if (delta.length > 0) {
        pending = delta;
        continue;
      }

      if (cleanupFailed) {
        // Session/worktree deletions failed: keep the record (the cleanup
        // inventory) so the caller can retry disband. Interrupt failures
        // alone do not block deletion.
        return {
          teamID: team.id,
          members: next.length,
          interrupted,
          deletedSessions,
          removedWorktrees,
          errors,
        };
      }

      // Final locked delete. A spawn whose commit lands between the last
      // snapshot and this lock would otherwise be deleted uncleaned, so
      // re-check inside the lock: late members loop back through cleanup
      // instead of deleting. A spawn committing after the delete fails
      // its own generation revalidation against the gone record.
      const outcome = await this.locks.run(team.id, async () => {
        const current = await this.reload(team.id);
        this.assertGeneration(current, expectedGeneration);
        this.requireLead(this.actorFor(current, actorSessionID));
        const late = current.members.filter(
          (item) => !processed.has(item.sessionID),
        );
        if (late.length > 0) return { deleted: false as const, late };
        const members = [...current.members];
        // Registry-first (#47): register surviving sessions/worktrees and
        // unregister the artifacts deleted during this disband BEFORE the
        // team record — the sweep's old inventory — is removed. A failure
        // here throws with the record kept, so the disband stays retryable.
        const survivorArtifacts = members.flatMap((member) =>
          this.artifactsForMember(current, member, {
            deletedSessionIDs,
            removedWorktreeKeys,
          }),
        );
        if (survivorArtifacts.length > 0) {
          await this.store.putRetainedArtifacts(survivorArtifacts);
        }
        const disbandDeletedArtifacts: RetainedArtifact[] = [
          ...[...deletedSessionIDs].map((sessionID) =>
            this.sessionArtifact(current, sessionID),
          ),
          ...[...removedWorktreeKeys].map((key) =>
            this.worktreeArtifact(current, key),
          ),
        ];
        if (disbandDeletedArtifacts.length > 0) {
          await this.store.removeRetainedArtifacts(disbandDeletedArtifacts);
        }
        await this.store.remove(current.id);
        this.forgetTeam(current);
        this.notifier.notify(current.id);
        return { deleted: true as const, members };
      });
      if (!outcome.deleted) {
        pending = outcome.late;
        continue;
      }
      return {
        teamID: team.id,
        members: outcome.members.length,
        interrupted,
        deletedSessions,
        removedWorktrees,
        errors,
      };
    }
  }

  async createTask(
    actorSessionID: string,
    input: CreateTaskInput,
  ): Promise<{ task: TeamTask; summary: TeamSummary; notified?: string[] }> {
    const subject = requireString(input.subject, "subject", { maxLength: 200 });
    const description = optionalString(input.description, "description", {
      maxLength: 20_000,
      allowEmpty: true,
    });
    const blockedBy = optionalStringArray(input.blockedBy, "blockedBy", {
      maxItems: 256,
      maxItemLength: 64,
    });
    const writeScopes = optionalStringArray(input.writeScopes, "writeScopes", {
      maxItems: 50,
      maxItemLength: 512,
    });
    const ownerName = optionalString(input.owner, "owner", { maxLength: 32 });
    const team = await this.resolveTeam(actorSessionID, true);
    const expectedGeneration = team.generation;
    const created = await this.locks.run(team.id, async () => {
      const current = await this.reload(team.id);
      this.assertGeneration(current, expectedGeneration);
      const actor = this.actorFor(current, actorSessionID);
      // Anyone may create tasks for themselves; assigning someone else
      // (including the lead) at creation is lead-only, like reassign.
      if (ownerName && ownerName !== actor.name && !actor.isLead) {
        throw new TeamError(
          "TASK_FORBIDDEN",
          "Only the lead may create a task owned by someone else.",
        );
      }
      // Team budget admission: creating a task owned by a teammate assigns
      // work; the exhausted team refuses it like spawn/send.
      if (ownerName && ownerName !== "lead") {
        this.assertTeamAdmission(current, "assigning a task to a teammate");
      }
      // Budget gate (#37): assignment is "receiving work", so an over-budget
      // member is refused exactly as send/resend refuse it.
      if (ownerName) this.assertTargetBudget(current, ownerName);
      const task = createTask(
        current,
        { subject, description, blockedBy, writeScopes, owner: ownerName },
        this.now(),
        this.config.maxTasks,
        actor,
      );
      pruneDeletedTasks(current);
      await this.store.put(current);
      this.notifier.notify(current.id);
      return { task, summary: this.summary(current) };
    });
    const notified = await this.notifyTaskOwners(
      actorSessionID,
      team.id,
      "create",
      created.task,
    );
    return notified.length > 0 ? { ...created, notified } : created;
  }

  /**
   * Read-time liveness annotation: an in_progress task whose owner is a
   * teammate that is not currently running/starting (inactive, failed, or a
   * missing member record) is marked `stale`, and every teammate-owned task
   * carries the owner's roster status. Visibility only — ownership is never
   * released or reassigned automatically.
   */
  private annotateTask(team: TeamRecord, task: TeamTask): TeamTaskView {
    const owner = task.owner;
    if (!owner || owner.name === "lead") return task;
    const member = team.members.find(
      (item) => item.sessionID === owner.sessionID,
    );
    const ownerStatus = member?.status;
    const stale =
      task.status === "in_progress" &&
      (ownerStatus === undefined ||
        (ownerStatus !== "running" && ownerStatus !== "starting"));
    return {
      ...task,
      ...(ownerStatus ? { ownerStatus } : {}),
      ...(stale ? { stale: true } : {}),
    };
  }

  async listTasks(
    actorSessionID: string,
    filter?: { status?: TaskStatus; owner?: string },
  ): Promise<{ tasks: TeamTaskView[]; warnings: TeamSummary["warnings"] }> {
    const status = optionalEnum(
      filter?.status,
      ["pending", "in_progress", "completed", "deleted"] as const,
      "status",
    );
    const owner = optionalString(filter?.owner, "owner", { maxLength: 32 });
    let team: TeamRecord;
    try {
      team = await this.resolveTeam(actorSessionID, false);
    } catch (error) {
      if (isTeamNotFound(error)) return { tasks: [], warnings: [] };
      throw error;
    }
    let tasks = visibleTasks(team);
    if (status) tasks = tasks.filter((task) => task.status === status);
    if (owner) {
      tasks = tasks.filter((task) => task.owner?.name === owner);
    }
    return {
      tasks: tasks.map((task) => this.annotateTask(team, task)),
      warnings: writeScopeWarnings(team),
    };
  }

  async getTask(
    actorSessionID: string,
    id: string,
  ): Promise<{ task: TeamTaskView; warnings: TeamSummary["warnings"] }> {
    const team = await this.resolveTeam(actorSessionID, false);
    const task = findTask(team, id);
    if (!task) throw new TeamError("TASK_NOT_FOUND", `Task "${id}" not found.`);
    return { task: this.annotateTask(team, task), warnings: writeScopeWarnings(team) };
  }

  async getResult(
    actorSessionID: string,
    targetName: string,
    signal?: AbortSignal,
  ): Promise<TeamResult> {
    const name = requireString(targetName, "name", { maxLength: 32 });
    const team = await this.resolveTeam(actorSessionID, false);
    const member = this.findActiveMember(team, name);
    if (!member) {
      throw new TeamError("MEMBER_NOT_FOUND", `Unknown teammate "${name}".`);
    }
    // A result supplied with a completion is the validated artifact bound
    // to that task; it takes precedence over whatever the member's later
    // final reply says.
    if (member.storedResult && member.storedResult.value !== undefined) {
      const validation = this.validateStructuredValue(
        member,
        member.storedResult.value,
      );
      return {
        name: member.name,
        sessionID: member.sessionID,
        text: JSON.stringify(member.storedResult.value),
        json: member.storedResult.value,
        valid: validation.valid,
        ...(validation.errors ? { errors: validation.errors } : {}),
        source: "completion_payload",
        taskID: member.storedResult.taskID,
      };
    }
    const text = await this.runtime.getLastAssistantText(
      member.sessionID,
      signal,
    );
    if (!text) {
      throw new TeamError(
        "RESULT_UNAVAILABLE",
        `Teammate "${name}" has no assistant reply yet.`,
      );
    }

    const parsed = parseJsonText(text);
    if (!member.resultSchema) {
      return {
        name: member.name,
        sessionID: member.sessionID,
        text,
        ...(parsed !== undefined ? { json: parsed } : {}),
        valid: true,
        source: "last_reply",
      };
    }

    const validation = this.validateStructuredText(member, text);
    return {
      name: member.name,
      sessionID: member.sessionID,
      text,
      ...(validation.parsed !== undefined ? { json: validation.parsed } : {}),
      valid: validation.valid,
      ...(validation.errors ? { errors: validation.errors } : {}),
      source: "last_reply",
    };
  }

  /**
   * Validate a teammate's last reply text against its spawn-time JSON
   * Schema. Shared by `team_result` reporting (reply path) and, via
   * `validateStructuredValue`, the completion gate in `updateTask`, so
   * both agree on what "valid" means.
   */
  private validateStructuredText(
    member: TeamMember,
    text: string,
  ): {
    parsed: unknown | undefined;
    valid: boolean;
    errors?: TeamResult["errors"];
  } {
    const parsed = parseJsonText(text);
    if (!member.resultSchema) return { parsed, valid: true };
    if (parsed === undefined) {
      return {
        parsed: undefined,
        valid: false,
        errors: [{ path: "", message: "Result is not valid JSON." }],
      };
    }
    const validation = this.validateStructuredValue(member, parsed);
    return { parsed, valid: validation.valid, ...(validation.errors ? { errors: validation.errors } : {}) };
  }

  /** Validate an already-parsed JSON value against the member's schema. */
  private validateStructuredValue(
    member: TeamMember,
    value: unknown,
  ): { valid: boolean; errors?: TeamResult["errors"] } {
    const schema = member.resultSchema;
    if (!schema) return { valid: true };
    let validate;
    try {
      if (schema.$async === true) {
        throw new Error("async schemas are not supported");
      }
      validate = ajv.compile(schema);
    } catch (error) {
      throw new TeamError(
        "INVALID_RESULT_SCHEMA",
        `Teammate "${member.name}" has an invalid result schema.`,
        { cause: String(error) },
      );
    }
    const valid = validate(value) === true;
    return {
      valid,
      ...(valid
        ? {}
        : {
            errors: (validate.errors ?? []).map((error) => ({
              path: error.instancePath || "/",
              message: error.message ?? "schema validation failed",
            })),
          }),
    };
  }

  /**
   * Completion gate, evaluated inside the team lock on the committing
   * snapshot. Returns the member whose `storedResult` the supplied payload
   * should be recorded on, or `undefined` to store nothing.
   *
   * A schema-bearing member completing its own task must supply the
   * structured result in the `complete` call itself: it cannot be required
   * to have produced a valid final reply before that call exists. Ineligible
   * completions (unknown/stale task, wrong owner, blocked, ...) validate
   * nothing and fall through so the task board throws its authoritative
   * error. The lead override may omit the payload (stores nothing); a lead
   * payload is validated against the owner's schema and stored on the owner.
   */
  private completionGateTarget(
    current: TeamRecord,
    actor: Actor,
    taskID: string,
    revision: number,
    generation: string | undefined,
    hasPayload: boolean,
    payload: unknown,
  ): TeamMember | undefined {
    const task = findTask(current, taskID);
    const eligible =
      task !== undefined &&
      task.generation === current.generation &&
      (generation === undefined || generation === task.generation) &&
      task.revision === revision &&
      task.status === "in_progress" &&
      dependenciesSatisfied(task, current.tasks) &&
      (actor.isLead || task.owner?.sessionID === actor.sessionID);
    if (!eligible) return undefined;

    if (actor.isLead) {
      if (!hasPayload) return undefined;
      const ownerMember = task.owner
        ? current.members.find(
            (item) =>
              item.sessionID === task.owner!.sessionID &&
              item.status !== "removed",
          )
        : undefined;
      if (!ownerMember) {
        throw new TeamError(
          "INVALID_ARGUMENT",
          `"result" has no teammate to store on for task "${taskID}"; omit it to complete as lead override.`,
          { field: "result" },
        );
      }
      this.assertPayloadValid(ownerMember, payload);
      return ownerMember;
    }

    const member = current.members.find(
      (item) => item.sessionID === actor.sessionID && item.status !== "removed",
    );
    if (!member) return undefined;
    if (member.resultSchema) {
      if (!hasPayload) {
        throw new TeamError(
          "RESULT_INVALID",
          `Teammate "${member.name}" has a result schema; completing requires the structured result in the "result" field of this complete call, matching its schema. The task remains in progress; retry complete with result at the same revision.`,
          {
            errors: [
              {
                path: "",
                message:
                  "Missing result payload for schema-gated completion; supply result in the complete call.",
              },
            ],
          },
        );
      }
      this.assertPayloadValid(member, payload);
    }
    return hasPayload ? member : undefined;
  }

  private assertPayloadValid(member: TeamMember, payload: unknown): void {
    if (!member.resultSchema) return;
    const validation = this.validateStructuredValue(member, payload);
    if (!validation.valid) {
      throw new TeamError(
        "RESULT_INVALID",
        `Teammate "${member.name}"'s result supplied with completion does not match its result schema; the task remains in progress. Fix the result and retry completing at the same revision.`,
        { errors: validation.errors ?? [] },
      );
    }
  }

  async updateTask(
    actorSessionID: string,
    input: UpdateTaskInput,
  ): Promise<{ task: TeamTask; summary: TeamSummary; notified?: string[] }> {
    const id = requireString(input.id, "id", { maxLength: 128 });
    const generation = optionalString(input.generation, "generation", {
      maxLength: 64,
    });
    const revision = requireInteger(input.revision, "revision", { min: 1 });
    const action = requireEnum(
      input.action,
      [
        "claim",
        "complete",
        "release",
        "reopen",
        "edit",
        "reassign",
        "delete",
      ] as const,
      "action",
    );
    const subject = optionalString(input.subject, "subject", { maxLength: 200 });
    const description = optionalString(input.description, "description", {
      maxLength: 20_000,
      allowEmpty: true,
    });
    const blockedBy = optionalStringArray(input.blockedBy, "blockedBy", {
      maxItems: 256,
      maxItemLength: 64,
    });
    const writeScopes = optionalStringArray(input.writeScopes, "writeScopes", {
      maxItems: 50,
      maxItemLength: 512,
    });
    const owner = optionalString(input.owner, "owner", { maxLength: 32 });
    const hasResult = input.result !== undefined;
    const resultPayload = optionalJsonValue(input.result, "result");
    if (hasResult && action !== "complete") {
      throw new TeamError(
        "INVALID_ARGUMENT",
        `"result" is only valid with action "complete".`,
        { field: "result" },
      );
    }

    const team = await this.resolveTeam(actorSessionID, false);
    const expectedGeneration = team.generation;
    const result = await this.locks.run(team.id, async () => {
      const current = await this.reload(team.id);
      this.assertGeneration(current, expectedGeneration);
      const actor = this.actorFor(current, actorSessionID);
      // The completion gate validates the payload supplied with this call
      // against the committing snapshot; ineligible completions fall
      // through to the task board's authoritative error below.
      const gateTarget =
        action === "complete"
          ? this.completionGateTarget(
              current,
              actor,
              id,
              revision,
              generation,
              hasResult,
              resultPayload,
            )
          : undefined;
      // Team budget admission: when the team cap is reached, teammates
      // cannot claim work and the lead cannot reassign work to them.
      if (action === "reassign" && owner && owner !== "lead") {
        this.assertTeamAdmission(current, "reassigning a task to a teammate");
      }
      if (action === "claim" && !actor.isLead) {
        this.assertTeamAdmission(current, "claiming a task");
      }
      // Budget gate (#37): an over-budget member cannot claim work itself,
      // and cannot be reassigned work by the lead — the same refusal send
      // gives ("cannot receive more work until the cap is raised").
      if (action === "reassign" && owner) {
        this.assertTargetBudget(current, owner);
      }
      if (action === "claim" && !actor.isLead) {
        const claimant = current.members.find(
          (item) => item.sessionID === actor.sessionID,
        );
        if (claimant && this.isOverBudget(claimant)) {
          throw new TeamError(
            "MEMBER_BUDGET_EXCEEDED",
            `Teammate "${claimant.name}" exceeded ${this.memberBudgetReason(claimant)} and cannot receive more work until the cap is raised or the team is reset.`,
          );
        }
      }
      const completedAt = this.now();
      const task = updateTask(
        current,
        {
          id,
          generation,
          revision,
          action,
          subject,
          description,
          blockedBy,
          writeScopes,
          owner,
        },
        actor,
        completedAt,
      );
      if (gateTarget && hasResult) {
        gateTarget.storedResult = {
          value: resultPayload,
          taskID: task.id,
          completedAt,
        };
      }
      if (action === "reopen" || action === "delete") {
        for (const member of current.members) {
          if (member.storedResult?.taskID === task.id) {
            member.storedResult = undefined;
          }
        }
      }
      pruneDeletedTasks(current);
      await this.store.put(current);
      this.notifier.notify(current.id);
      return { task, summary: this.summary(current) };
    });
    // Wake owners outside the lock (delivery takes the lock itself): the
    // teammate a lead assigns work to may be idle and would otherwise
    // never learn about it, and an owner blocked on the completed task
    // can start as soon as it unblocks.
    const notified = await this.notifyTaskOwners(
      actorSessionID,
      team.id,
      action,
      result.task,
    );
    return notified.length > 0 ? { ...result, notified } : result;
  }

  /**
   * Store-before-deliver a wake-up to task owners affected by an assignment
   * or an unblocking completion. Failures are logged, never fatal: the task
   * mutation already committed and remains inspectable on the board.
   */
  private async notifyTaskOwners(
    actorSessionID: string,
    teamID: string,
    action: UpdateTaskInput["action"] | "create",
    task: TeamTask,
  ): Promise<string[]> {
    if (!this.config.wakeOnTaskReady) return [];
    const notified: string[] = [];
    try {
      const targets = new Map<string, string[]>();
      const addTarget = (name: string, message: string): void => {
        const existing = targets.get(name);
        if (existing) existing.push(message);
        else targets.set(name, [message]);
      };
      const assignedMessage = (t: TeamTask) =>
        `Task "${t.id}" (${t.subject}) was assigned to you at revision ${t.revision}. Run team_task_get for details, do the work, then complete it with team_task_update.`;
      if (
        action === "reassign" &&
        task.owner &&
        task.owner.name !== "lead" &&
        task.status === "in_progress"
      ) {
        addTarget(task.owner.name, assignedMessage(task));
      }
      if (action === "create" && task.owner && task.owner.name !== "lead") {
        // A newly created owned task wakes its owner only when already ready;
        // a blocked pre-assignment wakes on unblock (complete branch below).
        const current = await this.store.get(teamID);
        const stored = current?.tasks.find((t) => t.id === task.id);
        if (
          current &&
          stored &&
          stored.status === "pending" &&
          stored.owner?.sessionID === task.owner.sessionID &&
          dependenciesSatisfied(stored, current.tasks)
        ) {
          addTarget(task.owner.name, assignedMessage(stored));
        }
      }
      if (action === "complete") {
        const current = await this.store.get(teamID);
        if (current) {
          for (const dependent of current.tasks) {
            if (
              dependent.blockedBy.includes(task.id) &&
              dependent.owner &&
              dependent.owner.name !== "lead" &&
              dependent.status === "pending" &&
              dependenciesSatisfied(dependent, current.tasks)
            ) {
              addTarget(
                dependent.owner.name,
                `Task "${dependent.id}" (${dependent.subject}) is now ready: its blockers are complete. Run team_task_get for details, then claim/complete it with team_task_update.`,
              );
            }
          }
        }
      }
      // A member that just acted (e.g. completed the blocker) already has
      // the board in hand; team_send also rejects self-messages.
      const actorName = (await this.store.get(teamID))?.members.find(
        (m) => m.sessionID === actorSessionID,
      )?.name;
      for (const [name, messages] of targets) {
        if (actorName === name) continue;
        try {
          await this.send(actorSessionID, {
            to: name,
            message: messages.join("\n\n"),
          });
          notified.push(name);
        } catch (error) {
          console.error(`[agent-teams] could not notify ${name} about task ${task.id}`, error);
        }
      }
    } catch (error) {
      // The task mutation already committed and must not be reported as
      // failed because a wake-up lookup read failed.
      console.error(
        `[agent-teams] could not resolve task ${task.id} owner notifications`,
        error,
      );
    }
    return notified;
  }

  async handleEvent(event: {
    type: string;
    created?: number;
    data?:
      | {
          sessionID?: string;
          status?: { type?: string } | undefined;
          error?: { message?: string } | undefined;
          cost?: number;
          tokens?: {
            input: number;
            output: number;
            reasoning: number;
            cacheRead?: number;
            cacheWrite?: number;
            cache?: { read?: number; write?: number };
          };
        }
      | undefined;
    durable?: { seq?: number } | undefined;
  }): Promise<void> {
    const sessionID = event.data?.sessionID;
    if (!sessionID) return;
    const teamID = this.sessionIndex.get(sessionID);
    if (!teamID) return;

    if (event.type === "session.usage.updated") {
      if (
        typeof event.data?.cost === "number" &&
        event.data.tokens !== undefined
      ) {
        await this.handleUsage(
          teamID,
          sessionID,
          event.data.cost,
          normalizeEventTokens(event.data.tokens),
        );
      }
      return;
    }

    const nextStatus = statusFromEvent(event.type, event.data);
    if (!nextStatus) return;
    const seq =
      typeof event.durable?.seq === "number" ? event.durable.seq : undefined;
    const at = typeof event.created === "number" ? event.created : undefined;

    let leadRemoved: { generation: string; leadSessionID: string } | undefined;
    await this.locks.run(teamID, async () => {
      const team = await this.store.get(teamID);
      if (!team) {
        this.sessionIndex.delete(sessionID);
        return;
      }
      // Only the team's own location owns background status/usage writes. A
      // worktree-location instance may serve team tools, but a stale event
      // write here could resurrect a removed member or a disbanded team.
      if (
        team.location !== undefined &&
        this.location !== undefined &&
        !samePath(team.location, this.location)
      ) {
        return;
      }

      if (sessionID === team.leadSessionID) {
        if (nextStatus === "removed") {
          // Defer to cleanupLeadMissingTeam after the lock (#34): members
          // must be interrupted/cleaned before the record (their only
          // inventory) is deleted, and runtime I/O must not run under the lock.
          leadRemoved = {
            generation: team.generation,
            leadSessionID: team.leadSessionID,
          };
        }
        return;
      }

      const member = team.members.find((item) => item.sessionID === sessionID);
      if (!member) {
        this.sessionIndex.delete(sessionID);
        return;
      }

      // A removed member must never come back through a late idle/exec event.
      if (member.status === "removed" && nextStatus !== "removed") {
        this.notifier.notify(teamID);
        return;
      }

      if (
        seq !== undefined &&
        member.lastEventSeq !== undefined &&
        seq <= member.lastEventSeq
      ) {
        this.notifier.notify(teamID);
        return;
      }
      // Durable events are ordered by sequence; only ephemeral events (no seq)
      // are ordered by timestamp. A durable failure must not be dropped merely
      // because an ephemeral idle event had a newer timestamp.
      if (
        seq === undefined &&
        at !== undefined &&
        member.lastEventAt !== undefined &&
        at < member.lastEventAt
      ) {
        this.notifier.notify(teamID);
        return;
      }

      let dirty = false;
      const budgetFailed =
        member.budgetExceeded === true && this.isOverBudget(member);
      if (nextStatus === "removed") {
        this.markMemberRemoved(team, member);
        // Registry-first (#48 audit): protect retained artifacts before
        // the team-record put below.
        const artifacts = this.artifactsForMember(team, member);
        if (artifacts.length > 0) {
          await this.store.putRetainedArtifacts(artifacts);
        }
        // Prune here too (#46 review): the registry put above already
        // protects this tombstone's artifacts if the prune evicts it.
        await this.pruneRemovedMembers(team);
        team.updatedAt = this.now();
        dirty = true;
      } else if (!budgetFailed) {
        // A failed turn stays visible through a following idle status, but a
        // later successful/interrupted execution or a new busy turn clears it.
        // A budget-failed member keeps its status and cap error until the cap
        // is raised or the member is removed.
        const preserveFailure =
          member.status === "failed" &&
          nextStatus === "inactive" &&
          (event.type === "session.status" || event.type === "session.idle");
        if (!preserveFailure && member.status !== nextStatus) {
          member.status = nextStatus;
          member.updatedAt = this.now();
          team.updatedAt = this.now();
          dirty = true;
        }
        if (
          nextStatus === "running" ||
          event.type === "session.execution.succeeded" ||
          event.type === "session.execution.interrupted"
        ) {
          if (member.lastError) {
            member.lastError = undefined;
            dirty = true;
          }
        } else if (event.type === "session.execution.failed") {
          const message = event.data?.error?.message?.trim().slice(0, 500);
          const nextError = message || undefined;
          if (member.lastError !== nextError) {
            member.lastError = nextError;
            dirty = true;
          }
        }
      }
      if (at !== undefined) {
        member.lastEventAt = Math.max(member.lastEventAt ?? at, at);
        dirty = true;
      }
      if (seq !== undefined) {
        member.lastEventSeq = seq;
        dirty = true;
      }
      if (dirty) await this.store.put(team);
      this.notifier.notify(teamID);
    });
    if (leadRemoved) {
      await this.cleanupLeadMissingTeam(
        teamID,
        leadRemoved.generation,
        leadRemoved.leadSessionID,
      );
    }
  }

  /**
   * Reconcile after an event-stream reconnect. Session timestamps are fetched
   * outside the team lock; changes are applied under the lock only if no newer
   * event has advanced the member in the meantime.
   */
  async resync(signal?: AbortSignal): Promise<void> {
    const teams = await this.store.list();
    for (const team of teams) {
      if (signal?.aborted) return;
      if (this.location && team.location && !samePath(team.location, this.location)) {
        continue;
      }
      try {
        await this.resyncTeam(team, signal);
      } catch (error) {
        console.error("[agent-teams] resync failed for team", team.id, error);
      }
    }
    this.notifier.notifyAll();
  }

  private async resyncTeam(
    team: TeamRecord,
    signal?: AbortSignal,
  ): Promise<void> {
    const legacyLocation =
      this.location !== undefined && team.location === undefined;
    const lead = await this.lookupSession(team.leadSessionID, signal);
    if (lead.missing) {
      if (legacyLocation) {
        console.error(
          "[agent-teams] skipping legacy team with no location; lead not visible here",
          team.id,
        );
        return;
      }
      await this.cleanupLeadMissingTeam(
        team.id,
        team.generation,
        team.leadSessionID,
      );
      return;
    }
    if (lead.unknown) {
      console.error(
        "[agent-teams] resync could not verify lead session",
        team.leadSessionID,
      );
      if (legacyLocation) return;
    }

    const checks: Array<{
      sessionID: string;
      lastEventAt: number | undefined;
      lastEventSeq: number | undefined;
      missing: boolean;
      session?: Awaited<ReturnType<TeamRuntime["getSession"]>>;
    }> = [];

    for (const member of team.members) {
      if (signal?.aborted) return;
      if (member.status === "removed") continue;
      const check = await this.lookupSession(member.sessionID, signal);
      if (check.unknown) {
        console.error(
          "[agent-teams] resync could not verify teammate session",
          member.sessionID,
        );
        continue;
      }
      checks.push({
        sessionID: member.sessionID,
        lastEventAt: member.lastEventAt,
        lastEventSeq: member.lastEventSeq,
        missing: check.missing,
        ...(check.session ? { session: check.session } : {}),
      });
    }

    if (signal?.aborted) return;

    // Verified-missing cross-check (#48), fetched once outside the lock.
    const inventory = checks.some((check) => check.missing)
      ? await this.sessionInventory()
      : undefined;
    if (signal?.aborted) return;

    const budgetInterrupts: Array<{ teamID: string; sessionID: string }> = [];
    await this.locks.run(team.id, async () => {
      const current = await this.store.get(team.id);
      if (!current) {
        this.forgetTeam(team);
        return;
      }
      this.indexTeam(current);
      let dirty = false;
      if (legacyLocation && current.location === undefined) {
        current.location = this.location;
        dirty = true;
      }

      const verifiedMissingArtifacts: RetainedArtifact[] = [];
      const verifiedMissingRemovals: RetainedArtifact[] = [];
      for (const check of checks) {
        const member = current.members.find(
          (item) => item.sessionID === check.sessionID,
        );
        if (!member || member.status === "removed") continue;
        // Guard on BOTH orderings (#35): a durable event with a sequence but
        // no timestamp advances lastEventSeq without touching lastEventAt, so
        // comparing timestamps alone let a stale snapshot regress status.
        if (
          member.lastEventAt !== check.lastEventAt ||
          member.lastEventSeq !== check.lastEventSeq
        ) {
          continue;
        }

        if (check.missing) {
          this.markMemberRemoved(current, member);
          // #48: proven-missing sessions owe no cleanup and must be
          // evictable — unless the inventory still lists the session, in
          // which case it is registered and never marked deleted (#43).
          if (inventory?.has(member.sessionID)) {
            verifiedMissingArtifacts.push(
              ...this.artifactsForMember(current, member),
            );
          } else {
            member.sessionDeleted = true;
            member.sessionDeletePending = undefined;
            verifiedMissingArtifacts.push(
              ...this.artifactsForMember(current, member),
            );
            verifiedMissingRemovals.push(
              this.sessionArtifact(current, member.sessionID, member.name),
            );
          }
          dirty = true;
          continue;
        }

        const session = check.session;
        if (!session) continue;
        const usage = this.applyUsage(member, session);
        if (usage.dirty) dirty = true;
        if (usage.shouldInterrupt) {
          budgetInterrupts.push({
            teamID: current.id,
            sessionID: member.sessionID,
          });
        }
        if (this.reconcileStatusFromSession(member, session)) dirty = true;
      }

      // Prune again (#46/#48): newly tombstoned verified-missing members
      // are evictable now, so the bound holds when this put lands.
      if (await this.pruneRemovedMembers(current)) dirty = true;
      // Registry-first: persist protections/removals before the team record.
      if (verifiedMissingArtifacts.length > 0) {
        await this.store.putRetainedArtifacts(verifiedMissingArtifacts);
      }
      if (verifiedMissingRemovals.length > 0) {
        await this.store.removeRetainedArtifacts(verifiedMissingRemovals);
      }

      if (dirty) {
        current.updatedAt = this.now();
        await this.store.put(current);
      }
    });
    await this.interruptBudgetMembers(budgetInterrupts);
  }

  async watch(ctx: Plugin.Context, signal: AbortSignal): Promise<void> {
    type WatchedEvent = {
      type: string;
      created?: number;
      data?: {
        sessionID?: string;
        status?: { type?: string } | undefined;
        error?: { message?: string } | undefined;
        cost?: number;
        tokens?: {
          input: number;
          output: number;
          reasoning: number;
          cacheRead?: number;
          cacheWrite?: number;
          cache?: { read?: number; write?: number };
        };
      };
      durable?: { seq?: number };
    };
    let backoff = this.reconnectDelayMs;

    while (!signal.aborted) {
      const queue: WatchedEvent[] = [];
      let draining: Promise<void> | undefined;
      // Dropped/failed events while the stream stays connected (#35): mark
      // the connection dirty and resync once the queue has drained, instead
      // of waiting for the subscription to end (which may never happen).
      let resyncPending = false;
      let resyncRunning = false;
      const scheduleResync = (): void => {
        if (resyncRunning || signal.aborted) {
          resyncPending = true;
          return;
        }
        resyncRunning = true;
        resyncPending = false;
        void this.resync(signal)
          .catch((error) => {
            console.error("[agent-teams] event-stream resync failed", error);
          })
          .finally(() => {
            resyncRunning = false;
            if (resyncPending && !signal.aborted) scheduleResync();
          });
      };

      const startDrain = (): void => {
        if (draining) return;
        draining = (async () => {
          while (queue.length > 0 && !signal.aborted) {
            const next = queue.shift()!;
            try {
              await this.handleEvent(next);
            } catch (error) {
              resyncPending = true;
              console.error("[agent-teams] event handling failed", error);
            }
          }
        })().finally(() => {
          draining = undefined;
          if (queue.length > 0 && !signal.aborted) {
            startDrain();
          } else if (resyncPending && !signal.aborted) {
            scheduleResync();
          }
        });
      };

      const enqueue = (event: WatchedEvent): void => {
        if (queue.length >= 1_000) {
          const ephemeral = queue.findIndex(
            (item) => item.durable === undefined,
          );
          if (ephemeral >= 0) queue.splice(ephemeral, 1);
          else queue.shift();
          resyncPending = true;
          console.error(
            "[agent-teams] event backlog overflow; dropped oldest event",
          );
        }
        queue.push(event);
        startDrain();
      };

      let failure: { error: unknown } | undefined;
      let subscription: AsyncIterator<WatchedEvent> | undefined;
      try {
        subscription = ctx.event.subscribe({
          types: [
            "session.idle",
            "session.status",
            "session.execution.started",
            "session.execution.succeeded",
            "session.execution.failed",
            "session.execution.interrupted",
            "session.deleted",
            "session.usage.updated",
          ],
          signal,
        })[Symbol.asyncIterator]() as AsyncIterator<WatchedEvent>;
      } catch (error) {
        if (signal.aborted) return;
        failure = { error };
      }

      if (subscription) {
        const iterator = subscription;
        const pump = (async () => {
          try {
            for (;;) {
              if (signal.aborted) return;
              const step = await iterator.next();
              if (step.done) return;
              backoff = this.reconnectDelayMs;
              enqueue(step.value);
            }
          } catch (error) {
            if (!signal.aborted) failure = { error };
          }
        })();

        // Let the subscription's first next() register it with the host, then
        // reconcile. This closes the reconnect gap: a status change emitted
        // while no subscription was active (stream teardown, the backoff
        // delay, or re-subscribe) has no event to replay, so resync is the
        // only way to observe it. Running resync after every (re)subscribe —
        // not only after a stream ends — repairs state missed during the gap.
        await delay(0, signal);
        if (!signal.aborted) {
          try {
            await this.resync(signal);
          } catch (error) {
            console.error("[agent-teams] event-stream resync failed", error);
          }
        }
        await pump;
      }

      while (queue.length > 0 && !signal.aborted) {
        startDrain();
        await draining;
      }
      if (signal.aborted) return;
      if (failure) {
        console.error(
          "[agent-teams] event subscription failed; reconnecting",
          failure.error,
        );
      } else {
        console.error("[agent-teams] event subscription ended; reconnecting");
      }

      await delay(backoff, signal);
      backoff = Math.min(backoff * 2, 30_000);
    }
  }

  private async markMessage(
    teamID: string,
    generation: string,
    messageID: string,
    status: "failed" | "delivered",
  ): Promise<boolean> {
    return this.locks.run(teamID, async () => {
      const team = await this.store.get(teamID);
      if (!team || team.generation !== generation) return false;
      const message = team.messages.find((item) => item.id === messageID);
      if (!message || message.status !== "queued") return false;
      message.status = status;
      if (status === "delivered") message.deliveredAt = this.now();
      team.updatedAt = this.now();
      await this.store.put(team);
      return true;
    });
  }

  private async reload(teamID: string): Promise<TeamRecord> {
    const team = await this.store.get(teamID);
    if (!team) {
      throw new TeamError("TEAM_NOT_FOUND", `Team "${teamID}" no longer exists.`);
    }
    return team;
  }

  /**
   * Cleanup after a failed spawn must not mask the original failure. No signal is
   * passed so an aborted spawn can still release a worktree it already created.
   */
  private async removeWorktreeBestEffort(
    directory: string,
  ): Promise<string | undefined> {
    try {
      await this.runtime.removeWorktree(directory);
      return undefined;
    } catch (error) {
      return String(error);
    }
  }

  private indexTeam(team: TeamRecord): void {
    this.sessionIndex.set(team.leadSessionID, team.id);
    for (const member of team.members) {
      this.sessionIndex.set(member.sessionID, team.id);
    }
  }

  private async resolveTeam(
    actorSessionID: string,
    createIfRoot: boolean,
  ): Promise<TeamRecord> {
    const cachedID = this.sessionIndex.get(actorSessionID);
    if (cachedID) {
      const cached = await this.store.get(cachedID);
      if (cached) {
        if (!this.canAccessTeam(cached, actorSessionID)) {
          throw new TeamError(
            "TEAM_NOT_FOUND",
            "This team belongs to another OpenCode location.",
          );
        }
        this.assertTeamActor(cached, actorSessionID);
        return cached;
      }
    }

    const teams = await this.store.list();
    for (const team of teams) {
      const isActorTeam =
        team.leadSessionID === actorSessionID ||
        team.members.some((member) => member.sessionID === actorSessionID);
      if (isActorTeam) {
        if (!this.canAccessTeam(team, actorSessionID)) {
          throw new TeamError(
            "TEAM_NOT_FOUND",
            "This team belongs to another OpenCode location.",
          );
        }
        this.indexTeam(team);
        this.assertTeamActor(team, actorSessionID);
        return team;
      }
      if (this.inLocation(team)) this.indexTeam(team);
    }

    if (!createIfRoot) {
      let session: Awaited<ReturnType<TeamRuntime["getSession"]>>;
      try {
        session = await this.runtime.getSession(actorSessionID);
      } catch {
        session = undefined;
      }
      if (session?.parentID) {
        throw new TeamError(
          "NOT_A_TEAM_MEMBER",
          "This child session is not part of an active team.",
        );
      }
      throw new TeamError(
        "TEAM_NOT_FOUND",
        "This session is not part of an Agent Team yet. Call team_spawn from the lead session first.",
      );
    }

    // Serialize creation: two concurrent first calls from the same root session
    // must not write two different empty team records.
    return this.locks.run(`team-init:${actorSessionID}`, async () => {
      const existing = await this.store.get(actorSessionID);
      if (existing) {
        this.indexTeam(existing);
        return existing;
      }

      const session = await this.runtime.getSession(actorSessionID);
      if (!session) {
        throw new TeamError(
          "SESSION_NOT_FOUND",
          `Session "${actorSessionID}" is not available.`,
        );
      }
      if (session.parentID) {
        throw new TeamError(
          "TEAM_NOT_ROOT",
          "Only a root session can create or lead a team.",
        );
      }

      const team = createTeamRecord(
        actorSessionID,
        session.title ?? "Agent team",
        this.now(),
        this.newGeneration(),
        this.location,
      );
      await this.store.put(team);
      this.indexTeam(team);
      return team;
    });
  }

  private findActiveMember(
    team: TeamRecord,
    name: string,
  ): TeamMember | undefined {
    return team.members.find(
      (member) => member.name === name && member.status !== "removed",
    );
  }

  private assertTeamActor(team: TeamRecord, sessionID: string): void {
    if (team.leadSessionID === sessionID) return;
    const member = team.members.find((item) => item.sessionID === sessionID);
    if (!member || member.status === "removed") {
      throw new TeamError(
        "NOT_A_TEAM_MEMBER",
        "The calling session is not an active member of this team.",
      );
    }
  }

  /**
   * Reconcile a member's stored status with its session snapshot (used by
   * both restart hydration and event-stream resync). Only session evidence
   * changes status: a busy timestamp keeps the member `running`, an explicit
   * failed/succeeded/interrupted outcome maps to `failed`/`inactive`, and
   * with no timestamp at all a `starting`/`running` member is left unchanged
   * rather than reported idle on a guess — unless the member is stale by the
   * bounds above (#35). A budget-failed member keeps its status and cap
   * error while it is still over budget.
   */
  private reconcileStatusFromSession(
    member: TeamMember,
    session: RuntimeSession,
    now: number = this.now(),
  ): boolean {
    if (member.budgetExceeded === true && this.isOverBudget(member)) {
      return false;
    }
    let dirty = false;
    const hasTime =
      session.time?.busy !== undefined || session.time?.idle !== undefined;
    const busy =
      session.time?.busy !== undefined &&
      (session.time.idle === undefined || session.time.busy > session.time.idle);

    // Staleness reconciliation (#35): a `starting` member with no session
    // activity at all was killed between creation and prompt delivery, and a
    // `running` member whose busy timestamp is ancient with no recent status
    // change or usage refresh is a busy-but-dead session. Neither distrust
    // rule below may wedge the roster forever, so both fail loudly here.
    if (
      member.status === "starting" &&
      !hasTime &&
      session.outcome === undefined &&
      now - member.updatedAt > STALE_STARTING_RECONCILE_MS
    ) {
      member.status = "failed";
      member.updatedAt = now;
      member.lastError =
        "Teammate never started: the session shows no activity after creation, so the assignment prompt may not have been delivered. Remove and re-spawn, or send a new message.";
      return true;
    }
    if (
      member.status === "running" &&
      busy &&
      session.time?.busy !== undefined &&
      now - session.time.busy > STALE_RUNNING_RECONCILE_MS &&
      now - member.updatedAt > STALE_RUNNING_RECONCILE_MS &&
      (member.usageUpdatedAt === undefined ||
        now - member.usageUpdatedAt > STALE_RUNNING_RECONCILE_MS)
    ) {
      member.status = "failed";
      member.updatedAt = now;
      member.lastError =
        "Teammate session appears stale: it has been busy with no new events for over 30 minutes, which usually means the host died mid-turn. Remove and re-spawn, or send a new message to retry.";
      return true;
    }

    if (busy) {
      const busyAt = session.time?.busy;
      if (
        (member.status === "failed" || member.status === "inactive") &&
        busyAt !== undefined &&
        busyAt < member.updatedAt
      ) {
        // The busy evidence predates a recorded failure (#35) or a
        // non-event status transition (for example a successful interrupt
        // that stored `inactive`): a stale session snapshot must not
        // regress either back to `running`. A genuinely new turn has a
        // busy timestamp at/after the recorded transition.
      } else {
        if (member.status !== "running") {
          member.status = "running";
          member.updatedAt = this.now();
          dirty = true;
        }
        if (member.lastError) {
          member.lastError = undefined;
          dirty = true;
        }
      }
    } else if (
      !hasTime &&
      (member.status === "running" || member.status === "starting")
    ) {
      // No timestamp to prove the session is idle; do not trust a possibly
      // stale outcome over the current running status.
    } else if (session.outcome === "failed") {
      if (member.status !== "failed") {
        member.status = "failed";
        member.updatedAt = this.now();
        dirty = true;
      }
    } else if (session.outcome) {
      if (member.status !== "inactive") {
        member.status = "inactive";
        member.updatedAt = this.now();
        dirty = true;
      }
      if (member.lastError) {
        member.lastError = undefined;
        dirty = true;
      }
    }
    return dirty;
  }

  /**
   * Refresh a member's cached cost/tokens from session info (monotonic:
   * stale snapshots never lower them), reconcile the cap flag, and enforce
   * the budget. Returns whether the caller should interrupt the session.
   */
  private applyUsage(
    member: TeamMember,
    session: NonNullable<Awaited<ReturnType<TeamRuntime["getSession"]>>>,
  ): { dirty: boolean; shouldInterrupt: boolean } {
    let dirty = false;
    if (session.cost !== undefined) {
      const nextCost = Math.max(member.cost ?? 0, session.cost);
      if (nextCost !== member.cost) {
        member.cost = nextCost;
        dirty = true;
      }
    }
    if (session.tokens) {
      const merged = maxTokenUsage(member.tokens, session.tokens);
      if (!sameTokenUsage(member.tokens, merged)) {
        member.tokens = merged;
        dirty = true;
      }
    }
    if (this.reconcileBudget(member)) dirty = true;
    const enforced = this.enforceBudget(member);
    if (enforced.changed) dirty = true;
    if (dirty) member.usageUpdatedAt = this.now();
    return { dirty, shouldInterrupt: enforced.shouldInterrupt };
  }

  private isOverBudget(member: TeamMember): boolean {
    return (
      memberOverBudget(member.cost, this.config.maxMemberCostUsd) ||
      tokenOverBudget(member.tokens, this.config.maxMemberTokens)
    );
  }

  /**
   * Sums the cached usage of every member record. Removed tombstones are
   * included: their spend is still team spend, and letting a removal reset
   * the team total would make the cap trivially evadable.
   */
  private teamBudgetSummary(team: TeamRecord): TeamBudgetSummary {
    // Retired usage (evicted tombstones, #73) plus every surviving member
    // record: totals never drop when tombstones are pruned.
    let cost = team.retiredUsage?.cost ?? 0;
    let tokens = team.retiredUsage?.tokens ?? 0;
    for (const member of team.members) {
      cost += member.cost ?? 0;
      tokens += totalTokens(member.tokens);
    }
    const exceeded =
      (this.config.maxTeamCostUsd > 0 && cost >= this.config.maxTeamCostUsd) ||
      (this.config.maxTeamTokens > 0 && tokens >= this.config.maxTeamTokens);
    return {
      cost,
      tokens,
      maxCostUsd: this.config.maxTeamCostUsd,
      maxTokens: this.config.maxTeamTokens,
      exceeded,
    };
  }

  /**
   * Team-budget admission control. When a configured team cap is reached, new
   * work aimed at teammates is refused; the lead can still message itself,
   * inspect, remove, or disband so it can wind the team down. In-flight turns
   * are not interrupted by the team cap (the per-member cap keeps its
   * interrupt behavior).
   */
  private assertTeamAdmission(team: TeamRecord, action: string): void {
    const budget = this.teamBudgetSummary(team);
    if (!budget.exceeded) return;
    const limit =
      budget.maxCostUsd > 0 && budget.cost >= budget.maxCostUsd
        ? `team cost $${budget.cost.toFixed(4)} >= $${budget.maxCostUsd.toFixed(4)}`
        : `team tokens ${budget.tokens} >= ${budget.maxTokens}`;
    throw new TeamError(
      "TEAM_BUDGET_EXCEEDED",
      `The team budget is exhausted (${limit}); ${action} is refused until the cap is raised or the team is reset. Lead coordination (messaging the lead, inspecting, removing or disbanding) remains available.`,
      { ...budget },
    );
  }

  /** Human-readable reason for a member's per-member budget breach. */
  private memberBudgetReason(member: TeamMember): string {
    if (memberOverBudget(member.cost, this.config.maxMemberCostUsd)) {
      return `the configured cost cap ($${(member.cost ?? 0).toFixed(4)} >= $${this.config.maxMemberCostUsd.toFixed(4)})`;
    }
    return `the configured token cap (${totalTokens(member.tokens)} >= ${this.config.maxMemberTokens} tokens)`;
  }

  /** Cap error text for whichever per-member cap is tripped (cost first). */
  private capErrorFor(member: TeamMember): string {
    if (memberOverBudget(member.cost, this.config.maxMemberCostUsd)) {
      return `Cost cap exceeded: $${(member.cost ?? 0).toFixed(4)} >= $${this.config.maxMemberCostUsd.toFixed(4)}.`;
    }
    return `Token cap exceeded: ${totalTokens(member.tokens)} >= ${this.config.maxMemberTokens} tokens.`;
  }

  /**
   * The single budget consequence, used by live usage events, hydrate, and
   * resync alike: flag + cap error always; a starting/running member is
   * failed and reported for interruption. An inactive member keeps its
   * status (flag + error only, sends refused).
   */
  private enforceBudget(member: TeamMember): {
    changed: boolean;
    shouldInterrupt: boolean;
  } {
    if (!this.isOverBudget(member)) {
      return { changed: false, shouldInterrupt: false };
    }
    let changed = false;
    if (member.budgetExceeded !== true) {
      member.budgetExceeded = true;
      changed = true;
    }
    const capError = this.capErrorFor(member);
    // Preserve a recorded interrupt-failure suffix when the cost/tokens (and
    // thus the cap message) change on a later refresh.
    let nextError = capError;
    const existingError = member.lastError;
    if (isMemberCapError(existingError)) {
      const suffixAt = existingError.indexOf(" Interrupt failed:");
      if (suffixAt >= 0) {
        nextError = capError + existingError.slice(suffixAt);
      }
    }
    if (member.lastError !== nextError) {
      member.lastError = nextError;
      changed = true;
    }
    if (member.status === "starting" || member.status === "running") {
      member.status = "failed";
      member.updatedAt = this.now();
      return { changed: true, shouldInterrupt: true };
    }
    return { changed, shouldInterrupt: false };
  }

  /**
   * Interrupt budget-failed members outside the team lock. A failed
   * interrupt is appended to the member's cap error (visible in summaries)
   * instead of vanishing into the log.
   */
  private async interruptBudgetMembers(
    entries: Array<{ teamID: string; sessionID: string }>,
  ): Promise<void> {
    for (const { teamID, sessionID } of entries) {
      try {
        await this.runtime.interrupt(sessionID);
      } catch (error) {
        console.error(
          "[agent-teams] could not interrupt budget-exceeded teammate",
          sessionID,
          error,
        );
        await this.locks.run(teamID, async () => {
          const team = await this.store.get(teamID);
          const member = team?.members.find(
            (item) => item.sessionID === sessionID,
          );
          if (
            member &&
            isMemberCapError(member.lastError) &&
            !member.lastError.includes("Interrupt failed:")
          ) {
            member.lastError = `${member.lastError} Interrupt failed: ${String(error)}`;
            member.updatedAt = this.now();
            team!.updatedAt = this.now();
            await this.store.put(team!);
            this.notifier.notify(teamID);
          }
        });
      }
    }
  }

  /**
   * Recompute the sticky budget flag from the current cost and cap. Raising the
   * cap (or disabling it) clears the flag and the cap-specific error.
   */
  private reconcileBudget(member: TeamMember): boolean {
    const exceeded = this.isOverBudget(member);
    if (exceeded) {
      if (member.budgetExceeded !== true) {
        member.budgetExceeded = true;
        return true;
      }
      return false;
    }
    if (member.budgetExceeded !== true) return false;
    const wasBudgetFailure =
      member.status === "failed" && isMemberCapError(member.lastError);
    member.budgetExceeded = undefined;
    if (isMemberCapError(member.lastError)) {
      member.lastError = undefined;
    }
    if (wasBudgetFailure && member.status === "failed") {
      member.status = "inactive";
      member.updatedAt = this.now();
    }
    return true;
  }

  private async handleUsage(
    teamID: string,
    sessionID: string,
    cost: number,
    tokens: TokenUsage,
  ): Promise<void> {
    let shouldInterrupt = false;
    await this.locks.run(teamID, async () => {
      const team = await this.store.get(teamID);
      if (!team) return;
      if (
        team.location !== undefined &&
        this.location !== undefined &&
        !samePath(team.location, this.location)
      ) {
        return;
      }
      const member = team.members.find((item) => item.sessionID === sessionID);
      if (!member || member.status === "removed") return;
      member.cost = Math.max(member.cost ?? 0, cost);
      member.tokens = maxTokenUsage(member.tokens, tokens);
      member.usageUpdatedAt = this.now();
      this.reconcileBudget(member);
      if (this.enforceBudget(member).shouldInterrupt) {
        shouldInterrupt = true;
      }

      team.updatedAt = this.now();
      await this.store.put(team);
      this.notifier.notify(teamID);
    });

    if (shouldInterrupt) {
      await this.interruptBudgetMembers([{ teamID, sessionID }]);
    }
  }

  private assertTargetBudget(team: TeamRecord, targetName: string): void {
    if (targetName === "lead") return;
    const member = this.findActiveMember(team, targetName);
    if (member && this.isOverBudget(member)) {
      throw new TeamError(
        "MEMBER_BUDGET_EXCEEDED",
        `Teammate "${targetName}" exceeded ${this.memberBudgetReason(member)} and cannot receive more work until the cap is raised or the team is reset.`,
      );
    }
  }

  /**
   * Bounded queued retention (#30): undelivered mail is never dropped, so
   * instead the send fails loudly once a target already holds `maxMessages`
   * queued messages. The lead can then wait for delivery, remove the member
   * (which fails its queued mail), or raise `maxMessages` explicitly.
   */
  private assertTargetQueueSpace(
    team: TeamRecord,
    target: { sessionID: string; name: string },
  ): void {
    const cap = this.config.maxMessages;
    let queued = 0;
    for (const message of team.messages) {
      if (message.to.sessionID === target.sessionID && message.status === "queued") {
        queued += 1;
      }
    }
    if (queued >= cap) {
      throw new TeamError(
        "MESSAGE_QUEUE_FULL",
        `"${target.name}" already has ${queued} undelivered messages (cap ${cap}); undelivered mail is never dropped, so wait for delivery, remove the member, or raise maxMessages.`,
        { target: target.name, queued, cap },
      );
    }
  }

  /**
   * Retained artifacts for a member (#46/#47/#48): a session entry whenever
   * the session was not confirmed deleted (deliberately retained and
   * pending-deletion sessions alike — the registry is sweep protection, so
   * pending work is protected too), plus a worktree entry whenever a
   * worktree path is present. Callers exclude artifacts already confirmed
   * deleted during their own cleanup via the `exclude*` sets.
   */
  private artifactsForMember(
    team: TeamRecord,
    member: TeamMember,
    exclude?: {
      deletedSessionIDs?: ReadonlySet<string>;
      removedWorktreeKeys?: ReadonlySet<string>;
    },
  ): RetainedArtifact[] {
    const artifacts: RetainedArtifact[] = [];
    if (
      !member.sessionDeleted &&
      member.sessionID &&
      !exclude?.deletedSessionIDs?.has(member.sessionID)
    ) {
      artifacts.push({
        kind: "session",
        key: member.sessionID,
        leadSessionID: team.leadSessionID,
        name: member.name,
        retainedAt: this.now(),
      });
    }
    if (member.worktree) {
      const key = canonicalPath(member.worktree);
      if (!exclude?.removedWorktreeKeys?.has(key)) {
        artifacts.push({
          kind: "worktree",
          key,
          leadSessionID: team.leadSessionID,
          name: member.name,
          retainedAt: this.now(),
        });
      }
    }
    return artifacts;
  }

  private sessionArtifact(
    team: Pick<TeamRecord, "leadSessionID">,
    sessionID: string,
    name?: string,
  ): RetainedArtifact {
    return {
      kind: "session",
      key: sessionID,
      leadSessionID: team.leadSessionID,
      ...(name ? { name } : {}),
      retainedAt: this.now(),
    };
  }

  private worktreeArtifact(
    team: Pick<TeamRecord, "leadSessionID">,
    worktree: string,
    name?: string,
  ): RetainedArtifact {
    return {
      kind: "worktree",
      key: canonicalPath(worktree),
      leadSessionID: team.leadSessionID,
      ...(name ? { name } : {}),
      retainedAt: this.now(),
    };
  }

  /**
   * Fetch the session inventory once for verified-missing decisions (#48):
   * a `getSession` miss that still appears in the inventory must not be
   * treated as deleted (that was #43's sweep protection). Returns undefined
   * when the runtime cannot list sessions or the listing fails.
   */
  private async sessionInventory(): Promise<Set<string> | undefined> {
    if (!this.runtime.listSessions) return undefined;
    try {
      const summaries = await this.runtime.listSessions();
      return new Set(summaries.map((session) => session.id));
    } catch {
      return undefined;
    }
  }

  /**
   * Evict oldest removed-member tombstones past the retention bound (#30),
   * moving their names into `reservedNames` so names are never recycled.
   * The bound now applies to every non-pending tombstone (#46/#48): sweep
   * protection for a retained session/worktree lives in the retained-
   * artifact registry, not in the tombstone row, so evicting the row
   * cannot orphan the artifact. The registry-first guarantee now lives
   * in this helper (#53): the eviction set is computed first and its
   * artifacts are registered (via `artifactsForMember`, so confirmed-
   * deleted sessions stay unregistered) BEFORE members are filtered or
   * names reserved — at every call site, including legacy tombstones
   * never registered by an earlier hydrate. A registry failure throws,
   * aborting the caller's locked section before the team-record put, so
   * the record stays intact and the operation is retryable; when
   * nothing evicts, no registry writes happen.
   * Tombstones still owing a session deletion (`sessionDeletePending`) are
   * never evicted — their record is retry inventory. Eviction is
   * oldest-`removedAt` first (falling back to `createdAt`, then original
   * array order for ties).
   */
  private async pruneRemovedMembers(team: TeamRecord): Promise<boolean> {
    const evictable = team.members
      .map((member, index) => ({ member, index }))
      .filter(
        ({ member }) =>
          member.status === "removed" && !member.sessionDeletePending,
      )
      .sort((a, b) => {
        const aRemovedAt = a.member.removedAt ?? a.member.createdAt;
        const bRemovedAt = b.member.removedAt ?? b.member.createdAt;
        if (aRemovedAt !== bRemovedAt) return aRemovedAt - bRemovedAt;
        if (a.member.createdAt !== b.member.createdAt) {
          return a.member.createdAt - b.member.createdAt;
        }
        return a.index - b.index;
      });
    if (evictable.length <= MAX_REMOVED_MEMBERS_RETAINED) return false;
    const evict = evictable.slice(
      0,
      evictable.length - MAX_REMOVED_MEMBERS_RETAINED,
    );
    const evictedMembers = evict.map(({ member }) => member);
    const evictIDs = new Set(evictedMembers.map((member) => member.sessionID));
    const evictedArtifacts = evictedMembers.flatMap((member) =>
      this.artifactsForMember(team, member),
    );
    if (evictedArtifacts.length > 0) {
      await this.store.putRetainedArtifacts(evictedArtifacts);
    }
    // Team budget accounting must not depend on tombstone retention (#73):
    // move the evicted rows' cached usage into the team's cumulative retired
    // total before the rows disappear.
    const evictedCost = evictedMembers.reduce(
      (sum, member) => sum + (member.cost ?? 0),
      0,
    );
    const evictedTokens = evictedMembers.reduce(
      (sum, member) => sum + totalTokens(member.tokens),
      0,
    );
    if (evictedCost > 0 || evictedTokens > 0) {
      const retired = team.retiredUsage ?? { cost: 0, tokens: 0 };
      team.retiredUsage = {
        cost: retired.cost + evictedCost,
        tokens: retired.tokens + evictedTokens,
      };
    }
    const names = new Set(team.reservedNames ?? []);
    for (const member of evictedMembers) {
      names.add(member.name);
      if (!member.sessionDeleted || member.worktree) {
        console.error(
          `[agent-teams] evicting removed member tombstone ${member.name} (session ${member.sessionID}, sessionRetained=${!member.sessionDeleted && !member.sessionDeletePending}, sessionDeletePending=${member.sessionDeletePending === true}, worktree=${member.worktree ?? "none"}); retained artifacts remain protected by the retained-artifact registry`,
        );
      }
    }
    team.members = team.members.filter(
      (member) => !evictIDs.has(member.sessionID),
    );
    team.reservedNames = [...names];
    return true;
  }

  /**
   * Mark a member removed and release its in-progress tasks and queued mail.
   */
  private markMemberRemoved(
    team: TeamRecord,
    member: TeamMember,
  ): { releasedTasks: string[]; failedMessages: number } {
    if (member.status !== "removed") {
      member.status = "removed";
      member.removedAt = this.now();
      member.updatedAt = this.now();
    }

    const releasedTasks: string[] = [];
    for (const task of team.tasks) {
      if (
        (task.status === "in_progress" || task.status === "pending") &&
        task.owner?.sessionID === member.sessionID
      ) {
        // In-progress work returns to the board; a merely pre-assigned
        // pending task loses its (now departed) owner the same way.
        task.status = "pending";
        task.owner = undefined;
        task.revision += 1;
        task.updatedAt = this.now();
        releasedTasks.push(task.id);
      }
    }

    let failedMessages = 0;
    for (const message of team.messages) {
      if (
        message.to.sessionID === member.sessionID &&
        message.status === "queued"
      ) {
        message.status = "failed";
        failedMessages += 1;
      }
    }

    return { releasedTasks, failedMessages };
  }

  private forgetTeam(team: TeamRecord): void {
    this.sessionIndex.delete(team.leadSessionID);
    for (const member of team.members) {
      this.sessionIndex.delete(member.sessionID);
    }
  }

  /**
   * A single not-found can be transient at startup or during a reconnect.
   * Retry once before treating a session as confirmed missing.
   */
  private async lookupSession(
    sessionID: string,
    signal?: AbortSignal,
  ): Promise<{
    session?: Awaited<ReturnType<TeamRuntime["getSession"]>>;
    missing: boolean;
    unknown: boolean;
  }> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (signal?.aborted) return { missing: false, unknown: true };
      try {
        const session = await this.runtime.getSession(sessionID);
        if (session) return { session, missing: false, unknown: false };
      } catch {
        return { missing: false, unknown: true };
      }
      if (attempt === 0) await delay(25, signal);
    }
    return { missing: true, unknown: false };
  }

  private inLocation(team: TeamRecord): boolean {
    return (
      this.location === undefined ||
      (team.location !== undefined && samePath(team.location, this.location))
    );
  }

  /**
   * A worktree child session runs under its worktree's OpenCode location rather
   * than the lead's checkout. Only that recorded member may cross the location
   * boundary; other locations and unlocated legacy teams stay isolated.
   */
  private canAccessTeam(team: TeamRecord, sessionID: string): boolean {
    if (this.inLocation(team)) return true;
    if (team.location === undefined || this.location === undefined) {
      return false;
    }
    const member = team.members.find((item) => item.sessionID === sessionID);
    return (
      member?.worktree !== undefined &&
      samePath(member.worktree, this.location)
    );
  }

  private assertGeneration(team: TeamRecord, expected: string): void {
    if (team.generation !== expected) {
      throw new TeamError(
        "TEAM_GENERATION_CHANGED",
        "The team was disbanded or re-created while this operation was in flight. Re-read the team and retry.",
        { expectedGeneration: expected, currentGeneration: team.generation },
      );
    }
  }

  /**
   * A session with no team can read an empty result only if it is a root
   * session; a child session that has not joined a team is not a lead.
   */
  private actorFor(team: TeamRecord, sessionID: string): Actor {
    if (team.leadSessionID === sessionID) {
      return { sessionID, name: "lead", isLead: true };
    }
    const member = team.members.find((item) => item.sessionID === sessionID);
    if (!member || member.status === "removed") {
      throw new TeamError(
        "NOT_A_TEAM_MEMBER",
        "The calling session is not an active member of this team.",
      );
    }
    return { sessionID, name: member.name, isLead: false };
  }

  private requireLead(actor: Actor): void {
    if (!actor.isLead) {
      throw new TeamError(
        "TEAM_LEAD_ONLY",
        "Only the team lead may perform this action.",
      );
    }
  }

  private resolveTarget(
    team: TeamRecord,
    name: string,
  ): { sessionID: string; name: string } {
    if (name === "lead") {
      return { sessionID: team.leadSessionID, name: "lead" };
    }
    const member = this.findActiveMember(team, name);
    if (!member) {
      throw new TeamError("MEMBER_NOT_FOUND", `Unknown teammate "${name}".`);
    }
    return { sessionID: member.sessionID, name: member.name };
  }

  private summary(team: TeamRecord): TeamSummary {
    const running = team.members.filter(
      (member) => member.status === "running" || member.status === "starting",
    ).length;
    const occupied = team.members.filter(
      (member) => member.status !== "removed",
    ).length;
    return {
      teamID: team.id,
      generation: team.generation,
      title: team.title,
      lead: { sessionID: team.leadSessionID, name: "lead" },
      members: team.members.map((member) => ({
        name: member.name,
        sessionID: member.sessionID,
        agent: member.agent,
        ...(member.model ? { model: member.model } : {}),
        status: member.status,
        description: member.description.slice(0, 500),
        ...(member.lastError
          ? { lastError: member.lastError.slice(0, 500) }
          : {}),
        ...(member.cost !== undefined ? { cost: member.cost } : {}),
        ...(member.tokens ? { tokens: member.tokens } : {}),
        ...(this.isOverBudget(member) ? { budgetExceeded: true } : {}),
        hasResultSchema: member.resultSchema !== undefined,
        ...(member.storedResult
          ? { hasStoredResult: true }
          : {}),
        ...(member.worktree ? { worktree: member.worktree } : {}),
        ...(member.worktreeBranch
          ? { worktreeBranch: member.worktreeBranch }
          : {}),
        ...(member.seededContext ? { seededContext: true } : {}),
        ...(member.contextSeedChars !== undefined
          ? { contextSeedChars: member.contextSeedChars }
          : {}),
      })),
      capacity: { running, occupied, limit: this.config.maxMembers },
      tasks: taskSummary(team),
      messages: {
        queued: team.messages.filter((message) => message.status === "queued")
          .length,
        delivered: team.messages.filter((message) => message.status === "delivered")
          .length,
        failed: team.messages.filter((message) => message.status === "failed")
          .length,
      },
      budget: this.teamBudgetSummary(team),
      warnings: writeScopeWarnings(team),
    };
  }

  private emptySummary(sessionID: string): TeamSummary {
    return {
      teamID: sessionID,
      generation: "none",
      title: "No team yet",
      lead: { sessionID, name: "lead" },
      members: [],
      capacity: { running: 0, occupied: 0, limit: this.config.maxMembers },
      tasks: { total: 0, pending: 0, in_progress: 0, completed: 0 },
      messages: { queued: 0, delivered: 0, failed: 0 },
      budget: {
        cost: 0,
        tokens: 0,
        maxCostUsd: this.config.maxTeamCostUsd,
        maxTokens: this.config.maxTeamTokens,
        exceeded: false,
      },
      warnings: [],
    };
  }
}

/**
 * In-flight spawn reservations (team+generation -> reserved member names),
 * shared across service instances in this process like `sharedTeamLocks`:
 * the reservation phase runs unlocked-I/O-free of other spawns, so capacity
 * and name uniqueness would otherwise be double-bookable by concurrent
 * spawns. In-memory only, matching the single-process mutex model; entries
 * become persisted members at commit or are released on failure.
 */
const spawnReservations = new Map<string, Set<string>>();

function reservationKey(teamID: string, generation: string): string {
  return `${teamID}:${generation}`;
}

function spawnReservationSet(teamID: string, generation: string): Set<string> {
  const key = reservationKey(teamID, generation);
  let set = spawnReservations.get(key);
  if (!set) {
    set = new Set();
    spawnReservations.set(key, set);
  }
  return set;
}

function releaseSpawnReservation(
  teamID: string,
  generation: string,
  name: string,
): void {
  const key = reservationKey(teamID, generation);
  const set = spawnReservations.get(key);
  if (!set) return;
  set.delete(name);
  if (set.size === 0) spawnReservations.delete(key);
}

/**
 * Predicate semantics for `team_wait` (exported for direct matrix tests):
 * - `member_idle`: that member is `inactive` (finished normally). `failed`
 *   and `removed` do NOT count — check the roster instead.
 * - `all_idle`: roster non-empty and every non-removed member `inactive`
 *   (`failed` blocks; says nothing about task completion). A tombstone-only
 *   roster (every member removed) satisfies it: nobody is working.
 * - `task_completed`: the task is `completed` (a deleted task does not count).
 * - `all_tasks_completed`: at least one visible task and all are `completed`.
 * Empty rosters/boards never satisfy `all_*` vacuously.
 */
export function waitSatisfied(
  team: TeamRecord,
  until: WaitUntil,
  memberName: string | undefined,
  taskID: string | undefined,
): boolean {
  switch (until) {
    case "member_idle": {
      const member = team.members.find((m) => m.name === memberName);
      return member !== undefined && member.status === "inactive";
    }
    case "all_idle": {
      if (team.members.length === 0) return false;
      return team.members.every(
        (m) => m.status === "removed" || m.status === "inactive",
      );
    }
    case "task_completed": {
      const task = findTask(team, taskID ?? "");
      return task?.status === "completed";
    }
    case "all_tasks_completed": {
      const visible = visibleTasks(team);
      return (
        visible.length > 0 && visible.every((t) => t.status === "completed")
      );
    }
    default:
      return false;
  }
}


/**
 * Stable worktree directory name for a member. Sanitisation alone is not
 * injective (`a-b` and `a--b` collapse to the same slug), so a short hash
 * of the raw identity is appended to guarantee distinct names map to
 * distinct directories.
 */
export function worktreeName(team: TeamRecord, memberName: string): string {
  const parts = [
    memberName,
    team.generation,
    team.id.slice(-12),
  ]
    .map(worktreeSlug)
    .filter((part) => part.length > 0);
  const hash = stableHash(`${memberName}|${team.generation}|${team.id}`);
  return `agent-teams-${parts.join("-") || "member"}-h${hash}`;
}

/**
 * One directory-name component of a worktree base name. The orphan sweep
 * must apply the same sanitization when matching a recorded directory back
 * to a member name (raw names like "a--b" or "worker-" do not appear
 * verbatim in the directory basename).
 */
function worktreeSlug(part: string): string {
  return part
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Small deterministic FNV-1a hash, hex-encoded (8 chars). */
function stableHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function parseJsonText(text: string): unknown | undefined {
  const fences: Array<{ language: string; body: string; raw: string }> = [];
  // Collect every fenced block (not just the first): a reply may include an
  // illustrative code block before the actual ```json result. A language tag
  // is only recognized as a "json" prefix or a bare first line (e.g. "ts"),
  // so an inline unlabeled value fence such as ```true``` or ```42``` stays
  // a value candidate instead of being mistaken for a language tag.
  for (const match of text.matchAll(/```([\s\S]*?)```/g)) {
    const raw = (match[1] ?? "").trim();
    if (!raw) continue;
    const inlineJson = /^json\b\s*([\s\S]+)$/i.exec(raw);
    if (inlineJson) {
      fences.push({
        language: "json",
        body: inlineJson[1]!.trim(),
        raw,
      });
      continue;
    }
    const newline = raw.indexOf("\n");
    if (newline >= 0) {
      const firstLine = raw.slice(0, newline).trim();
      const rest = raw.slice(newline + 1).trim();
      if (rest && /^[A-Za-z][A-Za-z0-9_+.-]*$/.test(firstLine)) {
        fences.push({ language: firstLine.toLowerCase(), body: rest, raw });
        continue;
      }
    }
    fences.push({ language: "", body: raw, raw });
  }
  // Candidate order: JSON-labelled blocks first, then the raw and stripped
  // bodies of the other fences, then the whole reply text.
  const candidates: string[] = [];
  for (const fence of fences) {
    if (fence.language === "json") candidates.push(fence.body);
  }
  for (const fence of fences) {
    if (fence.language !== "json") candidates.push(fence.raw, fence.body);
  }
  candidates.push(text.trim());
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      return JSON.parse(candidate);
    } catch {
      // Try the next candidate.
    }
  }
  return undefined;
}

function promptID(
  teamID: string,
  generation: string,
  suffix: string,
): string {
  return `msg_team_${teamID}_${generation}_${suffix}`.replace(
    /[^a-zA-Z0-9_-]/g,
    "_",
  );
}

function isTeamNotFound(error: unknown): boolean {
  return error instanceof TeamError && error.code === "TEAM_NOT_FOUND";
}

/** True for the per-member cap error texts written by enforceBudget. */
function isMemberCapError(message: string | undefined): message is string {
  return (
    message !== undefined &&
    (message.startsWith("Cost cap exceeded:") ||
      message.startsWith("Token cap exceeded:"))
  );
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new TeamError("ABORTED", "The operation was aborted.");
  }
}

function statusFromEvent(
  type: string,
  data?: { status?: { type?: string } | undefined },
): TeamMember["status"] | undefined {
  switch (type) {
    case "session.status": {
      switch (data?.status?.type) {
        case "busy":
        case "retry":
          return "running";
        case "idle":
          return "inactive";
        default:
          return undefined;
      }
    }
    case "session.execution.started":
      return "running";
    case "session.idle":
      return "inactive";
    case "session.execution.succeeded":
      return "inactive";
    case "session.execution.failed":
      return "failed";
    case "session.execution.interrupted":
      return "inactive";
    case "session.deleted":
      return "removed";
    default:
      return undefined;
  }
}
