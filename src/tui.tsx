/**
 * Read-only Agent Teams panel for the OpenCode TUI.
 *
 * The panel asks the server part for a compact team DTO over RPC. It never
 * reads plugin storage and never mutates a team.
 */
import { Plugin } from "@opencode/plugin/tui";
import type { ResolvedTheme } from "@opencode/theme/tui";
import {
  For,
  Show,
  createEffect,
  createSignal,
  on,
  onCleanup,
  onMount,
} from "solid-js";
import {
  TeamRpc,
  type TeamActionOutput,
  type TeamStateOutput,
} from "./rpc";
import type { TeamState, TeamStateMember, TeamStateTask } from "./state";
import { errorText, looksUnavailable } from "./tui-error";

const PANEL_NAME = "agent-teams";
const REFRESH_MS = 2_000;
const EVENT_REFRESH_DEBOUNCE_MS = 150;

type LoadResult =
  | { status: "loading" }
  | { status: "ready"; output: TeamStateOutput }
  | { status: "error"; message: string; unavailable: boolean };

interface TeamPanelActions {
  interrupt(
    sessionID: string,
    name: string,
    generation: string,
  ): Promise<TeamActionOutput>;
  remove(
    sessionID: string,
    name: string,
    generation: string,
    options: { deleteSession?: boolean; removeWorktree?: boolean },
  ): Promise<TeamActionOutput>;
  disband(
    sessionID: string,
    generation: string,
    options: { deleteSessions?: boolean; removeWorktrees?: boolean },
  ): Promise<TeamActionOutput>;
  send(
    sessionID: string,
    to: string,
    message: string,
  ): Promise<TeamActionOutput>;
}

interface PanelCommand {
  id: string;
  title: string;
  description?: string;
  group?: string;
  bind?: string;
  run: () => void | Promise<void>;
}

interface PanelKeymap {
  layer(factory: () => {
    mode?: string;
    enabled?: boolean | (() => boolean);
    commands: PanelCommand[];
  }): void;
}

interface PanelDialog {
  select<Value>(options: {
    title: string;
    placeholder?: string;
    options: ReadonlyArray<{
      title: string;
      value: Value;
      description?: string;
    }>;
  }): Promise<Value | undefined>;
  prompt(options: {
    title: string;
    description?: string;
    placeholder?: string;
  }): Promise<string | undefined>;
}

interface PanelToast {
  show(options: {
    title?: string;
    message: string;
    variant?: "info" | "success" | "warning" | "error";
  }): void;
}

function messageCount(state: TeamState): number {
  return (
    state.messageCounts.queued +
    state.messageCounts.delivered +
    state.messageCounts.failed
  );
}

function memberColor(theme: ResolvedTheme, member: TeamStateMember) {
  if (member.budgetExceeded) return theme.text.feedback.error.base;
  if (member.status === "running") return theme.text.feedback.success.base;
  if (member.status === "starting") return theme.text.feedback.info.base;
  if (member.status === "failed") return theme.text.feedback.error.base;
  return theme.text.muted;
}

function taskColor(theme: ResolvedTheme, task: TeamStateTask) {
  if (task.status === "in_progress") return theme.text.feedback.info.base;
  if (task.status === "completed") return theme.text.feedback.success.base;
  return theme.text.base;
}

function statusLabel(member: TeamStateMember): string {
  switch (member.status) {
    case "running":
      return "running";
    case "starting":
      return "starting";
    case "inactive":
      return "inactive";
    case "failed":
      return "failed";
    case "removed":
      return "removed";
  }
}

function taskLabel(task: TeamStateTask): string {
  switch (task.status) {
    case "in_progress":
      return "doing";
    case "pending":
      return "todo ";
    case "completed":
      return "done ";
    case "deleted":
      return "del  ";
  }
}

function costLabel(cost: number | undefined): string | undefined {
  if (cost === undefined) return undefined;
  return cost < 0.01 ? `$${cost.toFixed(4)}` : `$${cost.toFixed(2)}`;
}

