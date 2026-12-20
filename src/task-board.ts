import {
  TeamError,
  MAX_DELETED_TASKS_RETAINED,
  type Actor,
  type CreateTaskInput,
  type TaskOwner,
  type TeamRecord,
  type TeamTask,
  type UpdateTaskInput,
} from "./types";

const MAX_SUBJECT_LENGTH = 200;
const MAX_DESCRIPTION_LENGTH = 20_000;
const MAX_WRITE_SCOPES = 50;
const MAX_WRITE_SCOPE_LENGTH = 512;

export function findTask(team: TeamRecord, id: string): TeamTask | undefined {
  return team.tasks.find((task) => task.id === id);
}

export function requireTask(team: TeamRecord, id: string): TeamTask {
  const task = findTask(team, id);
  if (!task) throw new TeamError("TASK_NOT_FOUND", `Task "${id}" not found.`);
  return task;
}

export function normalizeWriteScopes(scopes: readonly string[] | undefined): string[] {
  if (!scopes) return [];
  const normalized = new Set<string>();
  for (const raw of scopes) {
    const value = raw.trim().replaceAll("\\", "/");
    if (!value) {
      throw new TeamError("INVALID_WRITE_SCOPE", "Write scopes cannot be empty.");
    }
    if (value.length > MAX_WRITE_SCOPE_LENGTH) {
      throw new TeamError(
        "INVALID_WRITE_SCOPE",
        `Write scope "${raw.slice(0, 64)}..." exceeds ${MAX_WRITE_SCOPE_LENGTH} characters.`,
      );
    }
    if (
      value.startsWith("/") ||
      value.startsWith("~") ||
      /^[a-zA-Z]:/.test(value)
    ) {
      throw new TeamError(
        "INVALID_WRITE_SCOPE",
        `Write scope "${raw}" must be a workspace-relative path.`,
      );
    }
    const parts: string[] = [];
    for (const segment of value.split("/")) {
      if (!segment || segment === ".") continue;
      if (segment === "..") {
        throw new TeamError(
          "INVALID_WRITE_SCOPE",
          `Write scope "${raw}" must not contain "..".`,
        );
      }
      parts.push(segment);
    }
    const canonical = parts.join("/");
    if (!canonical) {
      throw new TeamError(
        "INVALID_WRITE_SCOPE",
        `Write scope "${raw}" does not name a path.`,
      );
    }
    normalized.add(canonical);
    if (normalized.size > MAX_WRITE_SCOPES) {
      throw new TeamError(
        "INVALID_WRITE_SCOPE",
        `A task may declare at most ${MAX_WRITE_SCOPES} write scopes.`,
      );
    }
  }
  return [...normalized].sort();
}

function cleanSubject(subject: string): string {
  const value = subject.trim();
  if (!value) throw new TeamError("INVALID_TASK", "Task subject cannot be empty.");
  if (value.length > MAX_SUBJECT_LENGTH) {
    throw new TeamError(
      "INVALID_TASK",
      `Task subject must be at most ${MAX_SUBJECT_LENGTH} characters.`,
    );
  }
  return value;
}

function cleanDescription(description: string | undefined): string {
  const value = (description ?? "").trim();
  if (value.length > MAX_DESCRIPTION_LENGTH) {
    throw new TeamError(
      "INVALID_TASK",
      `Task description must be at most ${MAX_DESCRIPTION_LENGTH} characters.`,
    );
  }
  return value;
}

/**
 * Validate that every dependency exists and that adding these edges to
 * `taskID` cannot create a cycle. Existing tasks are assumed valid.
 */
