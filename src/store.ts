import { TeamError } from "./types";
import type {
  RetainedArtifact,
  TaskOwner,
  TeamMember,
  TeamMessage,
  TeamRecord,
  TeamTask,
  TeamUsageTotal,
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
  /**
   * Retained-artifact registry (#46/#47/#48): plugin-owned sessions and
   * worktrees that must survive their team record. Removal identity is
   * `kind` + `key` only.
   */
  listRetainedArtifacts(): Promise<RetainedArtifact[]>;
  putRetainedArtifacts(list: RetainedArtifact[]): Promise<void>;
  removeRetainedArtifacts(list: RetainedArtifact[]): Promise<void>;
}

const STORAGE_PREFIX = "team/";
const ARTIFACT_PREFIX = "artifact/";

export function teamStorageKey(teamID: string): string {
  return `${STORAGE_PREFIX}${teamID}`;
}

export function artifactStorageKey(
  kind: RetainedArtifact["kind"],
  key: string,
): string {
  return `${ARTIFACT_PREFIX}${kind}/${encodeURIComponent(key)}`;
}

function artifactIdentity(artifact: RetainedArtifact): string {
  return `${artifact.kind}\u0000${artifact.key}`;
}

export function normalizeRetainedArtifact(
  value: unknown,
  storageKey?: string,
): RetainedArtifact | undefined {
  const record = asRecord(value);
  let kind = asString(record?.kind);
  let key = asString(record?.key);
  if (storageKey?.startsWith(ARTIFACT_PREFIX)) {
    const rest = storageKey.slice(ARTIFACT_PREFIX.length);
    const slash = rest.indexOf("/");
    if (slash > 0) {
      const keyKind = rest.slice(0, slash);
      let decodedKey: string | undefined;
      try {
        decodedKey = decodeURIComponent(rest.slice(slash + 1));
      } catch {
        decodedKey = undefined;
      }
      if (kind !== "session" && kind !== "worktree") kind = keyKind;
      if (!key) key = decodedKey;
    }
  }
  if ((kind !== "session" && kind !== "worktree") || !key) return undefined;
  const name = asString(record?.name);
  return {
    kind,
    key,
    leadSessionID: asString(record?.leadSessionID) ?? "",
    ...(name ? { name } : {}),
    retainedAt: asNumber(record?.retainedAt) ?? 0,
  };
}

export function cloneTeam(team: TeamRecord): TeamRecord {
  return JSON.parse(JSON.stringify(team)) as TeamRecord;
}

export function newGeneration(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  const raw = uuid ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return raw.replace(/[^a-zA-Z0-9]/g, "").slice(0, 16);
}

export function createTeamRecord(
  leadSessionID: string,
  title: string,
  createdAt: number,
  generation = newGeneration(),
  location?: string,
): TeamRecord {
  return {
    schemaVersion: 1,
    id: leadSessionID,
    leadSessionID,
    generation,
    ...(location ? { location } : {}),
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
  const tokens = asRecord(member.tokens);
  const cost = asNumber(member.cost);
  const resultSchema = asRecord(member.resultSchema);
  const storedRaw = asRecord(member.storedResult);
  const storedTaskID = asString(storedRaw?.taskID);
  const storedCompletedAt = asNumber(storedRaw?.completedAt);
  const storedResult =
    storedRaw &&
    "value" in storedRaw &&
    storedRaw.value !== undefined &&
    storedTaskID &&
    storedCompletedAt !== undefined
      ? {
          value: storedRaw.value,
          taskID: storedTaskID,
          completedAt: storedCompletedAt,
        }
      : undefined;
  const worktree = asString(member.worktree);
  const contextSeedChars = asNumber(member.contextSeedChars);
  const tokenUsage =
    tokens &&
    typeof tokens.input === "number" &&
    typeof tokens.output === "number" &&
    typeof tokens.reasoning === "number" &&
    typeof tokens.cacheRead === "number" &&
    typeof tokens.cacheWrite === "number"
      ? {
          input: tokens.input,
          output: tokens.output,
          reasoning: tokens.reasoning,
          cacheRead: tokens.cacheRead,
          cacheWrite: tokens.cacheWrite,
        }
      : undefined;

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
    ...(cost !== undefined ? { cost } : {}),
    ...(tokenUsage ? { tokens: tokenUsage } : {}),
    ...(asNumber(member.usageUpdatedAt) !== undefined
      ? { usageUpdatedAt: asNumber(member.usageUpdatedAt) }
      : {}),
    ...(member.budgetExceeded === true ? { budgetExceeded: true } : {}),
    ...(resultSchema ? { resultSchema } : {}),
    ...(storedResult ? { storedResult } : {}),
    ...(worktree ? { worktree } : {}),
    ...(asString(member.worktreeBranch)
      ? { worktreeBranch: asString(member.worktreeBranch) }
      : {}),
    ...(member.sessionDeleted === true ? { sessionDeleted: true } : {}),
    ...(member.sessionDeletePending === true
      ? { sessionDeletePending: true }
      : {}),
    ...(member.seededContext === true ? { seededContext: true } : {}),
    ...(member.seededContext === true &&
    contextSeedChars !== undefined &&
    contextSeedChars >= 0
      ? { contextSeedChars }
      : {}),
  };
}