function MemberRow(props: {
  member: TeamStateMember;
  theme: ResolvedTheme;
  selected: boolean;
}) {
  const member = () => props.member;
  const cost = () => costLabel(member().cost);
  return (
    <box flexDirection="row" width="100%" gap={0}>
      <text fg={memberColor(props.theme, member())}>
        {statusLabel(member()).padEnd(8)}
      </text>
      <text
        fg={
          props.selected
            ? props.theme.text.feedback.info.base
            : props.theme.text.base
        }
      >
        {props.selected ? "▸ " : "  "}
        {member().name}
      </text>
      <text fg={props.theme.text.muted}>
        {"  "}
        {member().agent}
        {cost() ? `  ${cost()}` : ""}
      </text>
      <Show when={member().budgetExceeded}>
        <text fg={props.theme.text.feedback.error.base}>{"  BUDGET"}</text>
      </Show>
      <Show when={member().worktree}>
        <text fg={props.theme.text.muted}>{"  worktree"}</text>
      </Show>
    </box>
  );
}

function TaskRow(props: {
  task: TeamStateTask;
  theme: ResolvedTheme;
}) {
  const task = () => props.task;
  return (
    <box flexDirection="row" width="100%" gap={0}>
      <text fg={taskColor(props.theme, task())}>{taskLabel(task())}</text>
      <text fg={props.theme.text.muted}> {task().id} </text>
      <text fg={props.theme.text.base} flexShrink={1}>
        {task().subject}
      </text>
      <text fg={props.theme.text.muted}>
        {task().owner ? `  @${task().owner}` : "  @unassigned"}
        {task().blockedByCount > 0
          ? `  blocked:${task().blockedByCount}`
          : ""}
      </text>
    </box>
  );
}

function TeamBody(props: {
  state: TeamState;
  theme: ResolvedTheme;
  refreshedAt: number | undefined;
  refreshing: boolean;
  selected: number;
  focused: boolean;
}) {
  const state = () => props.state;
  const hiddenMembers = () =>
    Math.max(0, state().memberCount - state().members.length);
  const hiddenTasks = () =>
    Math.max(0, state().taskCounts.total - state().tasks.length);
  const limit = () =>
    state().capacity.limit === null
      ? String(state().capacity.running)
      : `${state().capacity.running}/${state().capacity.limit}`;
  const updated = () =>
    props.refreshedAt
      ? new Date(props.refreshedAt).toLocaleTimeString()
      : "not yet";

  return (
    <box flexDirection="column" width="100%" height="100%" gap={0}>
      <box flexDirection="row" width="100%" gap={0}>
        <text fg={props.theme.text.base}>
          <b>{state().title}</b>
        </text>
        <text fg={props.theme.text.muted}>
          {"  gen "}
          {state().generation}
        </text>
      </box>
      <text fg={props.theme.text.muted} width="100%" wrapMode="none" truncate>
        members {limit()} running · tasks {state().taskCounts.pending} todo /{" "}
        {state().taskCounts.in_progress} doing / {state().taskCounts.completed}{" "}
        done · messages {messageCount(state())}
      </text>
      <text fg={props.theme.text.muted} width="100%" wrapMode="none" truncate>
        {props.focused
          ? "↑↓ select · i interrupt · x remove · s message · d disband · r refresh · f full · q close"
          : "Focus the panel to use controls"}
      </text>
      <scrollbox
        flexGrow={1}
        width="100%"
        stickyScroll={true}
        stickyStart="top"
      >
      <text fg={props.theme.text.muted} width="100%">
        {" "}
      </text>

      <text fg={props.theme.text.muted}>Members</text>
      <Show
        when={state().members.length > 0}
        fallback={<text fg={props.theme.text.muted}>No teammates yet.</text>}
      >
        <For each={state().members}>
          {(member, index) => (
            <MemberRow
              member={member}
              theme={props.theme}
              selected={index() === props.selected}
            />
          )}
        </For>
      </Show>
      <Show when={hiddenMembers() > 0}>
        <text fg={props.theme.text.muted}>
          +{hiddenMembers()} more member(s) not shown
        </text>
      </Show>

      <text fg={props.theme.text.muted} width="100%">
        {" "}
      </text>
      <text fg={props.theme.text.muted}>Tasks</text>
      <Show
        when={state().tasks.length > 0}
        fallback={<text fg={props.theme.text.muted}>No tasks yet.</text>}
      >
        <For each={state().tasks}>
          {(task) => <TaskRow task={task} theme={props.theme} />}
        </For>
      </Show>
      <Show when={hiddenTasks() > 0}>
        <text fg={props.theme.text.muted}>
          +{hiddenTasks()} more task(s) not shown
        </text>
      </Show>

      <Show when={state().warnings.length > 0}>
        <text fg={props.theme.text.muted} width="100%">
          {" "}
        </text>
        <text fg={props.theme.text.feedback.warning.base}>Write scopes</text>
        <For each={state().warnings}>
          {(warning) => (
            <text
              fg={props.theme.text.feedback.warning.base}
              width="100%"
              wrapMode="none"
              truncate
            >
              {warning.taskA} / {warning.taskB}: {warning.scopes.join(", ")}
              {warning.scopesTruncated ? ", …" : ""}
            </text>
          )}
        </For>
        <Show when={state().truncated.warnings}>
          <text fg={props.theme.text.muted}>
            More warnings not shown.
          </text>
        </Show>
      </Show>
      </scrollbox>

      <text fg={props.theme.text.muted} width="100%" wrapMode="none" truncate>
        updated {updated()}
        {props.refreshing ? " · refreshing…" : " · every 2s"}
      </text>
    </box>
  );
}

