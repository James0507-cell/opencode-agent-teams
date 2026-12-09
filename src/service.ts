import Ajv from "ajv";
import type { Plugin } from "@opencode/plugin";
import { assertEnabled } from "./config";
import { missingTeamTools } from "./agent-policy";
import {
  createTask,
  dependenciesSatisfied,
  findTask,
  taskSummary,
  updateTask,
  visibleTasks,
  writeScopeWarnings,
} from "./task-board";
import { nextMemberName, validateMemberName } from "./names";
import { memberPrompt } from "./prompts";
import {
  createTeamRecord,
  newGeneration,
  type TeamStore,
} from "./store";
import { delay, sharedTeamLocks, sharedTeamNotifier, type TeamNotifier } from "./sync";
import { pruneMessages } from "./messages";
import type { RuntimeSession, TeamRuntime } from "./runtime";
import {
  optionalBoolean,
  optionalEnum,
  optionalInteger,
  optionalJsonObject,
  optionalModel,
  optionalString,
  optionalStringArray,
  requireEnum,
  requireInteger,
  requireString,
} from "./validation";
import {
  TeamError,
  type Actor,
  type CreateTaskInput,
  type Delivery,
  type MessageStatus,
  type SendInput,
  type SpawnInput,
  type TaskStatus,
  type TeamConfig,
  type TeamMember,
  type TeamMessage,
  type TeamRecord,
  type TeamResult,
  type TeamSummary,
  type TeamTask,
  type TokenUsage,
  type UpdateTaskInput,
  type WaitOptions,
  type WaitResult,
  type WaitUntil,
} from "./types";

const MAX_ASSIGNMENT_LENGTH = 100_000;
const ajv = new Ajv({ allErrors: true, strict: false, addUsedSchema: false });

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
}

/** Premises of a result-schema completion gate, captured pre-lock. */
interface CompletionGateToken {
  readonly taskID: string;
  readonly revision: number;
  readonly generation: string;
  readonly memberSessionID: string;
  readonly resultSchema: Record<string, unknown>;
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
  private readonly locks = sharedTeamLocks;
  private readonly sessionIndex = new Map<string, string>();

  constructor(options: TeamServiceOptions) {
    this.store = options.store;
    this.runtime = options.runtime;
    this.config = options.config;
    this.notifier = options.notifier ?? sharedTeamNotifier;
    this.now = options.now ?? (() => Date.now());
    this.reconnectDelayMs = options.reconnectDelayMs ?? 1_000;
    this.location = options.location;
    this.newGeneration = options.newGeneration ?? newGeneration;
  }

  /** Rebuild the session -> team index after a restart. Never auto-resumes work. */
  async hydrate(): Promise<void> {
    const teams = await this.store.list();
    for (const listed of teams) {
      if (
        this.location &&
        listed.location &&
        listed.location !== this.location
      ) {
        continue;
      }
      // Reload and apply under the shared lock so a concurrent mutation cannot
      // be overwritten by a stale snapshot at startup.
      await this.locks.run(listed.id, () => this.hydrateTeam(listed.id));
    }
  }

  private async hydrateTeam(teamID: string): Promise<void> {
    const team = await this.store.get(teamID);
    if (!team) return;
    if (this.location && team.location && team.location !== this.location) {
      return;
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
        return;
      }
      await this.store.remove(team.id);
      this.forgetTeam(team);
      return;
    }
    if (lead.unknown) {
      console.error(
        "[agent-teams] could not verify lead session",
        team.leadSessionID,
      );
      if (legacyLocation) return;
    }

    this.indexTeam(team);
    let dirty = false;
    if (legacyLocation) {
      team.location = this.location;
      dirty = true;
    }

    const retained = pruneMessages(team.messages, this.config.maxMessages);
    if (retained.length !== team.messages.length) {
      team.messages = retained;
      dirty = true;
    }