export function validateBlockedBy(
  tasks: readonly TeamTask[],
  taskID: string | undefined,
  blockedBy: readonly string[],
): string[] {
  const deps = [...new Set(blockedBy.map((id) => id.trim()).filter(Boolean))];
  const byID = new Map(tasks.map((task) => [task.id, task]));

  for (const dep of deps) {
    if (dep === taskID) {
      throw new TeamError("TASK_CYCLE", "A task cannot block itself.");
    }
    const target = byID.get(dep);
    if (!target) {
      throw new TeamError(
        "TASK_DEPENDENCY_NOT_FOUND",
        `Blocking task "${dep}" does not exist.`,
      );
    }
    if (target.status === "deleted") {
      throw new TeamError(
        "TASK_DEPENDENCY_DELETED",
        `Blocking task "${dep}" is deleted.`,
      );
    }
  }

  if (!taskID) return deps;

  const edges = new Map<string, readonly string[]>();
  for (const task of tasks) {
    edges.set(task.id, task.id === taskID ? deps : task.blockedBy);
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();

  const walk = (id: string): void => {
    if (visiting.has(id)) {
      throw new TeamError("TASK_CYCLE", "Task dependencies contain a cycle.");
    }
    if (visited.has(id)) return;
    visiting.add(id);
    for (const next of edges.get(id) ?? []) walk(next);
    visiting.delete(id);
    visited.add(id);
  };

  walk(taskID);
  return deps;
}

export function dependenciesSatisfied(
  task: TeamTask,
  tasks: readonly TeamTask[],
): boolean {
  const byID = new Map(tasks.map((item) => [item.id, item]));
  return task.blockedBy.every((id) => byID.get(id)?.status === "completed");
}

export function createTask(
  team: TeamRecord,
  input: CreateTaskInput,
  now: number,
  maxTasks: number,
  actor?: Actor,
): TeamTask {
  const active = team.tasks.filter((task) => task.status !== "deleted");
  if (active.length >= maxTasks) {
    throw new TeamError(
      "TASK_LIMIT",
      `The team task board is full (${maxTasks} non-deleted tasks).`,
    );
  }

  const subject = cleanSubject(input.subject);
  const description = cleanDescription(input.description);
  const blockedBy = validateBlockedBy(team.tasks, undefined, input.blockedBy ?? []);
  const writeScopes = normalizeWriteScopes(input.writeScopes);
  // An owned task still starts pending: ownership is recorded now, but the
  // task only becomes claimable once its dependencies complete (claim and
  // the completion wake-up are gated on that).
  const owner = input.owner ? resolveOwner(team, input.owner) : undefined;
  const id = `task-${team.nextTaskNumber}`;
  team.nextTaskNumber += 1;

  const task: TeamTask = {
    id,
    generation: team.generation,
    revision: 1,
    subject,
    description,
    status: "pending",
    ...(owner ? { owner } : {}),
    ...(actor
      ? { createdBy: { sessionID: actor.sessionID, name: actor.name } }
      : {}),
    blockedBy,
    writeScopes,
    createdAt: now,
    updatedAt: now,
  };
  team.tasks.push(task);
  team.updatedAt = now;
  return task;
}

function requireOwner(task: TeamTask, actor: Actor, action: string): void {
  if (actor.isLead) return;
  if (task.owner?.sessionID !== actor.sessionID) {
    // The creator may edit/delete a still-unowned pending task (e.g. one
    // they created for the board or were released from).
    const creatorCleanup =
      (action === "edit" || action === "delete") &&
      task.owner === undefined &&
      task.status === "pending" &&
      task.createdBy?.sessionID === actor.sessionID;
    if (!creatorCleanup) {
      throw new TeamError(
        "TASK_FORBIDDEN",
        `Only the task owner or the lead may ${action} task "${task.id}".`,
      );
    }
  }
}

/**
 * Apply one compare-and-set task transition. The caller serializes access per
 * team (see `KeyedMutex`), so a read-check-write is atomic within one server.
 */
export function updateTask(
  team: TeamRecord,
  input: UpdateTaskInput,
  actor: Actor,
  now: number,
): TeamTask {
  const task = requireTask(team, input.id);
  const expectedGeneration = input.generation ?? task.generation;
  if (
    task.generation !== team.generation ||
    expectedGeneration !== task.generation
  ) {
    throw new TeamError(
      "TASK_GENERATION_MISMATCH",
      `Task "${task.id}" belongs to a different team generation. Re-read the task.`,
      { expectedGeneration: task.generation, teamGeneration: team.generation },
    );
  }
  if (task.revision !== input.revision) {
    throw new TeamError(
      "TASK_STALE_REVISION",
      `Task "${task.id}" is at revision ${task.revision}, not ${input.revision}.`,
      { currentRevision: task.revision },
    );
  }
  if (task.status === "deleted") {
    throw new TeamError("TASK_DELETED", `Task "${task.id}" is deleted.`);
  }

  switch (input.action) {
    case "claim": {
      if (task.status !== "pending") {
        throw new TeamError(
          "TASK_NOT_PENDING",
          `Task "${task.id}" is ${task.status}; only pending tasks can be claimed.`,
        );
      }
      if (!dependenciesSatisfied(task, team.tasks)) {
        throw new TeamError(
          "TASK_BLOCKED",
          `Task "${task.id}" still has incomplete dependencies.`,
        );
      }
      // A task pre-assigned to someone else stays theirs to claim.
      if (
        task.owner &&
        task.owner.sessionID !== actor.sessionID &&
        !actor.isLead
      ) {
        throw new TeamError(
          "TASK_FORBIDDEN",
          `Only the task owner or the lead may claim task "${task.id}".`,
        );
      }
      task.owner = { sessionID: actor.sessionID, name: actor.name };
      task.status = "in_progress";
      task.claimedAt = now;
      break;
    }
    case "complete": {
      if (task.status !== "in_progress") {
        throw new TeamError(
          "TASK_NOT_IN_PROGRESS",
          `Task "${task.id}" is ${task.status}; only in-progress tasks can be completed.`,
        );
      }
      requireOwner(task, actor, "complete");
      if (!dependenciesSatisfied(task, team.tasks)) {
        throw new TeamError(
          "TASK_BLOCKED",
          `Task "${task.id}" has incomplete dependencies and cannot be completed.`,
        );
      }
      task.status = "completed";
      task.completedBy = { sessionID: actor.sessionID, name: actor.name };
      task.completedAt = now;
      task.claimedAt = undefined;
      break;
    }
    case "release": {
      if (task.status !== "in_progress") {
        throw new TeamError(
          "TASK_NOT_IN_PROGRESS",
          `Task "${task.id}" is ${task.status}; only in-progress tasks can be released.`,
        );
      }
      requireOwner(task, actor, "release");
      task.status = "pending";
      task.owner = undefined;
      task.claimedAt = undefined;
      break;
    }
    case "reopen": {
      if (task.status !== "completed") {
        throw new TeamError(
          "TASK_NOT_COMPLETED",
          `Task "${task.id}" is ${task.status}; only completed tasks can be reopened.`,
        );
      }
      requireOwner(task, actor, "reopen");
      const blockingDependents = team.tasks.filter(
        (item) =>
          (item.status === "in_progress" || item.status === "completed") &&
          item.blockedBy.includes(task.id),
      );
      if (blockingDependents.length > 0) {
        throw new TeamError(
          "TASK_HAS_ACTIVE_DEPENDENTS",
          `Task "${task.id}" is blocking in-progress or completed tasks: ${blockingDependents
            .map((item) => item.id)
            .join(", ")}.`,
          {
            dependents: blockingDependents.map((item) => item.id),
            statuses: blockingDependents.map((item) => item.status),
          },
        );
      }
      task.status = "pending";
      task.owner = undefined;
      task.completedBy = undefined;
      task.completedAt = undefined;
      task.claimedAt = undefined;
      break;
    }
    case "edit": {
      requireOwner(task, actor, "edit");
      const nextSubject =
        input.subject !== undefined ? cleanSubject(input.subject) : task.subject;
      const nextDescription =
        input.description !== undefined
          ? cleanDescription(input.description)
          : task.description;
      const nextBlockedBy =
        input.blockedBy !== undefined
          ? validateBlockedBy(team.tasks, task.id, input.blockedBy)
          : task.blockedBy;
      if (
        task.status === "in_progress" &&
        input.blockedBy !== undefined &&
        !dependenciesSatisfied(
          { ...task, blockedBy: nextBlockedBy },
          team.tasks,
        )
      ) {
        throw new TeamError(
          "TASK_BLOCKED",
          `Task "${task.id}" cannot be edited into a blocked in-progress state.`,
        );
      }
      if (
        task.status === "completed" &&
        input.blockedBy !== undefined
      ) {
        const incomplete = nextBlockedBy.filter(
          (id) => team.tasks.find((item) => item.id === id)?.status !== "completed",
        );
        if (incomplete.length > 0) {
          throw new TeamError(
            "TASK_BLOCKED",
            `Task "${task.id}" is completed and cannot take incomplete dependencies: ${incomplete.join(", ")}.`,
            { dependencies: incomplete },
          );
        }
      }
      // Validate everything before mutating anything so a failed edit
      // leaves the task untouched (previously a bad writeScopes value
      // could half-apply the subject/description/blockedBy changes).
      const nextWriteScopes =
        input.writeScopes !== undefined
          ? normalizeWriteScopes(input.writeScopes)
          : task.writeScopes;
      task.subject = nextSubject;
      task.description = nextDescription;
      task.blockedBy = nextBlockedBy;
      task.writeScopes = nextWriteScopes;
      break;
    }
    case "reassign": {
      if (!actor.isLead) {
        throw new TeamError("TASK_FORBIDDEN", "Only the lead may reassign tasks.");
      }
      if (!input.owner) {
        throw new TeamError("TASK_OWNER_REQUIRED", "Reassign requires an owner.");
      }
      const owner = resolveOwner(team, input.owner);
      if (task.status === "completed") {
        throw new TeamError(
          "TASK_NOT_ASSIGNABLE",
          `Task "${task.id}" is ${task.status} and cannot be reassigned.`,
        );
      }
      // Pre-assignment is allowed while blocked: the task stays pending
      // (owner recorded) until its dependencies complete, then the owner
      // is woken to claim it. Ready tasks go straight to in_progress.
      task.owner = owner;
      const ready = dependenciesSatisfied(task, team.tasks);
      task.status = ready ? "in_progress" : "pending";
      task.claimedAt = ready ? now : undefined;
      break;
    }
    case "delete": {
      requireOwner(task, actor, "delete");
      const dependents = team.tasks.filter(
        (item) =>
          item.status !== "deleted" &&
          item.id !== task.id &&
          item.blockedBy.includes(task.id),
      );
      if (dependents.length > 0) {
        throw new TeamError(
          "TASK_HAS_DEPENDENTS",
          `Task "${task.id}" is a dependency of ${dependents
            .map((item) => item.id)
            .join(", ")}; remove those dependencies first.`,
          { dependents: dependents.map((item) => item.id) },
        );
      }
      task.status = "deleted";
      task.owner = undefined;
      task.claimedAt = undefined;
      break;
    }
    default: {
      throw new TeamError(
        "TASK_ACTION_UNKNOWN",
        `Unknown task action "${(input as UpdateTaskInput).action}".`,
      );
    }
  }

  task.revision += 1;
  task.updatedAt = now;
  team.updatedAt = now;
  return task;
}

export function resolveOwner(team: TeamRecord, name: string): TaskOwner {
  if (name === "lead") {
    return { sessionID: team.leadSessionID, name: "lead" };
  }
  const member = team.members.find((item) => item.name === name);
  if (!member) {
    throw new TeamError("TASK_OWNER_NOT_FOUND", `Unknown teammate "${name}".`);
  }
  if (member.status === "removed" || member.status === "failed") {
    throw new TeamError(
      "TASK_OWNER_NOT_FOUND",
      `Teammate "${name}" is ${member.status} and cannot own tasks.`,
    );
  }
  return { sessionID: member.sessionID, name: member.name };
}

export function writeScopeWarnings(team: TeamRecord): Array<{
  taskA: string;
  taskB: string;
  scopes: string[];
}> {
  // Pending tasks count too: an overlap between two not-yet-claimed tasks
  // is worth surfacing before both are claimed.
  const active = team.tasks.filter(
    (task) => task.status === "in_progress" || task.status === "pending",
  );
  const warnings: Array<{ taskA: string; taskB: string; scopes: string[] }> = [];
  for (let i = 0; i < active.length; i += 1) {
    for (let j = i + 1; j < active.length; j += 1) {
      const a = active[i]!;
      const b = active[j]!;
      const overlaps = new Set<string>();
      for (const left of a.writeScopes) {
        for (const right of b.writeScopes) {
          if (
            left === right ||
            left.startsWith(`${right}/`) ||
            right.startsWith(`${left}/`)
          ) {
            overlaps.add(left.length <= right.length ? left : right);
          }
        }
      }
      if (overlaps.size > 0) {
        warnings.push({
          taskA: a.id,
          taskB: b.id,
          scopes: [...overlaps].sort(),
        });
      }
    }
  }
  return warnings;
}

export function visibleTasks(team: TeamRecord): TeamTask[] {
  return team.tasks.filter((task) => task.status !== "deleted");
}

/**
 * Evict oldest deleted-task tombstones past the retention bound (#30).
 * Task IDs come from the team's monotonic `nextTaskNumber`, so eviction can
 * never recycle an ID; a later reference to an evicted ID resolves as
 * not-found, exactly like a dependency on a missing task. Live tasks are
 * never evicted (a deleted task cannot be a live task's dependency — the
 * delete action refuses while non-deleted dependents exist).
 */
export function pruneDeletedTasks(
  team: TeamRecord,
  keep: number = MAX_DELETED_TASKS_RETAINED,
): boolean {
  const deleted = team.tasks.filter((task) => task.status === "deleted");
  if (deleted.length <= keep) return false;
  // Evict the oldest deletions first (`updatedAt` is set when the task is
  // deleted), matching removed-member eviction; array order is creation
  // order, which would discard a freshly deleted old task before older
  // tombstones. Array.prototype.sort is stable, so ties keep board order.
  const evict = new Set(
    [...deleted]
      .sort((a, b) => a.updatedAt - b.updatedAt)
      .slice(0, deleted.length - keep)
      .map((task) => task.id),
  );
  team.tasks = team.tasks.filter((task) => !evict.has(task.id));
  return true;
}

export function taskSummary(team: TeamRecord): {
  total: number;
  pending: number;
  in_progress: number;
  completed: number;
} {
  const tasks = visibleTasks(team);
  return {
    total: tasks.length,
    pending: tasks.filter((task) => task.status === "pending").length,
    in_progress: tasks.filter((task) => task.status === "in_progress").length,
    completed: tasks.filter((task) => task.status === "completed").length,
  };
}
