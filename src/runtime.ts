import type { Plugin } from "@opencode/plugin";
import type { Agent } from "@opencode/schema/agent";
import type { Model } from "@opencode/schema/model";
import type { Session } from "@opencode/schema/session";
import type { AgentMode, Delivery, ModelRef } from "./types";

export interface RuntimeAgent {
  id: string;
  mode: AgentMode;
}

export interface RuntimeSession {
  id: string;
  parentID?: string;
  title?: string;
  agent?: string;
}

export interface CreateChildInput {
  parentID: string;
  agent: string;
  title: string;
  metadata: Record<string, unknown>;
  model?: ModelRef;
}

export interface PromptInput {
  sessionID: string;
  text: string;
  delivery: Delivery;
  metadata?: Record<string, unknown>;
  resume?: boolean;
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
  wait(sessionID: string, signal?: AbortSignal): Promise<void>;
  interrupt(sessionID: string): Promise<void>;
}

export function createOpenCodeRuntime(ctx: Plugin.Context): TeamRuntime {
  return {
    async getAgent(agentID) {
      try {
        const result = await ctx.agent.get({ agentID: agentID as Agent.ID });
        return {
          id: result.data.id,
          mode: result.data.mode as AgentMode,
        };
      } catch {
        return undefined;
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
        };
      } catch {
        return undefined;
      }
    },

    async createChild(input) {
      const session = await ctx.session.create({
        parentID: input.parentID as Session.ID,
        agent: input.agent as Agent.ID,
        title: input.title,
        model: input.model as Model.Ref | undefined,
        metadata: input.metadata as any,
      });
      return { sessionID: session.id };
    },

    async prompt(input) {
      const accepted = await ctx.session.prompt({
        sessionID: input.sessionID as Session.ID,
        text: input.text,
        delivery: input.delivery,
        metadata: input.metadata as any,
        resume: input.resume,
      });
      return { messageID: accepted.id };
    },

    async wait(sessionID, signal) {
      if (signal?.aborted) return;
      await ctx.session.wait({ sessionID: sessionID as Session.ID });
    },

    async interrupt(sessionID) {
      await ctx.session.interrupt({ sessionID: sessionID as Session.ID });
    },
  };
}
