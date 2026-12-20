/**
 * TUI dialog render/interaction tests (#31).
 *
 * Renders the real TeamDialog through the plugin setup capture path (the
 * factory handed to `ui.dialog.show`) with the @opentui test renderer,
 * drives it with simulated keypresses bridged to the dialog's registered
 * keymap commands, and scripts the host dialogs (confirm/select/prompt)
 * plus RPC responses. This exercises the flows that previously needed
 * live-terminal QA: q/esc close (including while busy), interrupt/remove/
 * disband/message confirms with finally-reopen on success and failure,
 * selection surviving remounts, and long-roster scroll-into-view.
 *
 * Requires the Solid preload in bunfig.toml.
 */
import { describe, expect, test } from "bun:test";
import { RGBA } from "@opentui/core";
import { testRender } from "@opentui/solid";
import tui from "../src/tui";
import type { TeamState, TeamStateMember, TeamStateTask } from "../src/state";

type Layer = {
  enabled?: boolean | (() => boolean);
  commands?: Array<{ id?: string; bind?: string; run?: () => unknown }>;
};
type RpcMethod = "state" | "interrupt" | "remove" | "disband" | "send";

function member(
  name: string,
  status: TeamStateMember["status"] = "running",
  extra: Partial<TeamStateMember> = {},
): TeamStateMember {
  return {
    name,
    sessionID: `ses_${name}`,
    agent: "general",
    status,
    description: `${name} description`,
    ...extra,
  };
}

function task(
  id: string,
  subject: string,
  extra: Partial<TeamStateTask> = {},
): TeamStateTask {
  return {
    id,
    generation: "gen-1",
    subject,
    status: "pending",
    revision: 1,
    blockedByCount: 0,
    blockedBy: [],
    ...extra,
  };
}

function makeState(
  members: TeamStateMember[],
  tasks: TeamStateTask[] = [],
): TeamState {
  return {
    schemaVersion: 1,
    teamID: "ses_lead",
    generation: "gen-1",
    title: "Test Team",
    updatedAt: 1_700_000_000_000,
    memberCount: members.length,
    members,
    tasks,
    capacity: {
      running: members.filter((m) => m.status === "running").length,
      occupied: members.filter((m) => m.status !== "removed").length,
      limit: 8,
    },
    taskCounts: {
      total: tasks.length,
      pending: tasks.filter((t) => t.status === "pending").length,
      in_progress: tasks.filter((t) => t.status === "in_progress").length,
      completed: tasks.filter((t) => t.status === "completed").length,
    },
    messageCounts: { queued: 0, delivered: 0, failed: 0 },
    warnings: [],
    truncated: { members: false, tasks: false, warnings: false },
  };
}

const color = RGBA.fromHex("#cccccc");
const mockTheme = {
  text: {
    base: color,
    muted: color,
    faint: color,
    feedback: {
      info: { base: color },
      success: { base: color },
      error: { base: color },
      warning: { base: color },
    },
  },
  background: { raised: { base: color } },
  border: { base: color },
};

interface Harness {
  rpcCalls: Array<{ method: RpcMethod; input: Record<string, unknown> }>;
  rpcErrors: Partial<Record<RpcMethod, unknown>>;
  removeResult: Record<string, unknown>;
  disbandResult: Record<string, unknown>;
  state: TeamState;
  stateImpl: () => Promise<{ found: boolean; state?: TeamState }>;
  shows: Array<() => unknown>;
  clears: number;
  toasts: Array<{ message: string; variant?: string }>;
  confirmImpl: (options: unknown) => Promise<boolean | undefined>;
  selectImpl: (options: unknown) => Promise<unknown>;
  promptImpl: (options: unknown) => Promise<string | undefined>;
  /** Layers registered by the most recent dialog render only. */
  activeLayers: Array<() => Layer>;
  /** Event listeners registered through context.data.listen. */
  listeners: Array<(event: { details: { type: string } }) => void>;
  openDialog: () => Promise<void>;
}