    for (const member of team.members) {
      if (member.status === "removed") continue;
      const check = await this.lookupSession(member.sessionID);
      if (check.unknown) {
        console.error(
          "[agent-teams] could not verify teammate session",
          member.sessionID,
        );
        // No evidence about the session: leave the stored status alone
        // rather than reporting a possibly busy member as idle.
        continue;
      }
      if (check.missing) {
        this.markMemberRemoved(team, member);
        dirty = true;
        continue;
      }
      if (!check.session) continue;
      if (this.applyUsage(member, check.session)) {
        dirty = true;
      }
      if (this.reconcileStatusFromSession(member, check.session)) {
        dirty = true;
      }
    }

    if (dirty) {
      team.updatedAt = this.now();
      await this.store.put(team);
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
      const reserved = spawnReservationSet(team.id, current.generation);
      const occupied =
        current.members.filter((member) => member.status !== "removed").length +
        reserved.size;
      if (occupied >= this.config.maxMembers) {
        throw new TeamError(
          "TEAM_FULL",
          `The team already has ${occupied} members (limit ${this.config.maxMembers}).`,
        );
      }
      const reservedName = requestedName
        ? validateMemberName(requestedName)
        : nextMemberName(current.members, reserved);
      if (
        current.members.some((member) => member.name === reservedName) ||
        reserved.has(reservedName)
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
            `The team already has ${occupied} members (limit ${this.config.maxMembers}).`,
          );
        }
        if (current.members.some((item) => item.name === name)) {
          throw new TeamError(
            "MEMBER_NAME_TAKEN",
            `Teammate name "${name}" is already in use, including by a removed member.`,
          );
        }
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
      if (error instanceof TeamError) throw error;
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
    const team = await this.resolveTeam(actorSessionID, false);
    const expectedGeneration = team.generation;
    const initialTarget = this.resolveTarget(team, to);
    const initialActor = this.actorFor(team, actorSessionID);
    if (initialTarget.sessionID === initialActor.sessionID) {
      throw new TeamError("MESSAGE_TO_SELF", "Cannot send a message to yourself.");
    }
    this.assertTargetBudget(team, initialTarget.name);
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

