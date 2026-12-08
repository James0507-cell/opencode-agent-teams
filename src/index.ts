import { Plugin } from "@opencode/plugin";
import { readConfig } from "./config";
import { TeamRpc, createTeamRpcHandlers } from "./rpc";
import { createOpenCodeRuntime } from "./runtime";
import { TeamService } from "./service";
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
    const config = readConfig(ctx.options);
    if (!config.enabled) return;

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
      const registration = await ctx.rpc.register(
        TeamRpc,
        createTeamRpcHandlers(store, service, {
          maxMembers: config.maxMembers,
        }),
      );
      disposeRpc = () => registration.dispose();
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
    };
  },
});