async function makeHarness(state: TeamState): Promise<Harness> {
  const layers: Array<() => Layer> = [];
  const harness: Harness = {
    rpcCalls: [],
    rpcErrors: {},
    removeResult: {},
    disbandResult: { errors: [] },
    state,
    stateImpl: async () => ({ found: true, state }),
    shows: [],
    clears: 0,
    toasts: [],
    confirmImpl: async () => true,
    selectImpl: async () => undefined,
    promptImpl: async () => undefined,
    activeLayers: [],
    listeners: [],
    openDialog: async () => {},
  };

  const maybeThrow = (method: RpcMethod): void => {
    const error = harness.rpcErrors[method];
    if (error !== undefined) throw error;
  };
  const record =
    (method: RpcMethod) =>
    async (input: Record<string, unknown>) => {
      harness.rpcCalls.push({ method, input });
      maybeThrow(method);
      return {};
    };

  const rpc = {
    state: async (input: Record<string, unknown>) => {
      harness.rpcCalls.push({ method: "state", input });
      maybeThrow("state");
      return harness.stateImpl();
    },
    interrupt: async (input: Record<string, unknown>) => {
      harness.rpcCalls.push({ method: "interrupt", input });
      maybeThrow("interrupt");
      return { interrupted: true };
    },
    remove: async (input: Record<string, unknown>) => {
      harness.rpcCalls.push({ method: "remove", input });
      maybeThrow("remove");
      return harness.removeResult;
    },
    disband: async (input: Record<string, unknown>) => {
      harness.rpcCalls.push({ method: "disband", input });
      maybeThrow("disband");
      return harness.disbandResult;
    },
    send: async (input: Record<string, unknown>) => {
      harness.rpcCalls.push({ method: "send", input });
      maybeThrow("send");
      return { messageID: "msg-1" };
    },
  };

  const ctx = {
    options: {},
    data: {
      session: {
        root: (sessionID: string) => sessionID,
        get: () => ({ location: { directory: "/tmp/team-tui-render" } }),
      },
      listen: (handler: (event: { details: { type: string } }) => void) => {
        harness.listeners.push(handler);
        return () => {
          const index = harness.listeners.indexOf(handler);
          if (index >= 0) harness.listeners.splice(index, 1);
        };
      },
    },
    client: { rpc: () => rpc },
    location: { directory: "/tmp/team-tui-render" },
    theme: mockTheme,
    keymap: {
      layer: (factory: () => Layer) => {
        layers.push(factory);
      },
    },
    ui: {
      dialog: {
        show: (factory: () => unknown) => {
          harness.shows.push(factory);
        },
        set: () => {},
        clear: () => {
          harness.clears += 1;
        },
        select: async (options: unknown) => harness.selectImpl(options),
        prompt: async (options: unknown) => harness.promptImpl(options),
        confirm: async (options: unknown) => harness.confirmImpl(options),
        alert: async () => {},
      },
      toast: {
        show: (options: { message: string; variant?: string }) => {
          harness.toasts.push(options);
        },
      },
      router: { current: () => ({ type: "session", sessionID: "ses_lead" }) },
      tabs: { list: () => [] },
    },
  };

  await tui.setup(ctx as any);
  const openLayer = layers[0]!;
  harness.openDialog = async () => {
    const command = openLayer()
      .commands?.find((entry) => entry.id === "agent-teams.open");
    await command?.run?.();
  };
  // Layers after the first belong to dialog renders; renderDialog slices them.
  (harness as unknown as { allLayers: typeof layers }).allLayers = layers;
  return harness;
}

/** Invoke the latest render's command for a bind, honoring layer enabled(). */
async function press(harness: Harness, bind: string): Promise<boolean> {
  for (const factory of harness.activeLayers) {
    const layer = factory();
    const enabled =
      typeof layer.enabled === "function"
        ? layer.enabled()
        : layer.enabled !== false;
    if (!enabled) continue;
    const command = layer.commands?.find((entry) => entry.bind === bind);
    if (command) {
      await command.run?.();
      return true;
    }
  }
  return false;
}

type Rendered = Awaited<ReturnType<typeof testRender>>;

async function renderLatest(
  harness: Harness,
  options: { width?: number; height?: number } = {},
): Promise<Rendered> {
  const allLayers = (
    harness as unknown as { allLayers: Array<() => Layer> }
  ).allLayers;
  const layerStart = allLayers.length;
  await harness.openDialog();
  const factory = harness.shows.at(-1);
  expect(factory).toBeDefined();
  const rendered = await testRender(() => factory!() as never, {
    width: options.width ?? 100,
    height: options.height ?? 35,
  });
  harness.activeLayers = allLayers.slice(layerStart);
  rendered.renderer.keyInput.on(
    "keypress",
    (event: { name?: string }) => {
      if (event.name) void press(harness, event.name);
    },
  );
  return rendered;
}

