import type { TeamRecord } from "./types";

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

/**
 * Tolerate fields added or removed across plugin versions. The durable shape is
 * deliberately small; a missing optional field is not a reason to discard a team.
 */
export function normalizeTeam(raw: unknown): TeamRecord | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const value = raw as Partial<TeamRecord> & Record<string, unknown>;
  if (typeof value.id !== "string" || typeof value.leadSessionID !== "string") {
    return undefined;
  }
  const members = asArray<TeamRecord["members"][number]>(value.members);
  const tasks = asArray<TeamRecord["tasks"][number]>(value.tasks);
  const messages = asArray<TeamRecord["messages"][number]>(value.messages);
  const createdAt =
    typeof value.createdAt === "number" ? value.createdAt : Date.now();
  return {
    schemaVersion: 1,
    id: value.id,
    leadSessionID: value.leadSessionID,
    title: typeof value.title === "string" ? value.title : "Agent team",
    createdAt,
    updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : createdAt,
    members,
    tasks,
    messages,
    nextTaskNumber:
      typeof value.nextTaskNumber === "number" ? value.nextTaskNumber : 1,
    nextMessageNumber:
      typeof value.nextMessageNumber === "number"
        ? value.nextMessageNumber
        : 1,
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
    do {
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
