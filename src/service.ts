import type { Plugin } from "@opencode/plugin";
import { assertEnabled } from "./config";
import {
  createTask,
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
  type TeamStore,
} from "./store";
import { KeyedMutex, TeamNotifier } from "./sync";
import { pruneMessages } from "./messages";
import type { TeamRuntime } from "./runtime";
import {
  TeamError,
  type Actor,
  type CreateTaskInput,
  type MessageStatus,
  type SendInput,
  type SpawnInput,
  type TaskStatus,
  type TeamConfig,
  type TeamMember,
  type TeamMessage,
  type TeamRecord,
  type TeamSummary,
  type TeamTask,
  type UpdateTaskInput,
  type WaitResult,
} from "./types";

const MAX_ASSIGNMENT_LENGTH = 100_000;

export interface TeamServiceOptions {
  store: TeamStore;
  runtime: TeamRuntime;
  config: TeamConfig;
  notifier?: TeamNotifier;
  now?: () => number;
}

export class TeamService {
  private readonly store: TeamStore;
  private readonly runtime: TeamRuntime;
  private readonly config: TeamConfig;
  private readonly notifier: TeamNotifier;
  private readonly now: () => number;
  private readonly locks = new KeyedMutex();
  private readonly sessionIndex = new Map<string, string>();

  constructor(options: TeamServiceOptions) {
    this.store = options.store;
    this.runtime = options.runtime;
    this.config = options.config;
    this.notifier = options.notifier ?? new TeamNotifier();
    this.now = options.now ?? (() => Date.now());
  }

  /** Rebuild the session -> team index after a restart. Never auto-resumes work. */
  async hydrate(): Promise<void> {
    const teams = await this.store.list();
    for (const team of teams) {
      this.indexTeam(team);
      let dirty = false;

      const retained = pruneMessages(team.messages, this.config.maxMessages);
      if (retained.length !== team.messages.length) {
        team.messages = retained;
        dirty = true;
      }

      for (const member of team.members) {
        if (member.status === "removed") continue;
        let exists: boolean | undefined;
        try {
          exists = (await this.runtime.getSession(member.sessionID)) !== undefined;
        } catch (error) {
          exists = undefined;
          console.error(
            "[agent-teams] could not verify teammate session",
            member.sessionID,
            error,
          );
        }
        if (exists === false) {
          this.markMemberRemoved(team, member);
          dirty = true;
          continue;
        }
        if (member.status === "starting" || member.status === "running") {
          member.status = "inactive";
          member.updatedAt = this.now();
          dirty = true;
        }
      }

      if (dirty) {
        team.updatedAt = this.now();
        await this.store.put(team);
      }
    }
  }

  async list(actorSessionID: string): Promise<TeamSummary> {
    const team = await this.resolveTeam(actorSessionID, true);
    return this.summary(team);
  }

  async spawn(
    actorSessionID: string,
    input: SpawnInput,
  ): Promise<{ member: TeamMember; summary: TeamSummary }> {
    assertEnabled(this.config);
    const team = await this.resolveTeam(actorSessionID, true);
    return this.locks.run(team.id, async () => {
      const current = await this.reload(team.id);
      const actor = this.actorFor(current, actorSessionID);
      this.requireLead(actor);

      const agentID = (input.agent ?? this.config.defaultAgent).trim();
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

      const activeMembers = current.members.filter(
        (member) => member.status !== "removed",
      );
      if (activeMembers.length >= this.config.maxMembers) {
        throw new TeamError(
          "TEAM_FULL",
          `The team already has ${activeMembers.length} members (limit ${this.config.maxMembers}).`,
        );
      }

      const name = input.name
        ? validateMemberName(input.name)
        : nextMemberName(current.members);
      if (current.members.some((member) => member.name === name)) {
        throw new TeamError(
          "MEMBER_NAME_TAKEN",
          `Teammate name "${name}" is already in use, including by a removed member.`,
        );
      }

      const task = input.task.trim();
      if (!task) {
        throw new TeamError("TASK_REQUIRED", "A teammate task is required.");
      }
      if (task.length > MAX_ASSIGNMENT_LENGTH) {
        throw new TeamError(
          "TASK_TOO_LARGE",
          `The assignment must be at most ${MAX_ASSIGNMENT_LENGTH} characters.`,
        );
      }

      const created = await this.runtime
        .createChild({
          parentID: current.leadSessionID,
          agent: agentID,
          title: `Team ${name}: ${task.slice(0, 80)}`,
          metadata: {
            teamID: current.id,
            teamRole: "teammate",
            teamMember: name,
          },
          model: input.model,
        })
        .catch((error) => {
          throw new TeamError(
            "SESSION_CREATE_FAILED",
            `Could not create a session for teammate "${name}".`,
            { cause: String(error) },
          );
        });

      const member: TeamMember = {
        name,
        sessionID: created.sessionID,
        agent: agentID,
        model: input.model,
        description: input.description?.trim() || task.slice(0, 160),
        status: "starting",
        createdAt: this.now(),
        updatedAt: this.now(),
      };
      current.members.push(member);
      current.updatedAt = this.now();
      await this.store.put(current);
      this.indexTeam(current);

      try {
        await this.runtime.prompt({
          sessionID: member.sessionID,
          text: memberPrompt(current, member, task),
          delivery: "queue",
          metadata: { teamID: current.id, teamMessage: "assignment" },
        });
      } catch (error) {
        member.status = "failed";
        member.updatedAt = this.now();
        current.updatedAt = this.now();
        await this.store.put(current);
        this.notifier.notify(current.id);
        throw new TeamError(
          "SPAWN_PROMPT_FAILED",
          `Teammate "${name}" was created but its assignment could not be delivered.`,
          { sessionID: member.sessionID, cause: String(error) },
        );
      }

      member.status = "running";
      member.updatedAt = this.now();
      current.updatedAt = this.now();
      await this.store.put(current);
      this.notifier.notify(current.id);
      return { member, summary: this.summary(current) };
    });
  }

