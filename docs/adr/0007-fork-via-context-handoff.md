# ADR 0007: No true fork; use optional parent-context handoff

**Status:** Accepted
**Date:** 2026-12-08

## Context

OpenCode's client schema exposes session forks, but the server plugin's `SessionDomain` in `@opencode/plugin@2.4.5` exposes `list, create, get, remove, switchAgent, switchModel, prompt, generate, command, compact, synthetic, interrupt, update, move, context, form` and the experimental `wait`/`instructions`. It does **not** expose `fork`.

A true fork would also complicate team semantics: the fork's parent is the original session, the fork has a copied history, and the plugin would need to distinguish a fork from a fresh child while preserving task ownership and auto-report behavior.

## Decision

Do not fake a true fork in 0.3.0. Offer an explicit **parent-context handoff** instead:

- `team_spawn({ seed_context: true })` reads the parent session's recent user/assistant text, capped at a fixed character budget.
- The excerpt is prepended to the teammate assignment as context, clearly labeled as an excerpt.
- The child remains a fresh session with its own history; it does not inherit tool calls, snapshots, or revert state.
- The option is off by default because the excerpt can be large and may contain sensitive content.

## Rationale

- Uses only the plugin API available in 2.4.5.
- Makes continuity explicit instead of pretending a fresh child is a fork.
- Keeps auto-report and task ownership behavior unchanged.
- The lead can control the character budget and when to pay the prompt cost.

## Consequences

- No exact fork semantics in 0.3.0. A future OpenCode version that exposes `fork` to server plugins should add a real `fork` mode and revisit this ADR.
- The excerpt is text-only and truncated; links, tool results, files, and reasoning are not reproduced.
- Large parent contexts increase teammate prompt cost; the lead should prefer a concise task briefing.
- The excerpt is stored only in the child's prompt, not in plugin storage.

## Alternatives considered

- **Use the client directly from the plugin.** The server plugin context does not expose an uncurated client, and bypassing the typed domain would be brittle.
- **Copy the entire parent context.** Rejected: unbounded cost, sensitive data, and no true fork state.
- **Spawn with no context.** Kept as the default; it is the safest and cheapest option.
