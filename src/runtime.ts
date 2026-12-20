import { stat } from "node:fs/promises";
import type { Plugin } from "@opencode/plugin";
import type { Agent } from "@opencode/schema/agent";
import type { Model } from "@opencode/schema/model";
import type { Session } from "@opencode/schema/session";
import type { PermissionRule } from "./agent-policy";
import { samePath } from "./paths";
import { TeamError, type AgentMode, type Delivery, type ModelRef } from "./types";

export interface RuntimeAgent {
  id: string;
  mode: AgentMode;
  permissions?: PermissionRule[];
}

export interface RuntimeSession {
  id: string;
  parentID?: string;
  title?: string;
  agent?: string;
  location?: { directory: string };
  outcome?: "succeeded" | "failed" | "interrupted";
  cost?: number;
  tokens?: {
    input: number;
    output: number;
    reasoning: number;
    cacheRead: number;
    cacheWrite: number;
  };
  time?: {
    busy?: number;
    idle?: number;
  };
}

/** Minimal session row for the startup orphan sweep (#29). */
export interface RuntimeSessionSummary {
  id: string;
  parentID?: string;
  title?: string;
  /** Session creation time (ms epoch), when the host reports one. */
  createdAt?: number;
}

/** Minimal worktree row for the startup orphan sweep (#29). */
export interface RuntimeWorktreeEntry {
  directory: string;
  /** Directory creation time (ms epoch), when the host/filesystem reports one. */
  createdAt?: number;
}

export interface CreateChildInput {
  parentID: string;
  agent: string;
  title: string;
  model?: ModelRef;
  /** Create the child session in this directory instead of the parent's checkout. */
  location?: { directory: string };
  signal?: AbortSignal;
}

export interface PromptInput {
  sessionID: string;
  text: string;
  delivery: Delivery;
  /** Stable inbox id, so a transport retry returns the original item. */
  id?: string;
  metadata?: Record<string, string>;
  resume?: boolean;
  signal?: AbortSignal;
}

/**
 * The narrow runtime seam used by the coordinator. Tests provide a fake
 * implementation; production provides the OpenCode adapter below.
 */
export interface TeamRuntime {
  getAgent(agentID: string): Promise<RuntimeAgent | undefined>;
  getSession(sessionID: string): Promise<RuntimeSession | undefined>;
  createChild(input: CreateChildInput): Promise<{ sessionID: string }>;
  prompt(input: PromptInput): Promise<{ messageID?: string }>;
  getLastAssistantText(sessionID: string, signal?: AbortSignal): Promise<string | undefined>;
  /**
   * Recent user/assistant text from a session, formatted as `user: ...` and
   * `assistant: ...` blocks. Returns undefined when there is no text. The
   * result is capped at `maxChars`; earlier messages are dropped and marked.
   */
  getConversationText(
    sessionID: string,
    maxChars: number,
    signal?: AbortSignal,
  ): Promise<string | undefined>;
  interrupt(sessionID: string, signal?: AbortSignal): Promise<{ interrupted: boolean }>;
  removeSession(sessionID: string, signal?: AbortSignal): Promise<void>;
  createWorktree(
    name: string,
    signal?: AbortSignal,
  ): Promise<{ directory: string; branch?: string }>;
  removeWorktree(directory: string, signal?: AbortSignal): Promise<void>;
  /**
   * Inventory for the startup orphan sweep (#29). Optional: runtimes that
   * cannot enumerate sessions/worktrees skip the sweep rather than guess.
   * Entries must be scoped to this plugin instance's location/project.
   */
  listSessions?(signal?: AbortSignal): Promise<RuntimeSessionSummary[]>;
  listWorktrees?(signal?: AbortSignal): Promise<RuntimeWorktreeEntry[]>;
}

export const CONVERSATION_TRUNCATION_MARKER =
  "[... earlier conversation truncated ...]";

const CONVERSATION_SEPARATOR = "\n\n";

interface AssistantContentPart {
  type: string;
  text?: string;
}