  async send(
    actorSessionID: string,
    input: SendInput,
  ): Promise<{ messageID: string; to: string; summary: TeamSummary }> {
    assertEnabled(this.config);
    const team = await this.resolveTeam(actorSessionID, false);
    const initialTarget = this.resolveTarget(team, input.to);
    const initialActor = this.actorFor(team, actorSessionID);
    if (initialTarget.sessionID === initialActor.sessionID) {
      throw new TeamError("MESSAGE_TO_SELF", "Cannot send a message to yourself.");
    }
    const text = input.message.trim();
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
      const actor = this.actorFor(current, actorSessionID);
      const currentTarget = this.resolveTarget(current, input.to);
      if (currentTarget.sessionID === actor.sessionID) {
        throw new TeamError("MESSAGE_TO_SELF", "Cannot send a message to yourself.");
      }
      const id = `msg-${current.nextMessageNumber}`;
      current.nextMessageNumber += 1;
      current.messages.push({
        id,
        from: { sessionID: actor.sessionID, name: actor.name },
        to: { sessionID: currentTarget.sessionID, name: currentTarget.name },
        text,
        status: "queued",
        createdAt: this.now(),
      });
      current.messages = pruneMessages(current.messages, this.config.maxMessages);
      current.updatedAt = this.now();
      await this.store.put(current);
      return {
        messageID: id,
        targetName: currentTarget.name,
        targetSessionID: currentTarget.sessionID,
      };
    });

    try {
      await this.runtime.prompt({
        sessionID: stored.targetSessionID,
        text: `Agent ${initialActor.name} sent a message:\n\n${text}`,
        delivery: input.delivery ?? this.config.defaultDelivery,
        metadata: {
          teamID: team.id,
          teamMessageID: stored.messageID,
          senderSessionID: initialActor.sessionID,
          senderName: initialActor.name,
        },
      });
    } catch (error) {
      await this.markMessage(team.id, stored.messageID, "failed");
      this.notifier.notify(team.id);
      throw new TeamError(
        "MESSAGE_DELIVERY_FAILED",
        `Message "${stored.messageID}" was stored but could not be delivered to "${stored.targetName}".`,
        { cause: String(error) },
      );
    }

    await this.markMessage(team.id, stored.messageID, "delivered");
    this.notifier.notify(team.id);
    const current = await this.store.get(team.id);
    return {
      messageID: stored.messageID,
      to: stored.targetName,
      summary: this.summary(current ?? team),
    };
  }

  async wait(
    actorSessionID: string,
    timeoutMs: number | undefined,
    signal?: AbortSignal,
  ): Promise<WaitResult> {
    const team = await this.resolveTeam(actorSessionID, false);
    const timeout = Math.min(
      300_000,
      Math.max(1_000, timeoutMs ?? this.config.waitTimeoutMs),
    );
    const signaled = await this.notifier.wait(team.id, timeout, signal);
    const current = await this.store.get(team.id);
    if (!current) {
      throw new TeamError("TEAM_NOT_FOUND", `Team "${team.id}" no longer exists.`);
    }
    return { timedOut: !signaled, team: this.summary(current) };
  }

  async listMessages(
    actorSessionID: string,
    filter?: { id?: string; status?: MessageStatus; limit?: number },
  ): Promise<{ messages: TeamMessage[]; total: number }> {
    const team = await this.resolveTeam(actorSessionID, false);
    if (filter?.id) {
      const message = team.messages.find((item) => item.id === filter.id);
      if (!message) {
        throw new TeamError(
          "MESSAGE_NOT_FOUND",
          `Message "${filter.id}" was not found or was pruned.`,
        );
      }
      return { messages: [message], total: 1 };
    }

    const filtered = filter?.status
      ? team.messages.filter((item) => item.status === filter.status)
      : team.messages;
    const limit = Math.min(100, Math.max(1, filter?.limit ?? 20));
    return {
      messages: filtered.slice(-limit),
      total: filtered.length,
    };
  }

  async interrupt(
    actorSessionID: string,
    targetName: string,
  ): Promise<{ member: TeamMember; summary: TeamSummary }> {
    const team = await this.resolveTeam(actorSessionID, false);
    const actor = this.actorFor(team, actorSessionID);
    this.requireLead(actor);
    const member = this.findActiveMember(team, targetName);
    if (!member) {
      throw new TeamError("MEMBER_NOT_FOUND", `Unknown teammate "${targetName}".`);
    }
    await this.runtime.interrupt(member.sessionID);
    return this.locks.run(team.id, async () => {
      const current = await this.reload(team.id);
      const target = this.findActiveMember(current, targetName);
      if (!target) {
        throw new TeamError("MEMBER_NOT_FOUND", `Unknown teammate "${targetName}".`);
      }
      target.status = "inactive";
      target.updatedAt = this.now();
      current.updatedAt = this.now();
      await this.store.put(current);
      this.notifier.notify(current.id);
      return { member: target, summary: this.summary(current) };
    });
  }

  async removeMember(
    actorSessionID: string,
    targetName: string,
  ): Promise<{
    member: TeamMember;
    releasedTasks: string[];
    failedMessages: number;
    interruptError?: string;
    summary: TeamSummary;
  }> {
    const team = await this.resolveTeam(actorSessionID, false);
    return this.locks.run(team.id, async () => {
      const current = await this.reload(team.id);
      const actor = this.actorFor(current, actorSessionID);
      this.requireLead(actor);
      const member = this.findActiveMember(current, targetName);
      if (!member) {
        throw new TeamError("MEMBER_NOT_FOUND", `Unknown teammate "${targetName}".`);
      }

      let interruptError: string | undefined;
      if (member.status === "starting" || member.status === "running") {
        try {
          await this.runtime.interrupt(member.sessionID);
        } catch (error) {
          // Removal is still correct when the session is already gone.
          interruptError = String(error);
        }
      }

      const cleanup = this.markMemberRemoved(current, member);
      current.updatedAt = this.now();
      await this.store.put(current);
      this.notifier.notify(current.id);
      return {
        member,
        ...cleanup,
        ...(interruptError ? { interruptError } : {}),
        summary: this.summary(current),
      };
    });
  }

  async disband(actorSessionID: string): Promise<{
    teamID: string;
    members: number;
    interrupted: string[];
    errors: string[];
  }> {
    const team = await this.resolveTeam(actorSessionID, false);
    return this.locks.run(team.id, async () => {
      const current = await this.reload(team.id);
      const actor = this.actorFor(current, actorSessionID);
      this.requireLead(actor);

      const interrupted: string[] = [];
      const errors: string[] = [];
      for (const member of current.members) {
        if (member.status === "removed") continue;
        if (member.status !== "starting" && member.status !== "running") continue;
        try {
          await this.runtime.interrupt(member.sessionID);
          interrupted.push(member.name);
        } catch (error) {
          errors.push(`${member.name}: ${String(error)}`);
        }
      }

      await this.store.remove(current.id);
      this.forgetTeam(current);
      this.notifier.notify(current.id);
      return {
        teamID: current.id,
        members: current.members.length,
        interrupted,
        errors,
      };
    });
  }

  async createTask(
    actorSessionID: string,
    input: CreateTaskInput,
  ): Promise<{ task: TeamTask; summary: TeamSummary }> {
    const team = await this.resolveTeam(actorSessionID, true);
    return this.locks.run(team.id, async () => {
      const current = await this.reload(team.id);
      const actor = this.actorFor(current, actorSessionID);
      void actor;
      const task = createTask(current, input, this.now(), this.config.maxTasks);      await this.store.put(current);
      this.notifier.notify(current.id);
      return { task, summary: this.summary(current) };
    });
  }

  async listTasks(
    actorSessionID: string,
    filter?: { status?: TaskStatus; owner?: string },
  ): Promise<{ tasks: TeamTask[]; warnings: TeamSummary["warnings"] }> {
    const team = await this.resolveTeam(actorSessionID, true);
    let tasks = visibleTasks(team);
    if (filter?.status) tasks = tasks.filter((task) => task.status === filter.status);
    if (filter?.owner) {
      tasks = tasks.filter((task) => task.owner?.name === filter.owner);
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

  async updateTask(
    actorSessionID: string,
    input: UpdateTaskInput,
  ): Promise<{ task: TeamTask; summary: TeamSummary }> {
    const team = await this.resolveTeam(actorSessionID, false);
    return this.locks.run(team.id, async () => {
      const current = await this.reload(team.id);
      const actor = this.actorFor(current, actorSessionID);
      const task = updateTask(current, input, actor, this.now());
      await this.store.put(current);
      this.notifier.notify(current.id);
      return { task, summary: this.summary(current) };
    });
  }

  async handleEvent(event: {
    type: string;
    data?:
      | {
          sessionID?: string;
          status?: { type?: string } | undefined;
        }
      | undefined;
    durable?: { seq?: number } | undefined;
  }): Promise<void> {
    const sessionID = event.data?.sessionID;
    if (!sessionID) return;
    const teamID = this.sessionIndex.get(sessionID);
    if (!teamID) return;

    const nextStatus = statusFromEvent(event.type, event.data);
    if (!nextStatus) return;
    const seq =
      typeof event.durable?.seq === "number" ? event.durable.seq : undefined;

    await this.locks.run(teamID, async () => {
      const team = await this.store.get(teamID);
      if (!team) {
        this.sessionIndex.delete(sessionID);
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

      let dirty = false;
      if (nextStatus === "removed") {
        const cleanup = this.markMemberRemoved(team, member);
        dirty = true;
        if (cleanup.releasedTasks.length > 0 || cleanup.failedMessages > 0) {
          team.updatedAt = this.now();
        }
      } else if (member.status !== nextStatus) {
        member.status = nextStatus;
        member.updatedAt = this.now();
        team.updatedAt = this.now();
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

  async watch(ctx: Plugin.Context, signal: AbortSignal): Promise<void> {
    try {
      for await (const event of ctx.event.subscribe({
        types: [
          "session.idle",
          "session.status",
          "session.execution.started",
          "session.execution.succeeded",
          "session.execution.failed",
          "session.execution.interrupted",
          "session.deleted",
        ],
        signal,
      })) {
        await this.handleEvent(
          event as {
            type: string;
            data?: {
              sessionID?: string;
              status?: { type?: string } | undefined;
            };
            durable?: { seq?: number };
          },
        );
      }
    } catch (error) {
      if (signal.aborted) return;
      console.error("[agent-teams] event subscription failed", error);
    }
  }

  private async markMessage(
    teamID: string,
    messageID: string,
    status: "failed" | "delivered",
  ): Promise<void> {
    await this.locks.run(teamID, async () => {
      const team = await this.store.get(teamID);
      if (!team) return;
      const message = team.messages.find((item) => item.id === messageID);
      if (!message || message.status !== "queued") return;
      message.status = status;
      if (status === "delivered") message.deliveredAt = this.now();
      team.updatedAt = this.now();
      await this.store.put(team);
    });
  }

  private async reload(teamID: string): Promise<TeamRecord> {
    const team = await this.store.get(teamID);
    if (!team) {
      throw new TeamError("TEAM_NOT_FOUND", `Team "${teamID}" no longer exists.`);
    }
    return team;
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
        this.assertTeamActor(cached, actorSessionID);
        return cached;
      }
    }

    const teams = await this.store.list();
    for (const team of teams) {
      this.indexTeam(team);
      if (
        team.leadSessionID === actorSessionID ||
        team.members.some((member) => member.sessionID === actorSessionID)
      ) {
        this.assertTeamActor(team, actorSessionID);
        return team;
      }
    }

    if (!createIfRoot) {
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
   * Mark a member removed and clean up everything that would otherwise point at
   * a session that can no longer act: release its in-progress tasks and fail
   * queued messages addressed to it.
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
      title: team.title,
      lead: { sessionID: team.leadSessionID, name: "lead" },
      members: team.members.map((member) => ({
        name: member.name,
        sessionID: member.sessionID,
        agent: member.agent,
        status: member.status,
        description: member.description,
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
