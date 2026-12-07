# ADR 0001 — Build an OpenCode server plugin, not an MCP server

**Status:** Accepted  
**Date:** 2026-12-08

## Context

We need to create named teammates, prompt them, observe their events, and store team state. Options:

1. OpenCode server plugin.
2. MCP server driving the OpenCode HTTP API.
3. Fork OpenCode.

## Decision

Build a **server plugin** using `@opencode/plugin`.

## Rationale

- The plugin runs inside the server and gets `ctx.session`, `ctx.event`, `ctx.storage`, `ctx.tool`, and `ctx.permission` directly.
- It can create child sessions with `parentID`, which produces native background reporting.
- It does not need a second process, API auth, or a separate lifecycle.
- An MCP server would have to approximate session lifecycle from outside and would add a process boundary.
- A fork would add maintenance burden against a fast-moving V2 API.

## Consequences

- The plugin is exposed to OpenCode plugin API changes; pin and test versions.
- Tool registration is location-wide, so the plugin must gate calls at execution time.
- A future native task-board API in OpenCode could replace part of this plugin.

## Revisit when

- OpenCode exposes a first-class team/roster API.
- The plugin needs capabilities the server plugin API cannot provide.