function EmptyBody(props: {
  result: LoadResult;
  theme: ResolvedTheme;
}) {
  return (
    <Show
      when={props.result.status !== "loading"}
      fallback={<text fg={props.theme.text.muted}>Loading team state…</text>}
    >
    <Show
      when={props.result.status === "error"}
      fallback={
        <Show
          when={props.result.status === "ready"}
          fallback={
            <text fg={props.theme.text.muted}>Loading team state…</text>
          }
        >
          {(() => {
            const result = props.result as Extract<LoadResult, { status: "ready" }>;
            if (!result.output.found) {
              return (
                <box flexDirection="column" gap={0}>
                  <text fg={props.theme.text.base}>
                    No Agent Teams team for this session.
                  </text>
                  <text fg={props.theme.text.muted} wrapMode="word">
                    A team is created by team_spawn or team_task_create from the
                    lead (root) session. Open the panel on that session after the
                    team exists.
                  </text>
                </box>
              );
            }
            return (
              <text fg={props.theme.text.feedback.error.base} wrapMode="word">
                The server returned a team without a state payload.
              </text>
            );
          })()}
        </Show>
      }
    >
      {(() => {
        const result = props.result as Extract<LoadResult, { status: "error" }>;
        return (
          <box flexDirection="column" gap={0}>
            <text fg={props.theme.text.feedback.error.base}>
              {result.unavailable
                ? "Agent Teams RPC unavailable."
                : "Could not read team state."}
            </text>
            <text fg={props.theme.text.muted} wrapMode="word">
              {result.unavailable
                ? "Enable the server part (the default export of this plugin) and restart OpenCode so the TUI can call team.state."
                : result.message}
            </text>
            <Show when={result.unavailable}>
              <text fg={props.theme.text.muted} wrapMode="word">
                Server said: {result.message}
              </text>
            </Show>
          </box>
        );
      })()}
    </Show>
    </Show>
  );
}