function assistantText(message: { content: AssistantContentPart[] }): string {
  return message.content
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("\n")
    .trim();
}

function userText(message: {
  text?: string;
  content?: AssistantContentPart[];
}): string {
  if (typeof message.text === "string" && message.text.trim()) {
    return message.text.trim();
  }
  return message.content ? assistantText({ content: message.content }) : "";
}

/**
 * Keep the most recent whole messages that fit the budget. If the newest
 * message alone is too large, keep its end (the conclusion) and mark the
 * excerpt as truncated from the beginning.
 */
function composeConversation(
  blocks: string[],
  maxChars: number,
): string | undefined {
  if (blocks.length === 0) return undefined;
  const budget = Math.max(0, Math.floor(maxChars));
  const selected = recentBlocks(blocks, budget);
  if (selected.length === blocks.length) {
    return selected.join(CONVERSATION_SEPARATOR);
  }

  const contentBudget =
    budget - CONVERSATION_TRUNCATION_MARKER.length - CONVERSATION_SEPARATOR.length;
  if (contentBudget <= 0) {
    return CONVERSATION_TRUNCATION_MARKER.slice(0, budget);
  }
  const recent = recentBlocks(blocks, contentBudget);
  if (recent.length === 0) {
    const newest = blocks[blocks.length - 1]!;
    return `${CONVERSATION_TRUNCATION_MARKER}${CONVERSATION_SEPARATOR}${newest.slice(-contentBudget)}`;
  }
  return `${CONVERSATION_TRUNCATION_MARKER}${CONVERSATION_SEPARATOR}${recent.join(CONVERSATION_SEPARATOR)}`;
}

function recentBlocks(blocks: string[], budget: number): string[] {
  const kept: string[] = [];
  let used = 0;
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index]!;
    const separator = kept.length > 0 ? CONVERSATION_SEPARATOR.length : 0;
    if (used + separator + block.length > budget) break;
    kept.unshift(block);
    used += separator + block.length;
  }
  return kept;
}