async function waitFor(
  predicate: () => boolean,
  description: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${description}`);
}

const rpcInputs = (harness: Harness, method: RpcMethod) =>
  harness.rpcCalls
    .filter((call) => call.method === method)
    .map((call) => call.input);

describe("TUI dialog rendering", () => {
  test("renders the roster, tasks, and stats strip from RPC state", async () => {
    const harness = await makeHarness(
      makeState(
        [member("alice"), member("bob", "inactive")],
        [task("task-1", "Review the diff")],
      ),
    );
    const rendered = await renderLatest(harness);
    try {
      const frame = await rendered.waitForFrame(
        (text) => text.includes("alice") && text.includes("bob"),
        { maxPasses: 200 },
      );
      expect(frame).toContain("Review the diff");
      expect(frame).toContain("MEMBERS");
      expect(frame).toContain("Test Team");
    } finally {
      await rendered.dispose();
    }
  });

  test("event-triggered refresh reacts to OpenCode 2.6.4 execution events", async () => {
    const harness = await makeHarness(makeState([member("alice")]));
    const rendered = await renderLatest(harness);
    try {
      await rendered.waitForFrame((text) => text.includes("alice"), {
        maxPasses: 200,
      });
      expect(harness.listeners.length).toBeGreaterThan(0);
      const before = rpcInputs(harness, "state").length;
      for (const listener of [...harness.listeners]) {
        listener({ details: { type: "session.execution.succeeded" } });
      }
      // Well under the 2 s poll interval: only the event listener can
      // trigger the debounced refresh this quickly.
      await waitFor(
        () => rpcInputs(harness, "state").length > before,
        "state refresh after session.execution.succeeded",
        1_000,
      );
    } finally {
      await rendered.dispose();
    }
  });

  test("shows the server error body when state RPC is unavailable", async () => {
    const harness = await makeHarness(
      makeState([member("alice")]),
    );
    harness.rpcErrors.state = {
      type: "rpc.unavailable",
      message: "no server",
    };
    const rendered = await renderLatest(harness);
    try {
      const frame = await rendered.waitForFrame(
        (text) => text.includes("no server"),
        { maxPasses: 200 },
      );
      expect(frame).toContain("rpc.unavailable");
    } finally {
      await rendered.dispose();
    }
  });

  test("shows the loading body while the state RPC never settles", async () => {
    const harness = await makeHarness(makeState([member("alice")]));
    harness.stateImpl = () => new Promise(() => {});
    const rendered = await renderLatest(harness);
    try {
      const frame = await rendered.waitForFrame(
        (text) => text.includes("Loading team state…"),
        { maxPasses: 200 },
      );
      expect(frame).toContain("Loading team state…");
    } finally {
      await rendered.dispose();
    }
  });

  test("shows the not-found body when state RPC returns found:false", async () => {
    const harness = await makeHarness(makeState([member("alice")]));
    harness.stateImpl = async () => ({ found: false });
    const rendered = await renderLatest(harness);
    try {
      const frame = await rendered.waitForFrame(
        (text) => text.includes("No team for this session yet"),
        { maxPasses: 200 },
      );
      expect(frame).toContain("No team for this session yet");
    } finally {
      await rendered.dispose();
    }
  });

  test("shows the missing-state body when found:true has no state payload", async () => {
    const harness = await makeHarness(makeState([member("alice")]));
    harness.stateImpl = async () => ({ found: true });
    const rendered = await renderLatest(harness);
    try {
      const frame = await rendered.waitForFrame(
        (text) => text.includes("without a state payload"),
        { maxPasses: 200 },
      );
      expect(frame).toContain(
        "The server returned a team without a state payload.",
      );
    } finally {
      await rendered.dispose();
    }
  });

  test("long roster scrolls the selected member into view", async () => {
    const members = Array.from({ length: 30 }, (_, index) =>
      member(`member-${String(index + 1).padStart(2, "0")}`),
    );
    const harness = await makeHarness(makeState(members));
    // Height must exceed the bounded scrollbox (24 rows) plus dialog chrome,
    // otherwise the scrolled-to row is clipped by the renderer itself.
    const rendered = await renderLatest(harness, { width: 100, height: 40 });
    try {
      await rendered.waitForFrame((text) => text.includes("member-01"), {
        maxPasses: 200,
      });
      for (let index = 0; index < 29; index += 1) {
        await rendered.mockInput.pressArrow("down");
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
      const frame = rendered.captureCharFrame();
      await rendered.waitForFrame((text) => text.includes("member-30"), {
        maxPasses: 500,
      });
      expect(frame).toBeTypeOf("string");
    } finally {
      await rendered.dispose();
    }
  });
});

describe("TUI dialog interactions", () => {
  test("down + i interrupts the newly selected member after confirm and reopens", async () => {
    const harness = await makeHarness(
      makeState([member("alice"), member("bob")]),
    );
    const rendered = await renderLatest(harness);
    try {
      await rendered.waitForFrame((text) => text.includes("bob"), {
        maxPasses: 200,
      });
      const showsBefore = harness.shows.length;
      await rendered.mockInput.pressArrow("down");
      await rendered.mockInput.pressKey("i");
      await waitFor(
        () => rpcInputs(harness, "interrupt").length === 1,
        "interrupt rpc call",
      );
      expect(rpcInputs(harness, "interrupt")[0]).toMatchObject({ name: "bob" });
      expect(harness.toasts.map((t) => t.message)).toContain("Interrupted bob.");
      await waitFor(
        () => harness.shows.length > showsBefore,
        "dialog reopen after interrupt",
      );
    } finally {
      await rendered.dispose();
    }
  });

  test("cancelling the interrupt confirm makes no RPC call but still reopens", async () => {
    const harness = await makeHarness(makeState([member("alice")]));
    harness.confirmImpl = async () => false;
    const rendered = await renderLatest(harness);
    try {
      await rendered.waitForFrame((text) => text.includes("alice"), {
        maxPasses: 200,
      });
      const showsBefore = harness.shows.length;
      await rendered.mockInput.pressKey("i");
      await waitFor(
        () => harness.shows.length > showsBefore,
        "dialog reopen after cancelled interrupt",
      );
      expect(rpcInputs(harness, "interrupt")).toEqual([]);
    } finally {
      await rendered.dispose();
    }
  });

  test("q while an action is busy closes and suppresses the reopen", async () => {
    const harness = await makeHarness(makeState([member("alice")]));
    let releaseConfirm!: (value: boolean) => void;
    harness.confirmImpl = () =>
      new Promise<boolean>((resolve) => {
        releaseConfirm = resolve;
      });
    const rendered = await renderLatest(harness);
    try {
      await rendered.waitForFrame((text) => text.includes("alice"), {
        maxPasses: 200,
      });
      await rendered.mockInput.pressKey("i");
      // Confirm dialog is pending; close key must still work while busy.
      await rendered.mockInput.pressKey("q");
      const showsAfterClose = harness.shows.length;
      const clearsAfterClose = harness.clears;
      expect(clearsAfterClose).toBeGreaterThan(0);
      releaseConfirm(true);
      await waitFor(
        () => rpcInputs(harness, "interrupt").length === 1,
        "interrupt rpc call",
      );
      // Give any erroneous reopen a chance to happen, then assert none did.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(harness.shows.length).toBe(showsAfterClose);
    } finally {
      await rendered.dispose();
    }
  });

  test("escape closes the dialog", async () => {
    const harness = await makeHarness(makeState([member("alice")]));
    const rendered = await renderLatest(harness);
    try {
      await rendered.waitForFrame((text) => text.includes("alice"), {
        maxPasses: 200,
      });
      const clearsBefore = harness.clears;
      // The mock key parser never surfaces a lone ESC byte as a keypress
      // (it holds it as a sequence prefix), so drive the registered escape
      // command through the same bridge the keypress handler uses.
      expect(await press(harness, "escape")).toBe(true);
      expect(harness.clears).toBeGreaterThan(clearsBefore);
    } finally {
      await rendered.dispose();
    }
  });

  test("renders the team budget line with an exceeded marker", async () => {
    const harness = await makeHarness({
      ...makeState([member("alice")]),
      budget: {
        cost: 0.25,
        tokens: 1_500,
        maxCostUsd: 1,
        maxTokens: 1_000,
        exceeded: true,
      },
    });
    const rendered = await renderLatest(harness);
    try {
      await rendered.waitForFrame(
        (text) =>
          text.includes("BUDGET") &&
          text.includes("$0.2500 / $1.00") &&
          text.includes("1500 / 1000 tokens") &&
          text.includes("EXCEEDED"),
        { maxPasses: 200 },
      );
    } finally {
      await rendered.dispose();
    }
  });

  test("x remove maps the cleanup choice to RPC options and reopens", async () => {
    const harness = await makeHarness(
      makeState([member("alice", "running", { worktree: "/wt/alice" })]),
    );
    harness.selectImpl = async () => "deleteWorktree";
    const rendered = await renderLatest(harness);
    try {
      await rendered.waitForFrame((text) => text.includes("alice"), {
        maxPasses: 200,
      });
      const showsBefore = harness.shows.length;
      await rendered.mockInput.pressKey("x");
      await waitFor(
        () => rpcInputs(harness, "remove").length === 1,
        "remove rpc call",
      );
      expect(rpcInputs(harness, "remove")[0]).toMatchObject({
        name: "alice",
        deleteSession: true,
        removeWorktree: true,
      });
      await waitFor(
        () => harness.shows.length > showsBefore,
        "dialog reopen after remove",
      );
    } finally {
      await rendered.dispose();
    }
  });

  test("remove RPC failure toasts the error and still reopens (finally)", async () => {
    const harness = await makeHarness(makeState([member("alice")]));
    harness.selectImpl = async () => "keep";
    harness.rpcErrors.remove = new Error("rpc exploded");
    const rendered = await renderLatest(harness);
    try {
      await rendered.waitForFrame((text) => text.includes("alice"), {
        maxPasses: 200,
      });
      const showsBefore = harness.shows.length;
      await rendered.mockInput.pressKey("x");
      await waitFor(
        () =>
          harness.toasts.some((t) => t.message.includes("Remove failed")),
        "remove failure toast",
      );
      await waitFor(
        () => harness.shows.length > showsBefore,
        "dialog reopen after failed remove",
      );
    } finally {
      await rendered.dispose();
    }
  });

  test("s sends trimmed prompt text; empty prompt sends nothing but reopens", async () => {
    const harness = await makeHarness(makeState([member("alice")]));
    const rendered = await renderLatest(harness);
    try {
      await rendered.waitForFrame((text) => text.includes("alice"), {
        maxPasses: 200,
      });
      harness.promptImpl = async () => "  hello there  ";
      let showsBefore = harness.shows.length;
      await rendered.mockInput.pressKey("s");
      await waitFor(
        () => rpcInputs(harness, "send").length === 1,
        "send rpc call",
      );
      expect(rpcInputs(harness, "send")[0]).toMatchObject({
        to: "alice",
        message: "hello there",
      });
      await waitFor(
        () => harness.shows.length > showsBefore,
        "dialog reopen after send",
      );

      harness.promptImpl = async () => "   ";
      showsBefore = harness.shows.length;
      await rendered.mockInput.pressKey("s");
      await waitFor(
        () => harness.shows.length > showsBefore,
        "dialog reopen after empty prompt",
      );
      expect(rpcInputs(harness, "send")).toHaveLength(1);
    } finally {
      await rendered.dispose();
    }
  });

  test("d disband maps the cleanup choice to RPC options", async () => {
    const harness = await makeHarness(makeState([member("alice")]));
    harness.selectImpl = async () => "all";
    const rendered = await renderLatest(harness);
    try {
      await rendered.waitForFrame((text) => text.includes("alice"), {
        maxPasses: 200,
      });
      await rendered.mockInput.pressKey("d");
      await waitFor(
        () => rpcInputs(harness, "disband").length === 1,
        "disband rpc call",
      );
      expect(rpcInputs(harness, "disband")[0]).toMatchObject({
        deleteSessions: true,
        removeWorktrees: true,
      });
    } finally {
      await rendered.dispose();
    }
  });

  test("x remove warns when cleanup failed instead of reporting success", async () => {
    const harness = await makeHarness(makeState([member("alice")]));
    harness.selectImpl = async () => "delete";
    harness.removeResult = {
      found: true,
      errors: ["session delete: boom"],
    };
    const rendered = await renderLatest(harness);
    try {
      await rendered.waitForFrame((text) => text.includes("alice"), {
        maxPasses: 200,
      });
      await rendered.mockInput.pressKey("x");
      await waitFor(
        () => harness.toasts.some((t) => t.message.includes("cleanup failed")),
        "remove cleanup warning toast",
      );
      const toast = harness.toasts.find((t) =>
        t.message.includes("cleanup failed"),
      );
      expect(toast?.variant).toBe("warning");
      expect(toast?.message).toContain("session delete: boom");
      expect(harness.toasts.some((t) => t.message === "Removed alice.")).toBe(
        false,
      );
    } finally {
      await rendered.dispose();
    }
  });

  test("d disband reports a kept team when cleanup failed", async () => {
    const harness = await makeHarness(makeState([member("alice")]));
    harness.selectImpl = async () => "all";
    harness.disbandResult = {
      found: true,
      state: harness.state,
      errors: ["worktree remove: dirty"],
    };
    const rendered = await renderLatest(harness);
    try {
      await rendered.waitForFrame((text) => text.includes("alice"), {
        maxPasses: 200,
      });
      await rendered.mockInput.pressKey("d");
      await waitFor(
        () => harness.toasts.some((t) => t.message.includes("did not complete")),
        "disband kept toast",
      );
      const toast = harness.toasts.find((t) =>
        t.message.includes("did not complete"),
      );
      expect(toast?.variant).toBe("error");
      expect(toast?.message).toContain("team kept");
      expect(toast?.message).toContain("worktree remove: dirty");
      expect(
        harness.toasts.some((t) => t.message.startsWith("Team disbanded")),
      ).toBe(false);
    } finally {
      await rendered.dispose();
    }
  });

  test("d disband reports success when the team record is gone", async () => {
    const harness = await makeHarness(makeState([member("alice")]));
    harness.selectImpl = async () => "keep";
    harness.disbandResult = { found: false, errors: [] };
    const rendered = await renderLatest(harness);
    try {
      await rendered.waitForFrame((text) => text.includes("alice"), {
        maxPasses: 200,
      });
      await rendered.mockInput.pressKey("d");
      await waitFor(
        () => harness.toasts.some((t) => t.message === "Team disbanded."),
        "disband success toast",
      );
      const toast = harness.toasts.find(
        (t) => t.message === "Team disbanded.",
      );
      expect(toast?.variant).toBe("success");
    } finally {
      await rendered.dispose();
    }
  });

  test("selection survives a remount without pressing down again", async () => {
    const harness = await makeHarness(
      makeState([member("alice"), member("bob")]),
    );
    let rendered = await renderLatest(harness);
    await rendered.waitForFrame((text) => text.includes("bob"), {
      maxPasses: 200,
    });
    await rendered.mockInput.pressArrow("down");
    await rendered.dispose();

    // Fresh mount from the latest show() factory: preserved selection (bob)
    // must be active immediately — interrupting targets bob, not alice.
    rendered = await renderLatest(harness);
    try {
      await rendered.waitForFrame((text) => text.includes("alice"), {
        maxPasses: 200,
      });
      await rendered.mockInput.pressKey("i");
      await waitFor(
        () => rpcInputs(harness, "interrupt").length === 1,
        "interrupt rpc call after remount",
      );
      expect(rpcInputs(harness, "interrupt")[0]).toMatchObject({ name: "bob" });
    } finally {
      await rendered.dispose();
    }
  });

  test("renders a STALE marker for in-progress tasks whose owner is not running", async () => {
    const harness = await makeHarness(
      makeState(
        [member("alice", "inactive")],
        [
          task("task-1", "Stuck work", {
            status: "in_progress",
            owner: "alice",
            stale: true,
            ownerStatus: "inactive",
            claimedAt: 1_500,
          }),
        ],
      ),
    );
    const rendered = await renderLatest(harness);
    try {
      await rendered.waitForFrame(
        (text) => text.includes("STALE (inactive)"),
        { maxPasses: 200 },
      );
    } finally {
      await rendered.dispose();
    }
  });
});