function TeamPanel(props: {
  sessionID: string;
  theme: ResolvedTheme;
  load: (sessionID: string) => Promise<LoadResult>;
  subscribe: (handler: () => void) => () => void;
  focused: boolean;
  focus: () => void;
  close: () => void;
  toggleFullscreen: () => void;
  keymap: PanelKeymap;
  dialog: PanelDialog;
  toast: PanelToast;
  actions: TeamPanelActions;
}) {
  const [result, setResult] = createSignal<LoadResult>({ status: "loading" });
  const [refreshedAt, setRefreshedAt] = createSignal<number>();
  const [refreshing, setRefreshing] = createSignal(false);
  const [selected, setSelected] = createSignal(0);
  const [busy, setBusy] = createSignal(false);

  let disposed = false;
  let requestSeq = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let scheduled: ReturnType<typeof setTimeout> | undefined;
  let active = false;

  const toast = (
    message: string,
    variant: "info" | "success" | "warning" | "error",
  ) => props.toast.show({ title: "Agent Teams", message, variant });

  const teamState = (): TeamState | undefined => {
    const current = result();
    if (current?.status !== "ready" || !current.output.found) return undefined;
    return current.output.state;
  };
  const members = () => teamState()?.members ?? [];
  const selectedIndex = () =>
    Math.min(selected(), Math.max(0, members().length - 1));
  const selectedMember = () => members()[selectedIndex()];
  const activeMember = () => {
    const member = selectedMember();
    return member && member.status !== "removed" ? member : undefined;
  };
  const generation = () => teamState()?.generation;

  const refresh = async () => {
    const sessionID = props.sessionID;
    if (!sessionID) return;
    const ticket = ++requestSeq;
    setRefreshing(true);
    let next: LoadResult;
    try {
      next = await props.load(sessionID);
    } catch (error) {
      next = {
        status: "error",
        message: errorText(error),
        unavailable: looksUnavailable(errorText(error)),
      };
    }
    if (disposed || ticket !== requestSeq) return;
    setResult(next);
    setRefreshedAt(Date.now());
    setRefreshing(false);
  };

  const scheduleRefresh = () => {
    if (scheduled !== undefined) return;
    scheduled = setTimeout(() => {
      scheduled = undefined;
      void refresh();
    }, EVENT_REFRESH_DEBOUNCE_MS);
  };

  const move = (delta: number) => {
    const count = members().length;
    if (count === 0) return;
    setSelected((current) => {
      const index = Math.min(current, count - 1);
      return (index + delta + count) % count;
    });
  };

  const run = async (label: string, work: () => Promise<void>) => {
    if (busy()) return;
    setBusy(true);
    try {
      await work();
    } catch (error) {
      toast(`${label} failed: ${errorText(error)}`, "error");
    } finally {
      setBusy(false);
    }
  };

  const requireTeam = (): { generation: string } | undefined => {
    const generationValue = generation();
    if (!generationValue) {
      toast("No team to control.", "warning");
      return undefined;
    }
    return { generation: generationValue };
  };

  const interruptSelected = () =>
    run("Interrupt", async () => {
      const member = activeMember();
      const team = requireTeam();
      if (!member || !team) {
        if (!member) toast("Select an active teammate.", "warning");
        return;
      }
      const output = await props.actions.interrupt(
        props.sessionID,
        member.name,
        team.generation,
      );
      await refresh();
      toast(
        output.interrupted
          ? `Interrupted ${member.name}.`
          : `${member.name} had no active turn.`,
        output.interrupted ? "success" : "info",
      );
    });

  const removeSelected = () =>
    run("Remove", async () => {
      const member = selectedMember();
      const team = requireTeam();
      if (!member || member.status === "removed" || !team) {
        toast("Select an active teammate.", "warning");
        return;
      }
      type Choice = "keep" | "delete" | "deleteWorktree" | "removeWorktree";
      const options: Array<{
        title: string;
        value: Choice;
        description: string;
      }> = [
        {
          title: "Remove, keep child session",
          value: "keep",
          description: "Tombstone the member; leave its session and files.",
        },
        {
          title: "Remove and delete child session",
          value: "delete",
          description: "Stops parked inbox items as well.",
        },
      ];
      if (member.worktree) {
        options.push(
          {
            title: "Remove, keep session, remove worktree",
            value: "removeWorktree",
            description: "Non-forced; dirty worktrees are kept.",
          },
          {
            title: "Remove, delete session and worktree",
            value: "deleteWorktree",
            description: "Non-forced; dirty worktrees are kept.",
          },
        );
      }
      const choice = await props.dialog.select<Choice>({
        title: `Remove ${member.name}`,
        placeholder: "Choose cleanup",
        options,
      });
      if (!choice) return;
      await props.actions.remove(props.sessionID, member.name, team.generation, {
        deleteSession: choice === "delete" || choice === "deleteWorktree",
        removeWorktree:
          choice === "removeWorktree" || choice === "deleteWorktree",
      });
      await refresh();
      toast(`Removed ${member.name}.`, "success");
    });

  const sendTo = (target: string) =>
    run("Send", async () => {
      const text = await props.dialog.prompt({
        title: `Message ${target}`,
        description: "Stored durably before delivery.",
        placeholder: "Message",
      });
      if (!text?.trim()) return;
      const output = await props.actions.send(
        props.sessionID,
        target,
        text.trim(),
      );
      await refresh();
      toast(
        `Message to ${target} delivered${output.messageID ? ` (${output.messageID})` : ""}.`,
        "success",
      );
    });

  const sendSelected = () => {
    const member = activeMember();
    if (!member) {
      toast("Select an active teammate.", "warning");
      return;
    }
    return sendTo(member.name);
  };

  const disbandTeam = () =>
    run("Disband", async () => {
      const team = requireTeam();
      if (!team) return;
      type Choice = "keep" | "sessions" | "all";
      const choice = await props.dialog.select<Choice>({
        title: "Disband team",
        placeholder: "Choose cleanup",
        options: [
          {
            title: "Disband, keep sessions and worktrees",
            value: "keep",
            description: "Deletes shared team state only.",
          },
          {
            title: "Disband and delete child sessions",
            value: "sessions",
            description: "Keeps recorded worktrees.",
          },
          {
            title: "Disband, delete sessions and worktrees",
            value: "all",
            description: "Non-forced; dirty worktrees are kept and reported.",
          },
        ],
      });
      if (!choice) return;
      const output = await props.actions.disband(
        props.sessionID,
        team.generation,
        {
          deleteSessions: choice !== "keep",
          removeWorktrees: choice === "all",
        },
      );
      await refresh();
      const errors = output.errors ?? [];
      toast(
        errors.length > 0
          ? `Team disbanded with ${errors.length} cleanup error(s).`
          : "Team disbanded.",
        errors.length > 0 ? "warning" : "success",
      );
    });

  props.keymap.layer(() => ({
    mode: "global",
    enabled: () => props.focused && !busy(),
    commands: [
      {
        id: "agent-teams.select-up",
        title: "Select previous teammate",
        group: "Agent Teams",
        bind: "up",
        run: () => move(-1),
      },
      {
        id: "agent-teams.select-down",
        title: "Select next teammate",
        group: "Agent Teams",
        bind: "down",
        run: () => move(1),
      },
      {
        id: "agent-teams.interrupt",
        title: "Interrupt selected teammate",
        group: "Agent Teams",
        bind: "i",
        run: interruptSelected,
      },
      {
        id: "agent-teams.remove",
        title: "Remove selected teammate",
        group: "Agent Teams",
        bind: "x",
        run: removeSelected,
      },
      {
        id: "agent-teams.message",
        title: "Message selected teammate",
        group: "Agent Teams",
        bind: "s",
        run: sendSelected,
      },
      {
        id: "agent-teams.disband",
        title: "Disband team",
        group: "Agent Teams",
        bind: "d",
        run: disbandTeam,
      },
      {
        id: "agent-teams.refresh",
        title: "Refresh team state",
        group: "Agent Teams",
        bind: "r",
        run: refresh,
      },
      {
        id: "agent-teams.fullscreen",
        title: "Toggle fullscreen",
        group: "Agent Teams",
        bind: "f",
        run: () => props.toggleFullscreen(),
      },
      {
        id: "agent-teams.close",
        title: "Close panel",
        group: "Agent Teams",
        bind: "q",
        run: () => props.close(),
      },
    ],
  }));

  onMount(() => {
    active = true;
    props.focus();
    void refresh();
    timer = setInterval(() => void refresh(), REFRESH_MS);
    const unsubscribe = props.subscribe(scheduleRefresh);
    onCleanup(() => {
      disposed = true;
      if (timer !== undefined) clearInterval(timer);
      if (scheduled !== undefined) clearTimeout(scheduled);
      unsubscribe();
    });
  });

  // Keep the selection inside the current roster after removals/refreshes.
  createEffect(() => {
    const count = members().length;
    if (selected() >= count) setSelected(Math.max(0, count - 1));
  });

  // The host may reuse one panel component when the selected session changes.
  createEffect(
    on(
      () => props.sessionID,
      () => {
        setSelected(0);
        if (active) void refresh();
      },
      { defer: true },
    ),
  );

  return (
    <box
      flexDirection="column"
      width="100%"
      height="100%"
      paddingLeft={1}
      paddingRight={1}
      gap={0}
    >
      <Show
        when={teamState()}
        fallback={
          <EmptyBody result={result()} theme={props.theme} />
        }
      >
        {(state) => (
          <TeamBody
            state={state()}
            theme={props.theme}
            refreshedAt={refreshedAt()}
            refreshing={refreshing()}
            selected={selectedIndex()}
            focused={props.focused}
          />
        )}
      </Show>
    </box>
  );
}