export function createOpenCodeRuntime(ctx: Plugin.Context): TeamRuntime {
  return {
    async getAgent(agentID) {
      try {
        const result = await ctx.agent.get({ agentID: agentID as Agent.ID });
        return {
          id: result.data.id,
          mode: result.data.mode as AgentMode,
          ...(result.data.permissions
            ? { permissions: result.data.permissions as PermissionRule[] }
            : {}),
        };
      } catch (error) {
        if (isAgentNotFoundError(error)) return undefined;
        throw error;
      }
    },

    async getSession(sessionID) {
      try {
        const session = await ctx.session.get({
          sessionID: sessionID as Session.ID,
        });
        return {
          id: session.id,
          parentID: session.parentID,
          title: session.title,
          agent: session.agent,
          ...(session.location
            ? { location: { directory: session.location.directory } }
            : {}),
          outcome: session.outcome,
          cost: session.cost,
          tokens: session.tokens
            ? {
                input: session.tokens.input,
                output: session.tokens.output,
                reasoning: session.tokens.reasoning,
                cacheRead: session.tokens.cache.read,
                cacheWrite: session.tokens.cache.write,
              }
            : undefined,
          time: session.time
            ? { busy: session.time.busy, idle: session.time.idle }
            : undefined,
        };
      } catch (error) {
        if (isNotFoundError(error)) return undefined;
        throw error;
      }
    },

    async createChild(input) {
      const session = await ctx.session.create(
        {
          parentID: input.parentID as Session.ID,
          agent: input.agent as Agent.ID,
          title: input.title,
          model: input.model as Model.Ref | undefined,
          ...(input.location ? { location: input.location } : {}),
        },
        input.signal ? { signal: input.signal } : undefined,
      );
      // OpenCode 2.6.4 ignores `location` when `parentID` is set (the child
      // is created at the parent's directory). Move the child explicitly when
      // the created location does not match the requested one, so a worktree
      // teammate really runs in its worktree; a failed move propagates and
      // the spawn compensates instead of reporting false isolation.
      const createdDirectory = (
        session as { location?: { directory?: string } }
      ).location?.directory;
      if (
        input.location &&
        (createdDirectory === undefined ||
          !samePath(createdDirectory, input.location.directory))
      ) {
        try {
          await ctx.session.move(
            {
              sessionID: session.id as Session.ID,
              directory: input.location.directory,
            },
            input.signal ? { signal: input.signal } : undefined,
          );
        } catch (error) {
          // The child already exists at the parent's location: remove it
          // best-effort before rethrowing so a failed worktree spawn never
          // leaves an orphaned child session behind. The move failure wins.
          try {
            await ctx.session.remove({ sessionID: session.id as Session.ID });
          } catch {
            // Cleanup is best-effort; the move failure is reported.
          }
          throw error;
        }
      }
      return { sessionID: session.id };
    },

    async prompt(input) {
      const accepted = await ctx.session.prompt(
        {
          sessionID: input.sessionID as Session.ID,
          id: input.id,
          text: input.text,
          delivery: input.delivery,
          metadata: input.metadata,
          resume: input.resume,
        },
        input.signal ? { signal: input.signal } : undefined,
      );
      return { messageID: accepted.id };
    },

    async getLastAssistantText(sessionID, signal) {
      const messages = await ctx.session.context(
        { sessionID: sessionID as Session.ID },
        signal ? { signal } : undefined,
      );
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index]!;
        if (message.type !== "assistant") continue;
        const text = assistantText(message);
        if (text) return text;
      }
      return undefined;
    },

    async getConversationText(sessionID, maxChars, signal) {
      const messages = await ctx.session.context(
        { sessionID: sessionID as Session.ID },
        signal ? { signal } : undefined,
      );
      const blocks: string[] = [];
      for (const message of messages) {
        if (message.type === "user") {
          const text = userText(message);
          if (text) blocks.push(`user: ${text}`);
        } else if (message.type === "assistant") {
          const text = assistantText(message);
          if (text) blocks.push(`assistant: ${text}`);
        }
      }
      return composeConversation(blocks, maxChars);
    },

    async interrupt(sessionID, signal) {
      const result = await ctx.session.interrupt(
        { sessionID: sessionID as Session.ID },
        signal ? { signal } : undefined,
      );
      return { interrupted: result.interrupted };
    },

    async removeSession(sessionID, signal) {
      try {
        await ctx.session.remove(
          { sessionID: sessionID as Session.ID },
          signal ? { signal } : undefined,
        );
      } catch (error) {
        // Already gone is success: cleanup retries must be idempotent.
        if (isNotFoundError(error)) return;
        throw error;
      }
    },

    async createWorktree(name, signal) {
      if (signal?.aborted) {
        throw new TeamError("ABORTED", "Worktree creation was aborted.");
      }
      try {
        const worktree = await ctx.worktree.create(
          {
            projectID: ctx.location.project.id,
            name,
          },
          signal ? { signal } : undefined,
        );
        // The host create call returns only the directory; read the branch
        // best-effort so the team record can audit it. Failure to read it
        // never fails the spawn.
        let branch: string | undefined;
        try {
          const vcs = await ctx.vcs.get(
            { location: { directory: worktree.directory } },
            signal ? { signal } : undefined,
          );
          branch = vcs.data.branch?.current;
        } catch {
          branch = undefined;
        }
        return {
          directory: worktree.directory,
          ...(branch ? { branch } : {}),
        };
      } catch (error) {
        if (signal?.aborted) {
          throw new TeamError("ABORTED", "Worktree creation was aborted.");
        }
        throw new TeamError(
          "WORKTREE_CREATE_FAILED",
          `Could not create worktree "${name}".`,
          { name, cause: String(error) },
        );
      }
    },

    async removeWorktree(directory, signal) {
      if (signal?.aborted) {
        throw new TeamError("ABORTED", "Worktree removal was aborted.");
      }
      try {
        // Never discard uncommitted work implicitly. A dirty worktree fails to
        // remove and the caller reports that failure to the lead.
        await ctx.worktree.remove(
          {
            projectID: ctx.location.project.id,
            directory,
            force: false,
          },
          signal ? { signal } : undefined,
        );
      } catch (error) {
        if (signal?.aborted) {
          throw new TeamError("ABORTED", "Worktree removal was aborted.");
        }
        // Already gone is success (#37): cleanup retries must be idempotent,
        // mirroring removeSession above. OpenCode 2.6.4 reports a missing
        // directory as Worktree.DirectoryUnavailableError (no 404/status),
        // which isNotFoundError alone does not recognize.
        if (isNotFoundError(error) || isWorktreeDirectoryMissingError(error)) {
          return;
        }
        throw new TeamError(
          "WORKTREE_REMOVE_FAILED",
          `Could not remove worktree "${directory}".`,
          { directory, cause: String(error) },
        );
      }
    },

    async listSessions(signal) {
      // OpenCode 2.6.4 pages session.list (default: newest 50) and returns
      // cursor.next on non-final pages. Follow it so the orphan sweep,
      // verified-missing checks, and retained-artifact GC see every session
      // instead of just the newest page. Hosts that return everything in one
      // response (no cursor.next) keep the single-page behavior.
      const rows: ReturnType<typeof sessionListRows> = [];
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < MAX_SESSION_LIST_PAGES; page += 1) {
        const output = (await ctx.session.list(
          {
            directory: ctx.location.directory,
            ...(cursor ? { cursor } : {}),
          } as never,
          signal ? { signal } : undefined,
        )) as unknown;
        rows.push(...sessionListRows(output));
        const next = sessionListCursor(output);
        if (!next || seenCursors.has(next)) break;
        seenCursors.add(next);
        cursor = next;
        if (page === MAX_SESSION_LIST_PAGES - 1) {
          console.error(
            `[agent-teams] session listing stopped after ${MAX_SESSION_LIST_PAGES} pages; inventory may be incomplete`,
          );
        }
      }
      return rows.map((row) => ({
        id: row.id,
        ...(row.parentID ? { parentID: row.parentID } : {}),
        ...(row.title ? { title: row.title } : {}),
        ...(row.createdAt !== undefined ? { createdAt: row.createdAt } : {}),
      }));
    },

    async listWorktrees(signal) {
      const output = (await ctx.worktree.list(
        { projectID: ctx.location.project.id as never },
        signal ? { signal } : undefined,
      )) as unknown;
      const rows = worktreeListRows(output);
      // Age proof for the sweep grace bound: directory birth time when the
      // filesystem provides it, else change time. Undated rows (stat
      // failure) are omitted from sweeping by the caller.
      return Promise.all(
        rows.map(async (row) => {
          try {
            const info = await stat(row.directory);
            const createdAt =
              info.birthtimeMs > 0 ? info.birthtimeMs : info.ctimeMs;
            return Number.isFinite(createdAt) && createdAt > 0
              ? { directory: row.directory, createdAt }
              : row;
          } catch {
            return row;
          }
        }),
      );
    },
  };
}

