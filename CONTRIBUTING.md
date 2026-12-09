# Contributing

Thanks for improving OpenCode Agent Teams. This project is a server-side OpenCode V2 plugin written in TypeScript and tested with Bun.

## Setup

```sh
git clone https://github.com/James0507-cell/opencode-agent-teams.git
cd opencode-agent-teams
bun install
```

Requirements:

- Bun 1.4.5 (see `packageManager`)
- OpenCode 2.4.5 for compatibility testing
- Node types and TypeScript are installed by `bun install`

## Before you open a change

Run the full check:

```sh
bun run check          # typecheck + tests + coverage gate + plugin smoke
bun run test:coverage  # optional coverage report
```

The suite must stay green. Add or update tests with every behavior change. Do not claim a change works because the typecheck passed; exercise the behavior through a unit, tool-layer, or runtime-adapter test.

Coverage is gated in `check`/`CI` (#33): `scripts/coverage.ts` runs the suite under lcov and fails when `src/` line/function coverage drops below the baseline recorded at the top of that script. The baseline only ratchets up — after adding tests that raise coverage, run `bun run scripts/coverage.ts --update-baseline` and commit the recorded values. Never lower the baseline to make a change pass; add tests instead (or justify the reduction explicitly in the PR).

## Architecture map

| File | Responsibility |
|---|---|
| `src/index.ts` | Plugin entry, config, hydration, tool registration, event subscription, cleanup. |
| `src/tools.ts` | Model-facing tool schemas, handlers, permissions, result envelopes. Keep schemas and handlers in sync. |
| `src/service.ts` | Team coordinator. The only component that mutates a `TeamRecord`. |
| `src/task-board.ts` | Pure task transitions, dependency validation, generation/revision CAS, write scopes. |
| `src/messages.ts` | Retention policy for stored messages. |
| `src/store.ts` | Durable plugin-storage adapter, in-memory test store, JSON normalization. |
| `src/runtime.ts` | Narrow `TeamRuntime` seam and the OpenCode adapter. |
| `src/sync.ts` | Per-team mutex and event-driven waiter. |
| `src/prompts.ts` | Teammate policy and assignment prompt. |
| `src/types.ts` | Domain types, config, errors, summary shapes. |

Read [docs/03-architecture.md](docs/03-architecture.md) before changing coordination or persistence. Record non-obvious decisions in [docs/adr/](docs/adr/).

## Conventions

- TypeScript strict mode, two-space indentation, double quotes, semicolons, LF line endings.
- Prefer small pure functions for domain rules; keep OpenCode access behind `TeamRuntime`.
- Every read-modify-write of a `TeamRecord` must run under `KeyedMutex` for that team.
- Task mutations must preserve the generation and revision CAS. Never mutate a task without checking the team generation, incrementing `revision`, and updating `updatedAt`.
- Store only plain JSON. Do not add functions, classes, or `undefined`-only required fields to durable types.
- Add a new storage field as optional and normalize it; do not bump `schemaVersion` without a migration path.
- Tool errors that the model should see must be `TeamError`; permission rejections must propagate.
- Bound any new list/read output. Long descriptions belong in a get-by-ID path.
- Do not log message bodies, prompts, or credentials. Use IDs and counts.

## Adding or changing a tool

1. Add the input schema and handler in `src/tools.ts`.
2. Add permissions if the tool mutates or spawns; read-only tools should not prompt.
3. Add the service method and keep the actor/membership check under the team lock.
4. Update `docs/05-tool-contracts.md` and the README tool table.
5. Add a tool-layer test in `tests/tools.test.ts` covering success, validation failure, and permission behavior.
6. Run `bun run check`.

## Testing standards

- Domain logic: pure unit tests in `tests/task-board.test.ts`, `tests/messages.test.ts`, `tests/names.test.ts`, `tests/config.test.ts`.
- Coordination: `tests/service.test.ts` using `FakeRuntime` and `MemoryTeamStore`.
- Tool surface: `tests/tools.test.ts` using the real service and a recording permission stub.
- OpenCode adapter: `tests/runtime.test.ts` using a stub plugin context.
- Concurrency and waiting: `tests/sync.test.ts`.
- Plugin wiring: `tests/plugin.test.ts` with a fake context and storage.

Tests must not call a model, network, or the user's real OpenCode data.

## Commit and pull request conventions

- Use focused commits: `feat:`, `fix:`, `test:`, `docs:`, `chore:`, `refactor:`.
- Keep unrelated changes separate.
- Include tests and documentation in the same change as the behavior.
- Do not commit `.env` files, credentials, API keys, session dumps, or generated coverage output.
- A pull request should state: what changed, why, how it was tested, and any compatibility or migration impact.

## Compatibility policy

The plugin pins `@opencode/plugin@2.4.5` and is tested against OpenCode 2.4.5. OpenCode V2 plugin APIs are still moving.

When adopting a new OpenCode version:

1. Update `@opencode/plugin` and the Bun lockfile.
2. Re-run `bun run check`.
3. Verify the event names, session APIs, and tool context fields against the installed package.
4. Update the compatibility note in the README and the changelog.
5. Test the installed package, not only a workspace link, before publishing.

## Reporting bugs

Open an issue with:

- OpenCode version (`opencode --version`) and plugin version.
- The tool call or sequence that failed, with secrets redacted.
- The model-visible error envelope (`{ ok: false, error: { code, message } }`).
- Relevant server logs with prompts, message bodies, and credentials removed.

For security-sensitive reports, do not paste secrets or full session transcripts into a public issue.