/**
 * TUI entry. The server part and TUI part are separate plugin ids; this module
 * is loaded only from `./tui`.
 */
export default Plugin.define({
  id: "opencode-agent-teams.tui",
  async setup(context) {
    const resolve = (sessionID: string) => {
      const teamID = context.data.session.root(sessionID);
      if (!teamID) throw new Error("Could not resolve this panel's root session.");
      return {
        teamID,
        rpc: context.client.rpc(TeamRpc),
        location:
          context.data.session.get(teamID)?.location ?? context.location,
      };
    };

    const actions: TeamPanelActions = {
      async interrupt(sessionID, name, generation) {
        const { teamID, rpc, location } = resolve(sessionID);
        return rpc.interrupt({ teamID, name, generation }, { location });
      },
      async remove(sessionID, name, generation, options) {
        const { teamID, rpc, location } = resolve(sessionID);
        return rpc.remove(
          { teamID, name, generation, ...options },
          { location },
        );
      },
      async disband(sessionID, generation, options) {
        const { teamID, rpc, location } = resolve(sessionID);
        return rpc.disband({ teamID, generation, ...options }, { location });
      },
      async send(sessionID, to, message) {
        const { teamID, rpc, location } = resolve(sessionID);
        return rpc.send({ teamID, to, message }, { location });
      },
    };

    const load = async (sessionID: string): Promise<LoadResult> => {
      try {
        // Read the client per call: the host replaces it after a server restart.
        const { teamID, rpc, location } = resolve(sessionID);
        const output = await rpc.state({ teamID }, { location });
        return { status: "ready", output };
      } catch (error) {
        const message = errorText(error);
        return {
          status: "error",
          message,
          unavailable: looksUnavailable(message),
        };
      }
    };

    // Panel contributions are additive; name selection happens in ui.panel.
    const disposePanel = context.ui.slot({
      append: "session.panel",
      render: (input) =>
        input.name !== PANEL_NAME ? null : (
          <TeamPanel
            sessionID={input.sessionID}
            theme={context.theme}
            load={load}
            focused={input.focused}
            focus={input.focus}
            close={input.close}
            toggleFullscreen={input.toggleFullscreen}
            keymap={context.keymap}
            dialog={context.ui.dialog}
            toast={context.ui.toast}
            actions={actions}
            subscribe={(handler) =>
              context.data.listen((event) => {
                // OpenCode 2.4.5 emits session.status/session.idle. Tolerate a
                // session.updated alias for hosts that add it without changing
                // this plugin.
                const type = event.details.type as string;
                if (
                  type === "session.status" ||
                  type === "session.idle" ||
                  type === "session.updated"
                ) {
                  handler();
                }
              })
            }
          />
        ),
    });

    // Global command so the panel is reachable from the palette and keymap
    // without claiming a default keybinding.
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "agent-teams.open",
          title: "Agent Teams",
          description:
            "Inspect the current session's Agent Teams members and tasks.",
          group: "Agent Teams",
          palette: true,
          slash: { name: "agent-teams", aliases: ["teams"] },
          run: () => {
            if (!context.ui.panel.open(PANEL_NAME)) {
              context.ui.toast.show({
                title: "Agent Teams",
                message: "Open a session before opening the team panel.",
                variant: "warning",
              });
            }
          },
        },
      ],
    }));

    return () => {
      disposePanel();
    };
  },
});