function asRecordList(value: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(value)) {
    return value.filter(
      (item): item is Record<string, unknown> =>
        typeof item === "object" && item !== null,
    );
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    if (Array.isArray(record.data)) return asRecordList(record.data);
    if (Array.isArray(record.entries)) return asRecordList(record.entries);
  }
  return [];
}

function sessionListRows(
  output: unknown,
): Array<{ id: string; parentID?: string; title?: string; createdAt?: number }> {
  const rows: Array<{
    id: string;
    parentID?: string;
    title?: string;
    createdAt?: number;
  }> = [];
  for (const row of asRecordList(output)) {
    if (typeof row.id !== "string" || !row.id) continue;
    const time = row.time as Record<string, unknown> | undefined;
    const created = time?.created;
    rows.push({
      id: row.id,
      ...(typeof row.parentID === "string" ? { parentID: row.parentID } : {}),
      ...(typeof row.title === "string" ? { title: row.title } : {}),
      ...(typeof created === "number" && Number.isFinite(created)
        ? { createdAt: created }
        : typeof created === "string" && Number.isFinite(Date.parse(created))
          ? { createdAt: Date.parse(created) }
          : {}),
    });
  }
  return rows;
}

/** Defensive bound on followed session.list pages (50/page by default). */
const MAX_SESSION_LIST_PAGES = 200;

