/**
 * Agent Teams centered dialog for the OpenCode TUI.
 *
 * The `/agent-teams` command opens a centered, xlarge dialog over the
 * session. The dialog asks the server part for a compact team DTO over
 * RPC; it never reads plugin storage directly. Controls go through the
 * same RPC surface, and nested select/prompt dialogs replace this dialog
 * (which reopens afterwards).
 */
import { Plugin } from "@opencode/plugin/tui";
import type { ResolvedTheme } from "@opencode/theme/tui";
import {
  For,
  Show,
  createEffect,
  createSignal,
  onCleanup,
  onMount,
} from "solid-js";
import {
  TeamRpc,
  type TeamActionOutput,
  type TeamStateOutput,
} from "./rpc";
import type {
  TeamState,
  TeamStateBudget,
  TeamStateMember,
  TeamStateTask,
} from "./state";
import { errorText, looksUnavailable } from "./tui-error";

const REFRESH_MS = 2_000;
const EVENT_REFRESH_DEBOUNCE_MS = 150;

export type LoadResult =
  | { status: "loading" }
  | { status: "ready"; output: TeamStateOutput }
  | { status: "error"; message: string; unavailable: boolean };

/**
 * Stable identity for a load result, used to skip re-rendering when a
 * poll returns exactly what is already on screen. Without this the
 * 2-second poll replaced the state object every time and repainted
 * every row (visible flicker).
 */
export function payloadKey(result: LoadResult): string {
  switch (result.status) {
    case "ready":
      return `ready:${JSON.stringify(result.output)}`;
    case "error":
      return `error:${result.unavailable}:${result.message}`;
    default:
      return "loading";
  }
}

/**
 * One-line team budget label for the dialog header: cached team cost/tokens
 * with configured caps when known, and an EXCEEDED marker when a cap is
 * reached. Returns undefined when the payload carries no budget (older
 * server part).
 */
export function budgetLabel(budget: TeamStateBudget | undefined): string | undefined {
  if (!budget) return undefined;
  const cost =
    budget.maxCostUsd !== null && budget.maxCostUsd > 0
      ? `$${budget.cost.toFixed(4)} / $${budget.maxCostUsd.toFixed(2)}`
      : `$${budget.cost.toFixed(4)}`;
  const tokens =
    budget.maxTokens !== null && budget.maxTokens > 0
      ? `${budget.tokens} / ${budget.maxTokens} tokens`
      : `${budget.tokens} tokens`;
  return `${cost} · ${tokens}${budget.exceeded ? " · EXCEEDED" : ""}`;
}