    const stored = await this.locks.run(team.id, async () => {
      const current = await this.reload(team.id);
      this.assertGeneration(current, expectedGeneration);
      const actor = this.actorFor(current, actorSessionID);
      const currentTarget = this.resolveTarget(current, to);
      if (currentTarget.sessionID === actor.sessionID) {
        throw new TeamError("MESSAGE_TO_SELF", "Cannot send a message to yourself.");
      }
      this.assertTargetBudget(current, currentTarget.name);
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

    const stored = await this.locks.run(team.id, async () => {
      const current = await this.reload(team.id);
      this.assertGeneration(current, expectedGeneration);
      const actor = this.actorFor(current, actorSessionID);
      const message = current.messages.find((item) => item.id === messageID);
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
      this.assertTargetBudget(current, message.to.name);
      if (message.status === "failed") {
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
      min: 1,
      max: 300_000,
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
    const timeout = Math.min(
      300_000,
      Math.max(1_000, requestedTimeout ?? this.config.waitTimeoutMs),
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
      if (this.waitSatisfied(current, until, memberName, taskID)) {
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
        return {
          timedOut: true,
          aborted: false,
          satisfied: this.waitSatisfied(current, until, memberName, taskID),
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

  private waitSatisfied(
    team: TeamRecord,
    until: WaitUntil,
    memberName: string | undefined,
    taskID: string | undefined,
  ): boolean {
    switch (until) {
      case "member_idle": {
        const member = team.members.find((m) => m.name === memberName);
        return (
          member !== undefined &&
          (member.status === "inactive" ||
            member.status === "failed" ||
            member.status === "removed")
        );
      }
      case "all_idle":
        return team.members.every(
          (m) => m.status !== "starting" && m.status !== "running",
        );
      case "task_completed": {
        const task = findTask(team, taskID ?? "");
        // Deleted is terminal: the task can never complete, so stop waiting.
        return task?.status === "completed" || task?.status === "deleted";
      }
      case "all_tasks_completed":
        return visibleTasks(team).every((t) => t.status === "completed");
      default:
        return false;
    }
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
      if (interrupted || target.status === "starting") {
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
    const snapshot = this.findActiveMember(team, targetName);
    if (!snapshot) {
      throw new TeamError("MEMBER_NOT_FOUND", `Unknown teammate "${targetName}".`);
    }

    let interruptError: string | undefined;
    try {
      await this.runtime.interrupt(snapshot.sessionID, options?.signal);
    } catch (error) {
      // Removal is still correct when the session is already gone.
      interruptError = String(error);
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
      if (!member || member.status === "removed") {
        throw new TeamError("MEMBER_NOT_FOUND", `Unknown teammate "${targetName}".`);
      }
      const cleanup = this.markMemberRemoved(current, member);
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
          const member = current.members.find(
            (item) => item.sessionID === removed.member.sessionID,
          );
          if (member && member.worktree === worktreeRemoved) {
            member.worktree = undefined;
            member.updatedAt = this.now();
            current.updatedAt = this.now();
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
    if (options?.deleteSession && !options.signal?.aborted) {
      try {
        await this.runtime.removeSession(removed.member.sessionID, options.signal);
      } catch (error) {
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
    const errors: string[] = [];

    for (const member of team.members) {
      if (member.status === "removed") continue;
      try {
        const result = await this.runtime.interrupt(
          member.sessionID,
          options?.signal,
        );
        if (result.interrupted) interrupted.push(member.name);
      } catch (error) {
        errors.push(`${member.name}: ${String(error)}`);
      }
    }

    throwIfAborted(options?.signal);

    const removed = await this.locks.run(team.id, async () => {
      const current = await this.reload(team.id);
      this.assertGeneration(current, expectedGeneration);
      this.requireLead(this.actorFor(current, actorSessionID));
      const members = [...current.members];
      await this.store.remove(current.id);
      this.forgetTeam(current);
      this.notifier.notify(current.id);
      return { teamID: current.id, members };
    });

    const deletedSessions: string[] = [];
    const interruptedNames = new Set(interrupted);
    if (!options?.signal?.aborted) {
      for (const member of removed.members) {
        if (member.status === "removed") continue;
        if (member.status !== "starting" && member.status !== "running") continue;
        if (interruptedNames.has(member.name)) continue;
        try {
          await this.runtime.interrupt(member.sessionID, options?.signal);
          interrupted.push(member.name);
          interruptedNames.add(member.name);
        } catch (error) {
          errors.push(`${member.name}: ${String(error)}`);
        }
      }
    }

    if (options?.deleteSessions && !options.signal?.aborted) {
      for (const member of removed.members) {
        // A removed member's session was already deleted if requested, or is
        // intentionally kept; disband must not report it as a failure.
        if (member.status === "removed") continue;
        try {
          await this.runtime.removeSession(member.sessionID, options.signal);
          deletedSessions.push(member.name);
        } catch (error) {
          errors.push(`${member.name}: ${String(error)}`);
        }
      }
    }

    const removedWorktrees: string[] = [];
    if (options?.removeWorktrees && !options.signal?.aborted) {
      const seen = new Set<string>();
      for (const member of removed.members) {
        if (!member.worktree || seen.has(member.worktree)) continue;
        if (options.signal?.aborted) break;
        seen.add(member.worktree);
        try {
          await this.runtime.removeWorktree(
            member.worktree,
            options.signal,
          );
          removedWorktrees.push(member.worktree);
        } catch (error) {
          errors.push(`${member.name} worktree: ${String(error)}`);
        }
      }
    }

    return {
      teamID: removed.teamID,
      members: removed.members.length,
      interrupted,
      deletedSessions,
      removedWorktrees,
      errors,
    };
  }

  async createTask(
    actorSessionID: string,
    input: CreateTaskInput,
  ): Promise<{ task: TeamTask; summary: TeamSummary }> {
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
    const team = await this.resolveTeam(actorSessionID, true);
    const expectedGeneration = team.generation;
    return this.locks.run(team.id, async () => {
      const current = await this.reload(team.id);
      this.assertGeneration(current, expectedGeneration);
      this.actorFor(current, actorSessionID);
      const task = createTask(
        current,
        { subject, description, blockedBy, writeScopes },
        this.now(),
        this.config.maxTasks,
      );
      await this.store.put(current);
      this.notifier.notify(current.id);
      return { task, summary: this.summary(current) };
    });
  }

  async listTasks(
    actorSessionID: string,
    filter?: { status?: TaskStatus; owner?: string },
  ): Promise<{ tasks: TeamTask[]; warnings: TeamSummary["warnings"] }> {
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
    return { tasks, warnings: writeScopeWarnings(team) };
  }

  async getTask(
    actorSessionID: string,
    id: string,
  ): Promise<{ task: TeamTask; warnings: TeamSummary["warnings"] }> {
    const team = await this.resolveTeam(actorSessionID, false);
    const task = findTask(team, id);
    if (!task) throw new TeamError("TASK_NOT_FOUND", `Task "${id}" not found.`);
    return { task, warnings: writeScopeWarnings(team) };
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
    };
  }

  /**
   * Validate a teammate's last reply against its spawn-time JSON Schema.
   * Shared by `team_result` reporting and the completion gate in
   * `updateTask`, so both agree on what "valid" means.
   */
  private validateStructuredText(
    member: TeamMember,
    text: string,
  ): {
    parsed: unknown | undefined;
    valid: boolean;
    errors?: TeamResult["errors"];
  } {
    const schema = member.resultSchema;
    if (!schema) return { parsed: parseJsonText(text), valid: true };
    const parsed = parseJsonText(text);
    if (parsed === undefined) {
      return {
        parsed: undefined,
        valid: false,
        errors: [{ path: "", message: "Result is not valid JSON." }],
      };
    }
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
    const valid = validate(parsed) === true;
    return {
      parsed,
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
   * Completion gate premises captured on the pre-lock snapshot: the exact
   * task/revision/owner/schema the outside-lock reply validation ran
   * against. `undefined` means the completion is not gated on this snapshot
   * (lead override, no schema, or a premise the task board will reject
   * authoritatively under the lock), so no reply validation runs at all.
   */
  private completionGateToken(
    team: TeamRecord,
    actorSessionID: string,
    taskID: string,
    revision: number,
    generation: string | undefined,
  ): CompletionGateToken | undefined {
    const member = team.members.find(
      (item) => item.sessionID === actorSessionID && item.status !== "removed",
    );
    if (!member?.resultSchema) return undefined;
    const task = findTask(team, taskID);
    if (!task) return undefined;
    if (task.generation !== team.generation) return undefined;
    if (generation !== undefined && generation !== task.generation) {
      return undefined;
    }
    if (
      task.revision !== revision ||
      task.status !== "in_progress" ||
      task.owner?.sessionID !== actorSessionID ||
      !dependenciesSatisfied(task, team.tasks)
    ) {
      return undefined;
    }
    return {
      taskID,
      revision,
      generation: task.generation,
      memberSessionID: actorSessionID,
      resultSchema: member.resultSchema,
    };
  }

  /**
   * Revalidate gate premises on the committing snapshot inside the lock. A
   * task/owner/revision mismatch simply falls through so the task board
   * throws its authoritative CAS/owner error; a changed result schema
   * blocks completion outright. The validated reply text itself is fetched
   * outside the lock (see `assertCompletableResult`); it cannot change
   * while this member's own tool call is in flight.
   */
  private assertCompletionGateStillValid(
    current: TeamRecord,
    token: CompletionGateToken,
  ): void {
    const task = findTask(current, token.taskID);
    if (
      !task ||
      task.revision !== token.revision ||
      task.generation !== token.generation ||
      task.status !== "in_progress" ||
      task.owner?.sessionID !== token.memberSessionID
    ) {
      return;
    }
    const member = current.members.find(
      (item) => item.sessionID === token.memberSessionID && item.status !== "removed",
    );
    if (!member) return;
    if (
      !member.resultSchema ||
      JSON.stringify(member.resultSchema) !== JSON.stringify(token.resultSchema)
    ) {
      throw new TeamError(
        "RESULT_INVALID",
        `Teammate "${member.name}"'s result schema changed since its reply was validated; the task remains in progress.`,
        { errors: [{ path: "", message: "Result schema changed since validation." }] },
      );
    }
  }

  /**
   * Completion gate: a member with a `result_schema` may only complete a
   * task when its latest reply validates. The lead completing someone
   * else's task is an explicit override and is not gated. Runs outside the
   * team lock against a snapshot member; `updateTask` couples it to the
   * specific task/revision via `completionGateToken`.
   */
  private async assertCompletableResult(member: TeamMember): Promise<void> {
    if (!member.resultSchema) return;
    const text = await this.runtime.getLastAssistantText(member.sessionID);
    if (!text) {
      throw new TeamError(
        "RESULT_INVALID",
        `Teammate "${member.name}" has no assistant reply to validate against its result schema; the task remains in progress.`,
        { errors: [{ path: "", message: "No assistant reply yet." }] },
      );
    }
    const validation = this.validateStructuredText(member, text);
    if (!validation.valid) {
      throw new TeamError(
        "RESULT_INVALID",
        `Teammate "${member.name}"'s latest reply does not match its result schema; the task remains in progress. Fix the reply and try completing again.`,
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

    const team = await this.resolveTeam(actorSessionID, false);
    const expectedGeneration = team.generation;
    // Couple the gate to this exact task: the reply is only fetched and
    // validated when the snapshot already shows this actor owning the task
    // at this revision; otherwise the locked task board below produces the
    // authoritative error (not found / stale revision / forbidden / ...).
    const gateToken =
      action === "complete"
        ? this.completionGateToken(team, actorSessionID, id, revision, generation)
        : undefined;
    if (gateToken) {
      const member = team.members.find(
        (item) => item.sessionID === gateToken.memberSessionID,
      );
      if (member) await this.assertCompletableResult(member);
    }
    const result = await this.locks.run(team.id, async () => {
      const current = await this.reload(team.id);
      this.assertGeneration(current, expectedGeneration);
      const actor = this.actorFor(current, actorSessionID);
      if (gateToken) {
        this.assertCompletionGateStillValid(current, gateToken);
      }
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
        this.now(),
      );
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
    action: UpdateTaskInput["action"],
    task: TeamTask,
  ): Promise<string[]> {
    if (!this.config.wakeOnTaskReady) return [];
    const targets = new Map<string, string>();
    if (action === "reassign" && task.owner && task.owner.name !== "lead") {
      targets.set(
        task.owner.name,
        `Task "${task.id}" (${task.subject}) was assigned to you at revision ${task.revision}. Run team_task_get for details, do the work, then complete it with team_task_update.`,
      );
    }
    if (action === "complete") {
      const current = await this.store.get(teamID);
      if (current) {
        for (const dependent of current.tasks) {
          if (
            dependent.blockedBy.includes(task.id) &&
            dependent.owner &&
            dependent.owner.name !== "lead" &&
            dependent.status !== "completed" &&
            dependent.status !== "deleted" &&
            dependenciesSatisfied(dependent, current.tasks)
          ) {
            targets.set(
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
    const notified: string[] = [];
    for (const [name, message] of targets) {
      if (actorName === name) continue;
      try {
        await this.send(actorSessionID, { to: name, message });
        notified.push(name);
      } catch (error) {
        console.error(`[agent-teams] could not notify ${name} about task ${task.id}`, error);
      }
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
        team.location !== this.location
      ) {
        return;
      }

      if (sessionID === team.leadSessionID) {
        if (nextStatus === "removed") {
          await this.store.remove(teamID);
          this.forgetTeam(team);
          this.notifier.notify(teamID);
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
      if (this.location && team.location && team.location !== this.location) {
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
      await this.locks.run(team.id, async () => {
        const current = await this.store.get(team.id);
        if (!current || current.generation !== team.generation) return;
        await this.store.remove(team.id);
        this.forgetTeam(current);
        this.notifier.notify(team.id);
      });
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
        missing: check.missing,
        ...(check.session ? { session: check.session } : {}),
      });
    }

    if (signal?.aborted) return;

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

      for (const check of checks) {
        const member = current.members.find(
          (item) => item.sessionID === check.sessionID,
        );
        if (!member || member.status === "removed") continue;
        if (member.lastEventAt !== check.lastEventAt) continue;

        if (check.missing) {
          this.markMemberRemoved(current, member);
          dirty = true;
          continue;
        }

        const session = check.session;
        if (!session) continue;
        if (this.applyUsage(member, session)) dirty = true;
        if (this.reconcileStatusFromSession(member, session)) dirty = true;
      }

      if (dirty) {
        current.updatedAt = this.now();
        await this.store.put(current);
      }
    });
  }

  async watch(ctx: Plugin.Context, signal: AbortSignal): Promise<void> {
    let backoff = this.reconnectDelayMs;
    let connected = false;

    while (!signal.aborted) {
      try {
        const queue: Array<{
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
        }> = [];
        let draining: Promise<void> | undefined;

        const startDrain = (): void => {
          if (draining) return;
          draining = (async () => {
            while (queue.length > 0 && !signal.aborted) {
              const next = queue.shift()!;
              try {
                await this.handleEvent(next);
              } catch (error) {
                console.error("[agent-teams] event handling failed", error);
              }
            }
          })().finally(() => {
            draining = undefined;
            if (queue.length > 0 && !signal.aborted) startDrain();
          });
        };

        const enqueue = (event: (typeof queue)[number]): void => {
          if (queue.length >= 1_000) {
            const ephemeral = queue.findIndex(
              (item) => item.durable === undefined,
            );
            if (ephemeral >= 0) queue.splice(ephemeral, 1);
            else queue.shift();
            console.error(
              "[agent-teams] event backlog overflow; dropped oldest event",
            );
          }
          queue.push(event);
          startDrain();
        };

        for await (const event of ctx.event.subscribe({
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
        })) {
          if (signal.aborted) break;
          connected = true;
          backoff = this.reconnectDelayMs;
          enqueue(
            event as {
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
            },
          );
        }

        while (queue.length > 0 && !signal.aborted) {
          startDrain();
          await draining;
        }
        if (signal.aborted) return;
        console.error("[agent-teams] event subscription ended; reconnecting");
      } catch (error) {
        if (signal.aborted) return;
        console.error(
          "[agent-teams] event subscription failed; reconnecting",
          error,
        );
      }

      if (connected) {
        try {
          await this.resync(signal);
        } catch (error) {
          console.error("[agent-teams] event-stream resync failed", error);
        }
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
   * rather than reported idle on a guess. A budget-failed member keeps its
   * status and cap error while it is still over budget.
   */
  private reconcileStatusFromSession(
    member: TeamMember,
    session: RuntimeSession,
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

    if (busy) {
      if (member.status !== "running") {
        member.status = "running";
        member.updatedAt = this.now();
        dirty = true;
      }
      if (member.lastError) {
        member.lastError = undefined;
        dirty = true;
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

  /** Refresh a member's cached cost/tokens from session info and re-arm the cap. */
  private applyUsage(
    member: TeamMember,
    session: NonNullable<Awaited<ReturnType<TeamRuntime["getSession"]>>>,
  ): boolean {
    let dirty = false;
    if (session.cost !== undefined && member.cost !== session.cost) {
      member.cost = session.cost;
      dirty = true;
    }
    if (session.tokens) {
      const current = member.tokens;
      const next = session.tokens;
      if (
        !current ||
        current.input !== next.input ||
        current.output !== next.output ||
        current.reasoning !== next.reasoning ||
        current.cacheRead !== next.cacheRead ||
        current.cacheWrite !== next.cacheWrite
      ) {
        member.tokens = { ...next };
        dirty = true;
      }
    }
    if (this.reconcileBudget(member)) dirty = true;
    if (dirty) member.usageUpdatedAt = this.now();
    return dirty;
  }

  private isOverBudget(member: TeamMember): boolean {
    const cap = this.config.maxMemberCostUsd;
    return cap > 0 && (member.cost ?? 0) >= cap;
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
      member.status === "failed" &&
      member.lastError?.startsWith("Cost cap exceeded:");
    member.budgetExceeded = undefined;
    if (member.lastError?.startsWith("Cost cap exceeded:")) {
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
        team.location !== this.location
      ) {
        return;
      }
      const member = team.members.find((item) => item.sessionID === sessionID);
      if (!member || member.status === "removed") return;
      member.cost = cost;
      member.tokens = { ...tokens };
      member.usageUpdatedAt = this.now();
      this.reconcileBudget(member);

      if (member.budgetExceeded) {
        member.lastError = `Cost cap exceeded: $${cost.toFixed(4)} >= $${this.config.maxMemberCostUsd.toFixed(4)}.`;
        if (member.status === "starting" || member.status === "running") {
          member.status = "failed";
          member.updatedAt = this.now();
          shouldInterrupt = true;
        }
      }

      team.updatedAt = this.now();
      await this.store.put(team);
      this.notifier.notify(teamID);
    });

    if (shouldInterrupt) {
      try {
        await this.runtime.interrupt(sessionID);
      } catch (error) {
        console.error(
          "[agent-teams] could not interrupt budget-exceeded teammate",
          sessionID,
          error,
        );
      }
    }
  }

  private assertTargetBudget(team: TeamRecord, targetName: string): void {
    if (targetName === "lead") return;
    const member = this.findActiveMember(team, targetName);
    if (member && this.isOverBudget(member)) {
      throw new TeamError(
        "MEMBER_BUDGET_EXCEEDED",
        `Teammate "${targetName}" exceeded the configured cost cap and cannot receive more work until the cap is raised or the team is reset.`,
      );
    }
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
        task.status === "in_progress" &&
        task.owner?.sessionID === member.sessionID
      ) {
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
      this.location === undefined || team.location === this.location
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
    return member?.worktree !== undefined && member.worktree === this.location;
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
    return {
      teamID: team.id,
      generation: team.generation,
      title: team.title,
      lead: { sessionID: team.leadSessionID, name: "lead" },
      members: team.members.map((member) => ({
        name: member.name,
        sessionID: member.sessionID,
        agent: member.agent,
        status: member.status,
        description: member.description.slice(0, 500),
        ...(member.lastError
          ? { lastError: member.lastError.slice(0, 500) }
          : {}),
        ...(member.cost !== undefined ? { cost: member.cost } : {}),
        ...(member.tokens ? { tokens: member.tokens } : {}),
        ...(this.isOverBudget(member) ? { budgetExceeded: true } : {}),
        hasResultSchema: member.resultSchema !== undefined,
        ...(member.worktree ? { worktree: member.worktree } : {}),
        ...(member.seededContext ? { seededContext: true } : {}),
        ...(member.contextSeedChars !== undefined
          ? { contextSeedChars: member.contextSeedChars }
          : {}),
      })),
      capacity: { running, limit: this.config.maxMembers },
      tasks: taskSummary(team),
      messages: {
        queued: team.messages.filter((message) => message.status === "queued")
          .length,
        delivered: team.messages.filter((message) => message.status === "delivered")
          .length,
        failed: team.messages.filter((message) => message.status === "failed")
          .length,
      },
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
      capacity: { running: 0, limit: this.config.maxMembers },
      tasks: { total: 0, pending: 0, in_progress: 0, completed: 0 },
      messages: { queued: 0, delivered: 0, failed: 0 },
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

function worktreeName(team: TeamRecord, memberName: string): string {
  const parts = [
    memberName,
    team.generation,
    team.id.slice(-12),
  ]
    .map((part) => part.toLowerCase().replace(/[^a-z0-9]+/g, "-"))
    .map((part) => part.replace(/^-+|-+$/g, ""))
    .filter((part) => part.length > 0);
  return `agent-teams-${parts.join("-") || "member"}`;
}

function parseJsonText(text: string): unknown | undefined {
  const candidates = [text.trim()];
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) candidates.push(fenced[1].trim());
  for (const candidate of candidates) {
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
