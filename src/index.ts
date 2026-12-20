import { Plugin, Skill } from "@opencode/plugin";
import { readConfig } from "./config";
import { TeamRpc, createTeamRpcHandlers } from "./rpc";
import { createOpenCodeRuntime } from "./runtime";
import { TeamService } from "./service";
import {
  AGENT_TEAMS_SKILL_CONTENT,
  AGENT_TEAMS_SKILL_DESCRIPTION,
  AGENT_TEAMS_SKILL_ID,
  AGENT_TEAMS_SKILL_PATH,
} from "./skill";
import { PluginStorageTeamStore } from "./store";
import {
  registerTeamTools,
  type PermissionLike,
  type ToolEditorLike,
} from "./tools";

/**
 * OpenCode Agent Teams.
 *
 * The plugin is intentionally a coordination layer, not a second agent
 * runtime: teammates are ordinary child sessions, and the lead session is the
 * team container.
 */
export default Plugin.define({
  id: "opencode-agent-teams",
  async setup(ctx) {
    const config = readConfig(ctx.options, (warning) =>
      console.warn(`[agent-teams] config: ${warning}`),
    );
    if (!config.enabled) return;
    console.warn(
      `[agent-teams] effective config: maxMembers=${config.maxMembers} maxMemberCostUsd=${config.maxMemberCostUsd} maxMemberTokens=${config.maxMemberTokens} maxTeamCostUsd=${config.maxTeamCostUsd} maxTeamTokens=${config.maxTeamTokens} wakeOnTaskReady=${config.wakeOnTaskReady} waitTimeoutMs=${config.waitTimeoutMs}; state and locks are single-process — do not run two servers against the same project`,
    );

    const store = new PluginStorageTeamStore(ctx.storage);
    const service = new TeamService({
      store,
      runtime: createOpenCodeRuntime(ctx),
      config,
      location: ctx.location?.directory,
    });

    // Rebuild the roster index and mark non-terminal members inactive after a
    // restart. We deliberately do not auto-resume work. A storage failure must
    // not prevent the tool surface from loading; tools can recover through the
    // store-scan path.
    try {
      await service.hydrate();
    } catch (error) {
      console.error("[agent-teams] hydrate failed", error);
    }

    // Read-only state plus TUI controls. Registered after the store and service
    // exist so a panel opened during startup can already read existing teams.
    // Older test hosts (and server builds without the RPC domain) may omit it.
    let disposeRpc: (() => Promise<void>) | undefined;
    if (ctx.rpc?.register) {
      // Guarded like hydrate/skill above (#37): a present-but-throwing
      // register (version skew) must not brick the whole plugin load — the
      // tool surface works without the TUI RPC domain.
      try {
        const registration = await ctx.rpc.register(
          TeamRpc,
          createTeamRpcHandlers(store, service, {
            maxMembers: config.maxMembers,
            permission: ctx.permission as unknown as PermissionLike,
            maxMemberCostUsd: config.maxMemberCostUsd,
            maxMemberTokens: config.maxMemberTokens,
            maxTeamCostUsd: config.maxTeamCostUsd,
            maxTeamTokens: config.maxTeamTokens,
          }),
        );
        disposeRpc = () => registration.dispose();
      } catch (error) {
        console.error("[agent-teams] rpc registration failed", error);
      }
    }

    // Give the lead agent a discoverable usage guide. Tool descriptions cover
    // the mechanics; the skill covers workflow and coordination judgment.
    let disposeSkill: (() => Promise<void>) | undefined;
    try {
      const registration = await ctx.skill.transform((editor) => {
        if (editor.get(AGENT_TEAMS_SKILL_ID)) return;
        editor.add(
          Skill.Info.make({
            id: Skill.ID.make(AGENT_TEAMS_SKILL_ID),
            name: Skill.Name.make("Agent Teams"),
            description: AGENT_TEAMS_SKILL_DESCRIPTION,
            path: Skill.Info.fields.path.make(AGENT_TEAMS_SKILL_PATH),
            content: AGENT_TEAMS_SKILL_CONTENT,
          }),
        );
      });
      disposeSkill = () => registration.dispose();
    } catch (error) {
      console.error("[agent-teams] skill registration failed", error);
    }

    await ctx.tool.transform((editor) => {
      registerTeamTools(
        editor as unknown as ToolEditorLike,
        service,
        config,
        ctx.permission as unknown as PermissionLike,
      );
    });

    const abort = new AbortController();
    void service.watch(ctx, abort.signal);

    return async () => {
      abort.abort();
      await disposeRpc?.();
      await disposeSkill?.();
    };
  },
});