/** Fixed-width HH:MM:SS clock so the header never changes width. */
export function formatUpdatedTime(ms: number | undefined): string {
  if (ms === undefined) return "--:--:--";
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/**
 * Selection is anchored to a member's `sessionID`, never to a roster index:
 * the state DTO sorts removed members last, so a removal elsewhere reorders
 * the list under a positional index and destructive keys (`i`/`x`/`s`) would
 * silently act on a different teammate. `undefined` means the user has not
 * moved yet and the first row is selected.
 */
export function resolveSelectedIndex<M extends Pick<TeamStateMember, "sessionID">>(
  members: readonly M[],
  anchoredSessionID: string | undefined,
): number {
  if (members.length === 0) return -1;
  if (anchoredSessionID === undefined) return 0;
  return members.findIndex((member) => member.sessionID === anchoredSessionID);
}

/**
 * The member destructive/message actions may target: the anchored member
 * resolved by identity, or the first row before any movement. When an
 * anchor is set but no longer in the payload (sliced out, team recreated),
 * this refuses to guess another member and returns `undefined`.
 */
export function resolveSelectedMember<M extends Pick<TeamStateMember, "sessionID">>(
  members: readonly M[],
  anchoredSessionID: string | undefined,
): M | undefined {
  const index = resolveSelectedIndex(members, anchoredSessionID);
  return index >= 0 ? members[index] : undefined;
}

/** Wrap-around selection movement; the only operation that re-anchors. */
export function nextAnchoredSessionID<M extends Pick<TeamStateMember, "sessionID">>(
  members: readonly M[],
  anchoredSessionID: string | undefined,
  delta: number,
): string | undefined {
  if (members.length === 0) return undefined;
  const current = resolveSelectedIndex(members, anchoredSessionID);
  if (current < 0) {
    return (delta > 0 ? members[0] : members[members.length - 1])?.sessionID;
  }
  const next = (current + delta + members.length) % members.length;
  return members[next]?.sessionID;
}

interface TeamDialogActions {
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
  confirm(options: {
    title: string;
    message: string;
    label?: { confirm?: string; cancel?: string };
  }): Promise<boolean | undefined>;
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

function statusGlyph(member: TeamStateMember): string {
  switch (member.status) {
    case "running":
      return "●";
    case "starting":
      return "◐";
    case "failed":
      return "✕";
    case "removed":
      return "✕";
    default:
      return "○";
  }
}

function taskGlyph(task: TeamStateTask): string {
  switch (task.status) {
    case "in_progress":
      return "▸";
    case "completed":
      return "✓";
    case "deleted":
      return "✕";
    default:
      return "○";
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
    <box
      id={`member-${member().sessionID}`}
      flexDirection="row"
      width="100%"
      paddingLeft={1}
      paddingRight={1}
      backgroundColor={
        props.selected ? props.theme.background.raised.base : undefined
      }
    >
      <text fg={memberColor(props.theme, member())} width={2}>
        {statusGlyph(member())}
      </text>
      <text
        fg={memberColor(props.theme, member())}
        width={10}
        wrapMode="none"
        truncate
      >
        {statusLabel(member())}
      </text>
      <text
        fg={
          props.selected
            ? props.theme.text.feedback.info.base
            : props.theme.text.base
        }
        width={20}
        wrapMode="none"
        truncate
      >
        <b>{member().name}</b>
      </text>
      <text
        fg={props.theme.text.muted}
        flexGrow={1}
        flexShrink={1}
        wrapMode="none"
        truncate
      >
        {member().agent}
        {member().worktree ? " · worktree" : ""}
      </text>
      <Show when={member().budgetExceeded}>
        <text fg={props.theme.text.feedback.error.base}>{"BUDGET  "}</text>
      </Show>
      <text
        fg={props.theme.text.muted}
        width={9}
        wrapMode="none"
        truncate
      >
        {cost() ?? ""}
      </text>
    </box>
  );
}

function TaskRow(props: {
  task: TeamStateTask;
  theme: ResolvedTheme;
}) {
  const task = () => props.task;
  return (
    <box flexDirection="row" width="100%" paddingLeft={1} paddingRight={1}>
      <text fg={taskColor(props.theme, task())} width={2}>
        {taskGlyph(task())}
      </text>
      <text
        fg={taskColor(props.theme, task())}
        width={10}
        wrapMode="none"
        truncate
      >
        {taskLabel(task()).trim()}
      </text>
      <text
        fg={props.theme.text.muted}
        width={10}
        wrapMode="none"
        truncate
      >
        {task().id}
      </text>
      <text
        fg={props.theme.text.base}
        flexGrow={1}
        flexShrink={1}
        wrapMode="none"
        truncate
      >
        {task().subject}
      </text>
      <text
        fg={
          task().stale
            ? props.theme.text.feedback.warning.base
            : props.theme.text.muted
        }
        wrapMode="none"
        truncate
      >
        {(task().owner ? `@${task().owner}` : "@unassigned") +
          (task().blockedByCount > 0 ? ` · blocked:${task().blockedByCount}` : "") +
          (task().stale
            ? ` · STALE${task().ownerStatus ? ` (${task().ownerStatus})` : ""}`
            : "")}
      </text>
    </box>
  );
}

function SectionHeader(props: {
  title: string;
  count?: string;
  theme: ResolvedTheme;
}) {
  return (
    <box flexDirection="row" width="100%" marginTop={1} marginBottom={0}>
      <text fg={props.theme.text.feedback.info.base}>{"▎"}</text>
      <text fg={props.theme.text.muted}>
        <b>{props.title}</b>
      </text>
      <Show when={props.count}>
        <text fg={props.theme.text.faint}>{"  "}{props.count}</text>
      </Show>
    </box>
  );
}

function Divider(props: { theme: ResolvedTheme }) {
  return (
    <box
      width="100%"
      height={1}
      marginTop={1}
      marginBottom={1}
      backgroundColor={props.theme.border.base}
    />
  );
}

function TeamBody(props: {
  state: TeamState;
  theme: ResolvedTheme;
  refreshedAt: number | undefined;
  selectedSessionID: string | undefined;
}) {
  const state = () => props.state;
  const hiddenMembers = () =>
    Math.max(0, state().memberCount - state().members.length);
  const hiddenTasks = () =>
    Math.max(0, state().taskCounts.total - state().tasks.length);
  const limit = () => {
    const capacity = state().capacity;
    const occupied = capacity.occupied ?? capacity.running;
    return capacity.limit === null
      ? `${occupied} occupied · ${capacity.running} running`
      : `${occupied}/${capacity.limit} occupied · ${capacity.running} running`;
  };
  const updated = () => formatUpdatedTime(props.refreshedAt);
  let scrollBox:
    | {
        scrollChildIntoView: (
          child: string,
          options?: { align?: "nearest" | "start" | "end" },
        ) => void;
      }
    | undefined;
  // Keep the selected row visible when navigating a long roster.
  createEffect(() => {
    const id = props.selectedSessionID;
    if (id) {
      scrollBox?.scrollChildIntoView(`member-${id}`, { align: "nearest" });
    }
  });
  // The host dialog sizes to content; bound the scroll area so long
  // rosters/boards stay on screen instead of stretching the dialog.
  const scrollHeight = () => {
    const rows =
      state().members.length +
      state().tasks.length +
      state().warnings.length +
      4;
    return Math.max(6, Math.min(24, rows));
  };

  return (
    <box flexDirection="column" width="100%" gap={0}>
      <box
        flexDirection="row"
        width="100%"
        justifyContent="space-between"
        gap={0}
      >
        <box flexDirection="row" gap={0}>
          <text fg={props.theme.text.feedback.info.base}>
            <b>{"◆ Agent Teams"}</b>
          </text>
          <text fg={props.theme.text.base}>
            {"  "}
            <b>{state().title}</b>
          </text>
          <text fg={props.theme.text.faint}>{"  gen "}{state().generation}</text>
        </box>
        <text fg={props.theme.text.faint} wrapMode="none" truncate>
          {`updated ${updated()}`}
        </text>
      </box>

      <Divider theme={props.theme} />

      <box flexDirection="row" width="100%" gap={0}>
        <text fg={props.theme.text.muted}>{"MEMBERS  "}</text>
        <text fg={props.theme.text.feedback.success.base}>{limit()}</text>
        <text fg={props.theme.text.muted}>{"    "}</text>
        <text fg={props.theme.text.muted}>{"TASKS  "}</text>
        <text fg={props.theme.text.feedback.info.base}>
          {String(state().taskCounts.in_progress)}
        </text>
        <text fg={props.theme.text.muted}>{" doing · "}</text>
        <text fg={props.theme.text.base}>{String(state().taskCounts.pending)}</text>
        <text fg={props.theme.text.muted}>{" todo · "}</text>
        <text fg={props.theme.text.feedback.success.base}>
          {String(state().taskCounts.completed)}
        </text>
        <text fg={props.theme.text.muted}>{" done    "}</text>
        <text fg={props.theme.text.muted}>{"MESSAGES  "}</text>
        <text
          fg={
            state().messageCounts.queued > 0
              ? props.theme.text.feedback.warning.base
              : props.theme.text.base
          }
        >
          {String(messageCount(state()))}
        </text>
        <Show when={state().messageCounts.queued > 0}>
          <text fg={props.theme.text.feedback.warning.base}>
            {" (" + state().messageCounts.queued + " queued)"}
          </text>
        </Show>
      </box>

      <Show when={budgetLabel(state().budget)}>
        {(label) => (
          <box flexDirection="row" width="100%" gap={0}>
            <text fg={props.theme.text.muted}>{"BUDGET  "}</text>
            <text
              fg={
                state().budget?.exceeded
                  ? props.theme.text.feedback.error.base
                  : props.theme.text.base
              }
            >
              {label()}
            </text>
          </box>
        )}
      </Show>

      <scrollbox
        ref={(el) => {
          scrollBox = el;
        }}
        height={scrollHeight()}
        width="100%"
        stickyScroll={true}
        stickyStart="top"
      >
      <SectionHeader
        title="MEMBERS"
        count={String(state().memberCount)}
        theme={props.theme}
      />
      <Show
        when={state().members.length > 0}
        fallback={<text fg={props.theme.text.muted}>No teammates yet.</text>}
      >
        <For each={state().members}>
          {(member) => (
            <MemberRow
              member={member}
              theme={props.theme}
              selected={
                props.selectedSessionID !== undefined &&
                member.sessionID === props.selectedSessionID
              }
            />
          )}
        </For>
      </Show>
      <Show when={hiddenMembers() > 0}>
        <text fg={props.theme.text.muted}>
          +{hiddenMembers()} more member(s) not shown
        </text>
      </Show>

      <SectionHeader
        title="TASKS"
        count={String(state().taskCounts.total)}
        theme={props.theme}
      />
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
        <SectionHeader
          title="WRITE-SCOPE OVERLAPS"
          count={String(state().warnings.length)}
          theme={props.theme}
        />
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

      <Divider theme={props.theme} />

      <box flexDirection="row" width="100%" justifyContent="space-between">
        <text fg={props.theme.text.muted} wrapMode="none" truncate>
          <b>↑↓</b> select · <b>i</b> interrupt · <b>x</b> remove · <b>s</b>{" "}
          message · <b>d</b> disband · <b>r</b> refresh
        </text>
        <text fg={props.theme.text.faint} wrapMode="none" truncate>
          esc / q close · auto-refresh 2s
        </text>
      </box>
    </box>
  );
}

/**
 * Branches are function children, not IIFEs: opencode-native's plain
 * jsx() runtime evaluates children eagerly at element creation, before
 * the load settles out of "loading", so an IIFE reading the result
 * payload there would throw. The status guards below also make an
 * eager invocation in the wrong status fall back to the loading UI.
 */
function EmptyBody(props: {
  result: LoadResult;
  theme: ResolvedTheme;
}) {
  const loading = (
    <text fg={props.theme.text.muted}>Loading team state…</text>
  );
  return (
    <Show
      when={props.result.status !== "loading"}
      fallback={loading}
    >
    <Show
      when={
        props.result.status === "error" ? props.result : undefined
      }
      keyed
      fallback={
        <Show
          when={
            props.result.status === "ready" ? props.result : undefined
          }
          keyed
          fallback={loading}
        >
          {(result) => {
            if (!result || result.status !== "ready") {
              return loading;
            }
            if (!result.output?.found) {
              return (
                <box
                  flexDirection="column"
                  alignItems="center"
                  gap={1}
                  paddingTop={2}
                  paddingBottom={2}
                  width="100%"
                >
                  <text fg={props.theme.text.feedback.info.base}>{"◆"}</text>
                  <text fg={props.theme.text.base}>
                    <b>No team for this session yet</b>
                  </text>
                  <text
                    fg={props.theme.text.muted}
                    wrapMode="word"
                    width="70%"
                  >
                    A team is created by team_spawn or team_task_create from
                    the lead (root) session. Open this dialog on that session
                    after the team exists.
                  </text>
                </box>
              );
            }
            return (
              <text fg={props.theme.text.feedback.error.base} wrapMode="word">
                The server returned a team without a state payload.
              </text>
            );
          }}
        </Show>
      }
    >
      {(result) => {
        if (!result || result.status !== "error") {
          return loading;
        }
        return (
          <box
            flexDirection="column"
            alignItems="center"
            gap={1}
            paddingTop={2}
            paddingBottom={2}
            width="100%"
          >
            <text fg={props.theme.text.feedback.error.base}>{"✕"}</text>
            <text fg={props.theme.text.base}>
              <b>
                {result.unavailable
                  ? "Agent Teams RPC unavailable"
                  : "Could not read team state"}
              </b>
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
      }}
    </Show>
    </Show>
  );
}

function TeamDialog(props: {
  sessionID: string;
  theme: ResolvedTheme;
  load: (sessionID: string) => Promise<LoadResult>;
  subscribe: (handler: () => void) => () => void;
  close: () => void;
  reopen: () => void;
  keymap: PanelKeymap;
  dialog: PanelDialog;
  toast: PanelToast;
  actions: TeamDialogActions;
  /** Selection preserved across nested-dialog remounts. */
  initialSelectedSessionID?: string;
  onSelectedSessionIDChange?: (sessionID: string | undefined) => void;
}) {
  const [result, setResult] = createSignal<LoadResult>({ status: "loading" });
  const [refreshedAt, setRefreshedAt] = createSignal<number>();
  const [selectedSessionID, setSelectedSessionID] =
    createSignal<string | undefined>(props.initialSelectedSessionID);
  const [busy, setBusy] = createSignal(false);
  // Set when the user closes explicitly while a nested flow is in flight:
  // the flow's finally-reopen must not resurrect the dialog.
  let suppressReopen = false;
  const closeNow = () => {
    suppressReopen = true;
    props.close();
  };

  let disposed = false;
  let requestSeq = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let scheduled: ReturnType<typeof setTimeout> | undefined;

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
  const selectedMember = () =>
    resolveSelectedMember(members(), selectedSessionID());
  const activeMember = () => {
    const member = selectedMember();
    return member && member.status !== "removed" ? member : undefined;
  };
  const generation = () => teamState()?.generation;

  // Identity of the payload currently on screen. Polls that return the
  // same payload skip the state update entirely (and leave the header
  // clock untouched), so an idle dialog does not repaint every 2s.
  let lastPayloadKey = "";

  const refresh = async () => {
    const sessionID = props.sessionID;
    if (!sessionID) return;
    const ticket = ++requestSeq;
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
    const key = payloadKey(next);
    if (key === lastPayloadKey) return;
    lastPayloadKey = key;
    setResult(next);
    setRefreshedAt(Date.now());
  };

  const scheduleRefresh = () => {
    if (scheduled !== undefined) return;
    scheduled = setTimeout(() => {
      scheduled = undefined;
      void refresh();
    }, EVENT_REFRESH_DEBOUNCE_MS);
  };

  const move = (delta: number) => {
    const list = members();
    if (list.length === 0) return;
    const next = nextAnchoredSessionID(list, selectedSessionID(), delta);
    setSelectedSessionID(next);
    props.onSelectedSessionIDChange?.(next);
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
      // Interrupt is destructive-action-adjacent (it kills the current
      // turn), so it confirms like remove/disband. Nested dialogs replace
      // this one; always reopen afterwards unless the user closed.
      props.close();
      try {
        const confirmed = await props.dialog.confirm({
          title: `Interrupt ${member.name}`,
          message: `Interrupt ${member.name}'s current turn?`,
          label: { confirm: "Interrupt" },
        });
        if (!confirmed) return;
        const output = await props.actions.interrupt(
          props.sessionID,
          member.name,
          team.generation,
        );
        toast(
          output.interrupted
            ? `Interrupted ${member.name}.`
            : `${member.name} had no active turn.`,
          output.interrupted ? "success" : "info",
        );
      } finally {
        if (!suppressReopen) props.reopen();
      }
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
      // Nested dialogs replace this one; close first, and always reopen
      // (remount + refresh) when the flow finishes — including when the
      // RPC action throws, so the user is never stranded on a toast.
      props.close();
      try {
        const choice = await props.dialog.select<Choice>({
          title: `Remove ${member.name}`,
          placeholder: "Choose cleanup",
          options,
        });
        if (!choice) return;
        const output = await props.actions.remove(
          props.sessionID,
          member.name,
          team.generation,
          {
            deleteSession: choice === "delete" || choice === "deleteWorktree",
            removeWorktree:
              choice === "removeWorktree" || choice === "deleteWorktree",
          },
        );
        const errors = output.errors ?? [];
        toast(
          errors.length > 0
            ? `Removed ${member.name}, but cleanup failed: ${errors.join("; ")}`
            : `Removed ${member.name}.`,
          errors.length > 0 ? "warning" : "success",
        );
      } finally {
        if (!suppressReopen) props.reopen();
      }
    });

  const sendTo = (target: string) =>
    run("Send", async () => {
      props.close();
      try {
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
        toast(
          `Message to ${target} delivered${output.messageID ? ` (${output.messageID})` : ""}.`,
          "success",
        );
      } finally {
        if (!suppressReopen) props.reopen();
      }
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
      props.close();
      try {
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
        const errors = output.errors ?? [];
        // A cleanup failure makes service.disband keep the team record; the
        // response then still carries found/state. Report that honestly
        // instead of claiming the team was disbanded.
        const kept = output.found === true || output.state !== undefined;
        if (kept) {
          toast(
            errors.length > 0
              ? `Disband did not complete; team kept: ${errors.join("; ")}`
              : "Disband did not complete; team kept.",
            "error",
          );
        } else {
          toast(
            errors.length > 0
              ? `Team disbanded with ${errors.length} error(s): ${errors.join("; ")}`
              : "Team disbanded.",
            errors.length > 0 ? "warning" : "success",
          );
        }
      } finally {
        if (!suppressReopen) props.reopen();
      }
    });

  props.keymap.layer(() => ({
    mode: "global",
    enabled: () => !busy(),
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
    ],
  }));

  // Close stays available while an action is busy (and suppresses the
  // in-flight flow's reopen so the dialog stays closed).
  props.keymap.layer(() => ({
    mode: "global",
    commands: [
      {
        id: "agent-teams.close",
        title: "Close dialog",
        group: "Agent Teams",
        bind: "q",
        run: closeNow,
      },
      {
        id: "agent-teams.close-escape",
        title: "Close dialog",
        group: "Agent Teams",
        bind: "escape",
        run: closeNow,
      },
    ],
  }));

  onMount(() => {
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

  return (
    <box
      flexDirection="column"
      width="100%"
      paddingLeft={2}
      paddingRight={2}
      paddingBottom={1}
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
            selectedSessionID={selectedMember()?.sessionID}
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
    // A disabled install gets no TUI entry points either — when the host
    // propagates plugin options to this part. (If it does not, the server
    // part is still fully disabled and the dialog reports RPC unavailable.)
    if (
      (context.options as { enabled?: unknown } | undefined)?.enabled === false
    ) {
      return;
    }
    const resolve = (sessionID: string) => {
      const teamID = context.data.session.root(sessionID);
      if (!teamID) throw new Error("Could not resolve this dialog's root session.");
      return {
        teamID,
        rpc: context.client.rpc(TeamRpc),
        location:
          context.data.session.get(teamID)?.location ?? context.location,
      };
    };

    const actions: TeamDialogActions = {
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

    const subscribe = (handler: () => void) =>
      context.data.listen((event) => {
        // OpenCode 2.4.5 emits session.status/session.idle; 2.6.4 emits the
        // execution lifecycle events (started/succeeded/failed/interrupted)
        // plus session.deleted and session.usage.updated. Tolerate both sets
        // and keep polling as the fallback; handler refreshes are debounced
        // and unchanged payloads are deduped.
        const type = event.details.type as string;
        if (
          type === "session.status" ||
          type === "session.idle" ||
          type === "session.updated" ||
          type === "session.execution.started" ||
          type === "session.execution.succeeded" ||
          type === "session.execution.failed" ||
          type === "session.execution.interrupted" ||
          type === "session.deleted" ||
          type === "session.usage.updated"
        ) {
          handler();
        }
      });

    // Selection survives nested-dialog remounts (per session).
    const preservedSelection = new Map<string, string | undefined>();

    // Centered dialog over the session. show() resets the presentation to
    // medium/not-centered, so set the size/centering right after showing.
    const openDialog = (sessionID: string) => {
      context.ui.dialog.show(() => (
        <TeamDialog
          sessionID={sessionID}
          theme={context.theme}
          load={load}
          subscribe={subscribe}
          initialSelectedSessionID={preservedSelection.get(sessionID)}
          onSelectedSessionIDChange={(id) =>
            preservedSelection.set(sessionID, id)
          }
          close={() => context.ui.dialog.clear()}
          reopen={() => openDialog(sessionID)}
          keymap={context.keymap}
          dialog={context.ui.dialog}
          toast={context.ui.toast}
          actions={actions}
        />
      ));
      context.ui.dialog.set({ size: "xlarge", centered: true });
    };

    // Global command so the dialog is reachable from the palette and
    // slash commands without claiming a default keybinding.
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "agent-teams.open",
          title: "Agent Teams",
          description:
            "Inspect the current session's Agent Teams members and tasks in a centered dialog.",
          group: "Agent Teams",
          palette: true,
          slash: { name: "agent-teams", aliases: ["teams"] },
          run: () => {
            const route = context.ui.router.current();
            const sessionID =
              route.type === "session"
                ? route.sessionID
                : context.ui.tabs.list().find((tab) => tab.active)?.sessionID;
            if (!sessionID) {
              context.ui.toast.show({
                title: "Agent Teams",
                message: "Open a session before opening Agent Teams.",
                variant: "warning",
              });
              return;
            }
            openDialog(sessionID);
          },
        },
      ],
    }));
  },
});
