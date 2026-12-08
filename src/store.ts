import type {
  TaskOwner,
  TeamMember,
  TeamMessage,
  TeamRecord,
  TeamTask,
} from "./types";

/** Minimal storage surface shared by `ctx.storage` and tests. */
export interface StorageLike {
  get(key: string): Promise<unknown>;
  set(key: string, value: any): Promise<void>;
  remove(key: string): Promise<void>;
  scan(options: {
    prefix: string;
    after?: string;
    limit?: number;
  }): Promise<{
    entries: readonly { key: string; value: unknown }[];
    next?: string;
  }>;
}

export interface TeamStore {
  get(teamID: string): Promise<TeamRecord | undefined>;
  put(team: TeamRecord): Promise<void>;
  remove(teamID: string): Promise<void>;
  list(): Promise<TeamRecord[]>;
}

const STORAGE_PREFIX = "team/";

export function teamStorageKey(teamID: string): string {
  return `${STORAGE_PREFIX}${teamID}`;
}

export function cloneTeam(team: TeamRecord): TeamRecord {
  return JSON.parse(JSON.stringify(team)) as TeamRecord;
}

export function createTeamRecord(
  leadSessionID: string,
  title: string,
  createdAt: number,
): TeamRecord {
  return {
    schemaVersion: 1,
    id: leadSessionID,
    leadSessionID,
    title,
    createdAt,
    updatedAt: createdAt,
    members: [],
    tasks: [],
    messages: [],
    nextTaskNumber: 1,
    nextMessageNumber: 1,
  };
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

const MEMBER_STATUSES = new Set([
  "starting",
  "running",
  "inactive",
  "failed",
  "removed",
]);
const TASK_STATUSES = new Set(["pending", "in_progress", "completed", "deleted"]);
const MESSAGE_STATUSES = new Set(["queued", "delivered", "failed"]);

function normalizeOwner(value: unknown): TaskOwner | undefined {
  const owner = asRecord(value);
  if (!owner) return undefined;
  const sessionID = asString(owner.sessionID);
  const name = asString(owner.name);
  return sessionID && name ? { sessionID, name } : undefined;
}

function normalizeMember(value: unknown, now: number): TeamMember | undefined {
  const member = asRecord(value);
  if (!member) return undefined;
  const name = asString(member.name);
  const sessionID = asString(member.sessionID);
  const agent = asString(member.agent);
  if (!name || !sessionID || !agent) return undefined;

  const status = asString(member.status);
  const createdAt = asNumber(member.createdAt) ?? now;
  const model = asRecord(member.model);
  const providerID = asString(model?.providerID);
  const modelID = asString(model?.id);

  return {
    name,
    sessionID,
    agent,
    ...(providerID && modelID
      ? {
          model: {
            providerID,
            id: modelID,
            ...(asString(model?.variant)
              ? { variant: asString(model?.variant) }
              : {}),
          },
        }
      : {}),
    description: asString(member.description) ?? "",
    status:
      status && MEMBER_STATUSES.has(status)
        ? (status as TeamMember["status"])
        : "inactive",
    createdAt,
    updatedAt: asNumber(member.updatedAt) ?? createdAt,
    ...(asNumber(member.removedAt) !== undefined
      ? { removedAt: asNumber(member.removedAt) }
      : {}),
    ...(asNumber(member.lastEventAt) !== undefined
      ? { lastEventAt: asNumber(member.lastEventAt) }
      : {}),
    ...(asNumber(member.lastEventSeq) !== undefined
      ? { lastEventSeq: asNumber(member.lastEventSeq) }
      : {}),
    ...(asString(member.lastError)
      ? { lastError: asString(member.lastError) }
      : {}),
  };
}

function normalizeTask(value: unknown, now: number): TeamTask | undefined {
  const task = asRecord(value);
  if (!task) return undefined;
  const id = asString(task.id);
  const subject = asString(task.subject);
  if (!id || !subject) return undefined;

  const status = asString(task.status);
  const createdAt = asNumber(task.createdAt) ?? now;
  const revision = asNumber(task.revision);
  const owner = normalizeOwner(task.owner);

  return {
    id,
    revision: revision !== undefined && revision >= 1 ? Math.floor(revision) : 1,
    subject,
    description: asString(task.description) ?? "",
    status:
      status && TASK_STATUSES.has(status)
        ? (status as TeamTask["status"])
        : "pending",
    ...(owner ? { owner } : {}),
    blockedBy: asArray<unknown>(task.blockedBy).filter(
      (item): item is string => typeof item === "string" && item.length > 0,
    ),
    writeScopes: asArray<unknown>(task.writeScopes).filter(
      (item): item is string => typeof item === "string" && item.length > 0,
    ),
    createdAt,
    updatedAt: asNumber(task.updatedAt) ?? createdAt,
  };
}

function normalizeMessage(
  value: unknown,
  now: number,
): TeamMessage | undefined {
  const message = asRecord(value);
  if (!message) return undefined;
  const id = asString(message.id);
  const text = asString(message.text);
  const from = normalizeOwner(message.from);
  const to = normalizeOwner(message.to);
  if (!id || text === undefined || !from || !to) return undefined;

  const status = asString(message.status);
  const createdAt = asNumber(message.createdAt) ?? now;
  return {
    id,
    from,
    to,
    text,
    status:
      status && MESSAGE_STATUSES.has(status)
        ? (status as TeamMessage["status"])
        : "failed",
    createdAt,
    ...(asNumber(message.deliveredAt) !== undefined
      ? { deliveredAt: asNumber(message.deliveredAt) }
      : {}),
  };
}

function highestSuffix(ids: readonly string[], prefix: string): number {
  let highest = 0;
  for (const id of ids) {
    if (!id.startsWith(prefix)) continue;
    const suffix = Number(id.slice(prefix.length));
    if (Number.isInteger(suffix) && suffix > highest) highest = suffix;
  }
  return highest;
}

/**
 * Tolerate fields added or removed across plugin versions. Invalid nested
 * records are dropped or defaulted rather than being allowed to crash the
 * coordinator, and ID counters are recovered from existing records.
 */
export function normalizeTeam(raw: unknown): TeamRecord | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const value = raw as Partial<TeamRecord> & Record<string, unknown>;
  if (typeof value.id !== "string" || typeof value.leadSessionID !== "string") {
    return undefined;
  }
  if (value.id !== value.leadSessionID) return undefined;
  const now = Date.now();
  const createdAt = asNumber(value.createdAt) ?? now;
  const members = asArray<unknown>(value.members)
    .map((item) => normalizeMember(item, now))
    .filter((item): item is TeamMember => item !== undefined);
  const tasks = asArray<unknown>(value.tasks)
    .map((item) => normalizeTask(item, now))
    .filter((item): item is TeamTask => item !== undefined);
  const messages = asArray<unknown>(value.messages)
    .map((item) => normalizeMessage(item, now))
    .filter((item): item is TeamMessage => item !== undefined);

  const taskNumber =
    Math.max(
      highestSuffix(tasks.map((task) => task.id), "task-"),
      Math.floor(asNumber(value.nextTaskNumber) ?? 1) - 1,
    ) + 1;
  const messageNumber =
    Math.max(
      highestSuffix(messages.map((message) => message.id), "msg-"),
      Math.floor(asNumber(value.nextMessageNumber) ?? 1) - 1,
    ) + 1;

  return {
    schemaVersion: 1,
    id: value.id,
    leadSessionID: value.leadSessionID,
    title: typeof value.title === "string" ? value.title : "Agent team",
    createdAt,
    updatedAt: asNumber(value.updatedAt) ?? createdAt,
    members,
    tasks,
    messages,
    nextTaskNumber: taskNumber,
    nextMessageNumber: messageNumber,
  };
}

