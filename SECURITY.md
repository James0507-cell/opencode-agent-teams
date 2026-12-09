# Security policy

Agent Teams is a coordination layer for OpenCode sessions, not a sandbox.

## Reporting a vulnerability

Do not open a public issue for a suspected vulnerability. Use GitHub's private vulnerability reporting for this repository:

<https://github.com/James0507-cell/opencode-agent-teams/security/advisories/new>

Include the affected version, a minimal reproduction, the impact, and any suggested fix. Redact credentials, prompts, message bodies, and workspace contents.

## Trust model

- The plugin runs inside the OpenCode server with the same OS permissions as OpenCode.
- Teammates are ordinary child sessions. Each one runs under the target agent's permission rules plus the session-scoped rules in effect when the child was created. The plugin adds no grants and passes no per-teammate permissions override.
- `team_spawn` checks the caller's `subagent` permission for the target agent. `team_send`, `team_interrupt`, `team_remove`, `team_disband`, and task mutations check the custom `team` action with coarse resources (`send`, `interrupt`, `remove`, `disband`, `task:create`, `task:update`, `task:delete`). Read-only tools do not prompt.
- OpenCode's base agent policy allows every action, so `team` actions are allowed unless the operator adds explicit `ask` or `deny` rules. Recommended: gate `remove`, `disband`, and `task:delete`.
- RPC/TUI path: the RPC host exposes no caller identity, and `teamID` is the lead session ID, which team summaries broadcast. Production wiring injects the host permission handler into the RPC actions, so configured `team` deny/ask policies gate `interrupt`/`remove`/`disband`/`send` exactly like the model tools (asserted against the lead session). Under the default allow policy that adds no protection: anyone with server RPC access who knows a `teamID` can perform lead actions for that team. Treat server access itself as the authorization boundary for the RPC surface; do not expose the server to untrusted clients.
- `team_remove` preserves the member tombstone and team record; it releases tasks and fails queued mail. `team_disband` deletes the team record. Both can optionally delete child sessions (`delete_session` / `delete_sessions`); without those options, sessions and transcripts remain, and an already-admitted inbox item may still run later.

## Shared workspace

- By default all members share one working directory. `writeScopes` is advisory and is **not** a filesystem lock, sandbox, or security boundary.
- `team_spawn({ worktree: true })` opts a teammate into an isolated Git worktree (separate checkout and branch); that is workload separation, not a security boundary — the child session still runs with the server's OS permissions. There is no merge automation or filesystem lock; branches are recorded on the member but never deleted by the plugin.
- A teammate can read and write any path its agent permissions allow. Review diffs and use disjoint scopes for write-heavy work.

## Data stored

- Plugin storage keeps the roster, task text, task descriptions, and message text as unencrypted JSON.
- The last execution failure message (`lastError`) is stored (up to 500 characters) and shown in `team_list`; provider errors can contain request details, so review before sharing a roster dump.
- Message retention is bounded by `maxMessages`; queued messages are never pruned.
- `team_disband` deletes the team record; child sessions and transcripts are kept unless `delete_sessions: true` is passed.
- The child's last reply is automatically delivered to the lead. Do not put secrets in a teammate's final reply.
- The plugin does not log message bodies, prompts, credentials, or file contents. Logs include session IDs and counts.

## Concurrency

Plugin storage and the per-team mutex are local to one OpenCode server process. Multiple servers on the same project can race on storage. Do not run two servers against the same team expecting coordinated writes.

## Supported versions

Security fixes target the tested OpenCode `2.4.5` / `@opencode/plugin` `2.4.5` combination. See the README and `docs/06-testing-and-validation.md` for the current validation status.