/**
 * Next-page cursor from a session.list response, when the host paginates.
 * 2.6.4 returns `cursor: { previous, next }`; a plain string cursor is also
 * accepted as next for hosts that use that shape. Absent/null → no more pages.
 */
function sessionListCursor(output: unknown): string | undefined {
  if (typeof output !== "object" || output === null) return undefined;
  const cursor = (output as { cursor?: unknown }).cursor;
  if (typeof cursor === "string") return cursor.length > 0 ? cursor : undefined;
  if (typeof cursor !== "object" || cursor === null) return undefined;
  const next = (cursor as { next?: unknown }).next;
  return typeof next === "string" && next.length > 0 ? next : undefined;
}

function worktreeListRows(output: unknown): Array<{ directory: string }> {
  const rows: Array<{ directory: string }> = [];
  for (const row of asRecordList(output)) {
    if (typeof row.directory === "string" && row.directory) {
      rows.push({ directory: row.directory });
    }
  }
  return rows;
}

/**
 * Agent lookup specific missing signal. OpenCode 2.4.5 (and earlier schema
 * types) reject with a tagged/HTTP not-found error, while 2.6.4 rejects with a
 * plain `Error("Agent not found: <id>")` that carries no tag or status. Only
 * these exact not-found shapes mean "missing"; transient errors still throw.
 */
export function isAgentNotFoundError(error: unknown): boolean {
  if (isNotFoundError(error)) return true;
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "object" && error !== null
        ? (error as { message?: unknown }).message
        : undefined;
  return (
    typeof message === "string" && /^Agent not found\b/i.test(message.trim())
  );
}

/**
 * OpenCode 2.6.4 reports a missing worktree directory as a tagged
 * `Worktree.DirectoryUnavailableError` (no status, empty message) instead of a
 * not-found error. Dirty/unforced failures use a different tag
 * (`Worktree.OperationError`) and must stay failures.
 */
export function isWorktreeDirectoryMissingError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const value = error as {
    _tag?: unknown;
    name?: unknown;
    cause?: { _tag?: unknown; name?: unknown } | undefined;
  };
  const candidates = [value, value.cause];
  return candidates.some((candidate) => {
    if (!candidate || typeof candidate !== "object") return false;
    const { _tag: tag, name } = candidate as {
      _tag?: unknown;
      name?: unknown;
    };
    const tags = [tag, name].filter(
      (item): item is string => typeof item === "string",
    );
    return tags.some(
      (item) =>
        item.endsWith("DirectoryUnavailableError") ||
        item.endsWith("SourceDirectoryNotFoundError"),
    );
  });
}

/**
 * OpenCode surfaces not-found errors as a tagged protocol error or an HTTP 404
 * wrapper. Treat only those as "missing"; transient failures must not delete
 * roster state or masquerade as a missing agent.
 */
export function isNotFoundError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const value = error as {
    _tag?: unknown;
    status?: unknown;
    cause?: {
      _tag?: unknown;
      status?: unknown;
      response?: { status?: unknown } | undefined;
    } | undefined;
    response?: { status?: unknown } | undefined;
  };
  const tags = [value._tag, value.cause?._tag];
  if (
    tags.some(
      (tag) => typeof tag === "string" && tag.endsWith("NotFoundError"),
    )
  ) {
    return true;
  }
  return (
    value.status === 404 ||
    value.cause?.status === 404 ||
    value.cause?.response?.status === 404 ||
    value.response?.status === 404
  );
}