export class PluginStorageTeamStore implements TeamStore {
  constructor(private readonly storage: StorageLike) {}

  async get(teamID: string): Promise<TeamRecord | undefined> {
    const raw = await this.storage.get(teamStorageKey(teamID));
    return raw === undefined ? undefined : normalizeTeam(raw);
  }

  async put(team: TeamRecord): Promise<void> {
    await this.storage.set(teamStorageKey(team.id), cloneTeam(team));
  }

  async remove(teamID: string): Promise<void> {
    await this.storage.remove(teamStorageKey(teamID));
  }

  async list(): Promise<TeamRecord[]> {
    const teams: TeamRecord[] = [];
    let after: string | undefined;
    const seen = new Set<string>();
    let pages = 0;
    do {
      if (after) {
        if (seen.has(after)) {
          throw new Error(`Storage scan repeated cursor "${after}".`);
        }
        seen.add(after);
      }
      pages += 1;
      if (pages > 10_000) {
        throw new Error("Storage scan exceeded 10,000 pages.");
      }
      const page = await this.storage.scan({
        prefix: STORAGE_PREFIX,
        after,
        limit: 100,
      });
      for (const entry of page.entries) {
        const team = normalizeTeam(entry.value);
        if (team) teams.push(team);
      }
      after = page.next;
    } while (after);
    return teams.sort((a, b) => a.createdAt - b.createdAt);
  }
}

export class MemoryTeamStore implements TeamStore {
  private readonly teams = new Map<string, TeamRecord>();

  async get(teamID: string): Promise<TeamRecord | undefined> {
    const team = this.teams.get(teamID);
    return team ? cloneTeam(team) : undefined;
  }

  async put(team: TeamRecord): Promise<void> {
    this.teams.set(team.id, cloneTeam(team));
  }

  async remove(teamID: string): Promise<void> {
    this.teams.delete(teamID);
  }

  async list(): Promise<TeamRecord[]> {
    return [...this.teams.values()]
      .map(cloneTeam)
      .sort((a, b) => a.createdAt - b.createdAt);
  }
}