function normalizeTask(
  value: unknown,
  now: number,
  generation: string,
): TeamTask | undefined {
  const task = asRecord(value);
  if (!task) return undefined;
  const id = asString(task.id);
  const subject = asString(task.subject);
  if (!id || !subject) return undefined;

  const status = asString(task.status);
  const createdAt = asNumber(task.createdAt) ?? now;
  const revision = asNumber(task.revision);
  const owner = normalizeOwner(task.owner);
  const createdBy = normalizeOwner(task.createdBy);
  const completedBy = normalizeOwner(task.completedBy);
  const completedAt = asNumber(task.completedAt);
  const claimedAt = asNumber(task.claimedAt);
  const blockedBy = [
    ...new Set(
      asArray<unknown>(task.blockedBy)
        .map((item) => (typeof item === "string" ? item.trim() : ""))
        .filter((item) => item.length > 0),
    ),
  ];
  const writeScopes = [
    ...new Set(
      asArray<unknown>(task.writeScopes)
        .map((item) => (typeof item === "string" ? item.trim() : ""))
        .filter((item) => item.length > 0),
    ),
  ];

  return {
    id,
    generation:
      typeof task.generation === "string" && task.generation
        ? task.generation
        : generation,
    revision: revision !== undefined && revision >= 1 ? Math.floor(revision) : 1,
    subject,
    description: asString(task.description) ?? "",
    status:
      status && TASK_STATUSES.has(status)
        ? (status as TeamTask["status"])
        : "pending",
    ...(owner ? { owner } : {}),
    ...(createdBy ? { createdBy } : {}),
    ...(completedBy ? { completedBy } : {}),
    ...(completedAt !== undefined && completedAt >= 0
      ? { completedAt }
      : {}),
    ...(claimedAt !== undefined && claimedAt >= 0 ? { claimedAt } : {}),
    blockedBy,
    writeScopes,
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
    ...(message.delivery === "steer" || message.delivery === "queue"
      ? { delivery: message.delivery }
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

function dedupeBy<T>(items: readonly T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const item of items) {
    const value = key(item);
    if (seen.has(value)) continue;
    seen.add(value);
    result.push(item);
  }
  return result;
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
  if (value.schemaVersion !== undefined && value.schemaVersion !== 1) {
    return undefined;
  }
  const fallbackTime = 0;
  const createdAt = asNumber(value.createdAt) ?? fallbackTime;
  const generation =
    typeof value.generation === "string" && value.generation
      ? value.generation
      : `legacy${createdAt}`;
  const members = dedupeBy(
    asArray<unknown>(value.members)
      .map((item) => normalizeMember(item, fallbackTime))
      .filter((item): item is TeamMember => item !== undefined),
    (member) => member.name,
  );
  const tasks = dedupeBy(
    asArray<unknown>(value.tasks)
      .map((item) => normalizeTask(item, fallbackTime, generation))
      .filter((item): item is TeamTask => item !== undefined),
    (task) => task.id,
  );
  const messages = dedupeBy(
    asArray<unknown>(value.messages)
      .map((item) => normalizeMessage(item, fallbackTime))
      .filter((item): item is TeamMessage => item !== undefined),
    (message) => message.id,
  );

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

  const reservedNames = [
    ...new Set(
      asArray<unknown>(value.reservedNames).filter(
        (item): item is string => typeof item === "string" && item.length > 0,
      ),
    ),
  ];
  const retiredUsage = normalizeUsageTotal(value.retiredUsage);

  return {
    schemaVersion: 1,
    id: value.id,
    leadSessionID: value.leadSessionID,
    generation,
    ...(typeof value.location === "string" && value.location
      ? { location: value.location }
      : {}),
    title: typeof value.title === "string" ? value.title : "Agent team",
    createdAt,
    updatedAt: asNumber(value.updatedAt) ?? createdAt,
    members,
    tasks,
    messages,
    nextTaskNumber: taskNumber,
    nextMessageNumber: messageNumber,
    ...(reservedNames.length > 0 ? { reservedNames } : {}),
    ...(retiredUsage ? { retiredUsage } : {}),
  };
}

/**
 * Normalize the cumulative retired usage accumulated when removed-member
 * tombstones are evicted (#73). Requires non-negative finite cost and tokens;
 * an all-zero total is omitted to keep the field absent on fresh records.
 */
function normalizeUsageTotal(value: unknown): TeamUsageTotal | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const cost = asNumber(record.cost);
  const tokens = asNumber(record.tokens);
  if (
    cost === undefined ||
    tokens === undefined ||
    cost < 0 ||
    tokens < 0 ||
    (cost === 0 && tokens === 0)
  ) {
    return undefined;
  }
  return { cost, tokens };
}

export class PluginStorageTeamStore implements TeamStore {
  constructor(private readonly storage: StorageLike) {}

  async get(teamID: string): Promise<TeamRecord | undefined> {
    const raw = await this.storage.get(teamStorageKey(teamID));
    if (raw === undefined) return undefined;
    const team = normalizeTeam(raw);
    if (!team) {
      const version =
        raw && typeof raw === "object"
          ? (raw as Record<string, unknown>).schemaVersion
          : undefined;
      if (version !== undefined && version !== 1) {
        throw new TeamError(
          "TEAM_SCHEMA_UNSUPPORTED",
          `Team "${teamID}" uses schemaVersion ${String(version)}; this plugin supports version 1.`,
          { teamID, schemaVersion: version },
        );
      }
      throw new TeamError(
        "TEAM_RECORD_UNREADABLE",
        `Team "${teamID}" could not be read.`,
        { teamID },
      );
    }
    return team;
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
        if (team) {
          teams.push(team);
        } else {
          console.error(
            "[agent-teams] skipping unreadable team record",
            entry.key,
          );
        }
      }
      after = page.next;
    } while (after);
    return teams.sort((a, b) => a.createdAt - b.createdAt);
  }

  async listRetainedArtifacts(): Promise<RetainedArtifact[]> {
    const artifacts: RetainedArtifact[] = [];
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
        prefix: ARTIFACT_PREFIX,
        after,
        limit: 100,
      });
      for (const entry of page.entries) {
        const artifact = normalizeRetainedArtifact(entry.value, entry.key);
        if (artifact) {
          artifacts.push(artifact);
        } else {
          console.error(
            "[agent-teams] skipping unreadable retained artifact",
            entry.key,
          );
        }
      }
      after = page.next;
    } while (after);
    return artifacts.sort(
      (a, b) =>
        a.retainedAt - b.retainedAt ||
        a.kind.localeCompare(b.kind) ||
        a.key.localeCompare(b.key),
    );
  }

  async putRetainedArtifacts(list: RetainedArtifact[]): Promise<void> {
    for (const artifact of list) {
      const normalized = normalizeRetainedArtifact(
        JSON.parse(JSON.stringify(artifact)) as unknown,
      );
      if (!normalized) continue;
      await this.storage.set(
        artifactStorageKey(normalized.kind, normalized.key),
        normalized,
      );
    }
  }

  async removeRetainedArtifacts(list: RetainedArtifact[]): Promise<void> {
    for (const artifact of list) {
      if (!artifact?.kind || !artifact?.key) continue;
      await this.storage.remove(
        artifactStorageKey(artifact.kind, artifact.key),
      );
    }
  }
}

export class MemoryTeamStore implements TeamStore {
  private readonly teams = new Map<string, TeamRecord>();
  private readonly artifacts = new Map<string, RetainedArtifact>();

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

  async listRetainedArtifacts(): Promise<RetainedArtifact[]> {
    return [...this.artifacts.values()]
      .map((artifact) => JSON.parse(JSON.stringify(artifact)) as RetainedArtifact)
      .sort(
        (a, b) =>
          a.retainedAt - b.retainedAt ||
          a.kind.localeCompare(b.kind) ||
          a.key.localeCompare(b.key),
      );
  }

  async putRetainedArtifacts(list: RetainedArtifact[]): Promise<void> {
    for (const artifact of list) {
      const normalized = normalizeRetainedArtifact(
        JSON.parse(JSON.stringify(artifact)) as unknown,
      );
      if (!normalized) continue;
      this.artifacts.set(artifactIdentity(normalized), normalized);
    }
  }

  async removeRetainedArtifacts(list: RetainedArtifact[]): Promise<void> {
    for (const artifact of list) {
      if (!artifact?.kind || !artifact?.key) continue;
      this.artifacts.delete(artifactIdentity(artifact));
    }
  }
}
