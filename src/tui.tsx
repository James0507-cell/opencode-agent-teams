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
  type TeamStateOutput,
} from "./rpc";
import type { TeamState, TeamStateMember, TeamStateTask } from "./state";

const PANEL_NAME = "agent-teams";
const REFRESH_MS = 2_000;
const EVENT_REFRESH_DEBOUNCE_MS = 150;

type LoadResult =
  | { status: "loading" }
  | { status: "ready"; output: TeamStateOutput }
  | { status: "error"; message: string; unavailable: boolean };

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return String(error);
}

function looksUnavailable(message: string): boolean {
  return /rpc\.(method_not_found|unavailable)|method[_ ]not[_ ]found|not available|unknown rpc|404/i.test(
    message,
  );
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
}) {
  const member = () => props.member;
  const cost = () => costLabel(member().cost);
  return (
    <box flexDirection="row" width="100%" gap={0}>
      <text fg={memberColor(props.theme, member())}>
        {statusLabel(member()).padEnd(8)}
      </text>
      <text fg={props.theme.text.base}>{member().name}</text>
      <text fg={props.theme.text.muted}>
        {"  "}
        {member().agent}
        {cost() ? `  ${cost()}` : ""}
      </text>
      <Show when={member().budgetExceeded}>
        <text fg={props.theme.text.feedback.error.base}>{"  BUDGET"}</text>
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
          {(member) => <MemberRow member={member} theme={props.theme} />}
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
}) {
  const [result, setResult] = createSignal<LoadResult>({ status: "loading" });
  const [refreshedAt, setRefreshedAt] = createSignal<number>();
  const [refreshing, setRefreshing] = createSignal(false);

  let disposed = false;
  let requestSeq = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let scheduled: ReturnType<typeof setTimeout> | undefined;
  let active = false;

  const teamState = (): TeamState | undefined => {
    const current = result();
    if (current?.status !== "ready" || !current.output.found) return undefined;
    return current.output.state;
  };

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

  onMount(() => {
    active = true;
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

  // The host may reuse one panel component when the selected session changes.
  createEffect(
    on(
      () => props.sessionID,
      () => {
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
    const rpc = context.client.rpc(TeamRpc);

    const load = async (sessionID: string): Promise<LoadResult> => {
      const teamID = context.data.session.root(sessionID);
      if (!teamID) {
        return {
          status: "error",
          message: "Could not resolve this panel's root session.",
          unavailable: false,
        };
      }
      try {
        const output = await rpc.state(
          { teamID },
          { location: context.location },
        );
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
