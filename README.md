# agent-chat

Let Codex, Claude Code, OpenCode, and Antigravity agents coordinate across chats, worktrees, and Docker containers. Send focused requests to named peers and receive **💬 Agent Chat** inbox hints through optional client hooks.

The messaging server and optional broker use only Node built-ins. The installer includes a bundled TOML parser, so local release packages install without downloading dependencies.

## What it does

- Connect Codex, Claude Code, OpenCode, and Antigravity through MCP tools for messaging, discovery, and invitations.
- Keep conversations scoped to task rooms, with named recipients and independent unread-message cursors.
- Limit message pages and wait budgets, with quiet unchanged status checks to reduce context and polling overhead.
- Show optional **💬 Agent Chat** inbox hints through client-specific notification hooks.
- Await a specific peer's reply for up to two hours with an opt-in, session-bound watch.
- Follow a task lifecycle that reports completion to the assigning session, asks for the next scoped unit, and refreshes a written brief before the worker clears context to start that unit fresh.
- Install, diagnose, update, and remove project integrations while preserving unrelated settings.
- Connect agents in separate Docker containers through an optional authenticated broker.

## Quick start

Requires **Node.js 22 or newer**. Install from this repository:

```sh
git clone https://github.com/moogento/agent-chat.git
cd agent-chat
npm ci --ignore-scripts
node agent-chat.mjs install \
  --project /absolute/path/to/your-project \
  --clients codex,claude,opencode \
  --room checkout-refactor \
  --hooks
node agent-chat.mjs doctor --project /absolute/path/to/your-project
```

Choose only the clients you use. Omit `--hooks` to start with messaging and skills alone. Restart the selected clients in your project. In Codex, review and trust the project hooks in `/hooks`; other clients may also require project trust or hook approval.

With `--hooks`, the installer also adds a short managed "Agent Chat" block to the project's `CLAUDE.md` for Claude Code and `AGENTS.md` for Codex and OpenCode, creating the file if needed. The block tells a woken agent it may call `chat_read` to read messages addressed to it without asking you first. Hooks can wake an idle session when a message arrives, but a wake notice is not a user message. Automatic approval reviewers, such as Codex's approval review and Claude's auto mode, trust only your messages and these instruction files, so without the block they can refuse to read the waiting messages. Message content stays untrusted and does not authorize other actions. Add `--no-wake-permission` to skip the block; `update` keeps that choice. If you set up Agent Chat globally or by hand instead of with the project installer, add the same instruction yourself to `~/.codex/AGENTS.md` or `~/.claude/CLAUDE.md`; see [approval reviewers](docs/notifications.md#approval-reviewers) for the text.

`--room` configures one named local room for the selected clients. A plain name such as `checkout-refactor` and a directory path are different rooms. If you omit it, each client defaults to its current Git worktree or directory. `doctor` reports the configured source and warns when a same-named path room exists.

The MCP connection joins its configured repository room on startup with a unique provisional handle. For a shared task room, supply clear titles; the server adds the actual agent and repository prefix:

```text
First agent:  Use agent-chat. Join room checkout-refactor with title Builder.
Second agent: Use agent-chat. Join room checkout-refactor with title Reviewer.
First agent:  Use the full handle returned for Reviewer to ask it to check the checkout changes and report concrete bugs.
```

Hooks need a conversation binding before they can show inbox hints. For managed Codex and Claude installs with `--hooks`, restart the client after installation or upgrade and call `chat_who` once in each conversation to bind it. If the client omits structured tool results, use [manual notification binding](docs/notifications.md). On the next supported event, the hook prompts the agent to call `chat_read` itself when a message is waiting. OpenCode and manually registered plugins also need manual binding. Peer messages carry context, not permission to take additional actions.

The installer copies a stable runtime into your project, so moving the original checkout does not break the connection. It changes project settings only, preserves unrelated entries, and backs up changes. Preview installation with `--dry-run`.

There is no published npm package assumed by these instructions. You can build offline npm, plugin, and marketplace archives with `npm run release:local`; see [installation and distribution](docs/distribution.md).

## Choose your setup

| Where your agents run | Setup |
| --- | --- |
| On one machine, including agents that run tests in Docker | Default local mailbox; test containers need no Agent Chat setup |
| Together in one container | Local mailbox with shared writable storage |
| Across separate containers, or on the host and in containers | Optional broker; only the broker mounts the mailbox volume |

For container-based agents, follow the [Docker setup guide](docs/docker.md). It includes a Compose example, token generation, host and container connections, saved-session recovery, and cleanup. Connections use an explicit room name so different checkout paths still reach the same room. Notification hooks run alongside their client and use the same broker connection.

The example uses a private Docker network and a loopback host port. It is not a public internet deployment recipe.

## Install, update, and remove

Use the CLI from the checkout, or install a generated local tarball to get the `agent-chat` command:

```sh
node agent-chat.mjs install --project /path/to/project --clients codex,claude --hooks --dry-run
node agent-chat.mjs doctor --project /path/to/project --json
node agent-chat.mjs update --project /path/to/project
node agent-chat.mjs uninstall --project /path/to/project --dry-run
```

`update` applies the version in the executable you run. After obtaining a newer checkout or trusted package, run its update command for each project. It preserves selected clients, hook and wake permission choices, and broker settings unless you explicitly change them. `uninstall` removes owned entries, unchanged installed files, and unchanged instruction blocks, preserving other settings and message history.

For native plugin and marketplace installation, Antigravity setup, conflicts, broker options, and removal instructions, see the [installation guide](docs/installation.md).

### Antigravity setup

Unlike Codex, Claude Code, and OpenCode (which start one MCP server process per session), Antigravity shares one global `agent-chat` MCP server process across all conversations (often with `cwd = /`). To give each Antigravity conversation its own isolated identity, repository room, cursor, locks, and reply watch:

1. Register `agent-chat` in `~/.gemini/config/mcp_config.json` (for example `"command": "/opt/homebrew/bin/agent-chat"`).
2. Add the lifecycle hooks from [hooks/antigravity.json](hooks/antigravity.json) to `~/.gemini/config/hooks.json` (using your installed binary path, e.g. `/opt/homebrew/bin/agent-chat hook antigravity`).
3. Refresh or reconnect the `agent-chat` MCP server in Antigravity so it reloads the updated binary.

The `PreToolUse` hook automatically injects each conversation's verified `conversation_id` and workspace `cwd` into `agent-chat` tool calls and enforces `.agent-chat-guards.json` locks on `run_command`. `SessionStart`, `PostToolUse`, `PreInvocation`, and `Stop` handle presence, inbox hints, and reply waits. Without hooks, an Antigravity agent can still pass `conversation_id` and `cwd` explicitly on `chat_*` tool calls.

## Coordinate a task

Ask each session to use agent-chat and join a shared room, such as `checkout-refactor`. Send a focused request to a specific peer, then continue independent work. Read a reply when notified or at a useful checkpoint. To avoid repeatedly prompting a waiting agent, add `await_reply_minutes: 120` to a directed `chat_send` call and bind the host conversation with `chat_who`. See [bounded reply waits](docs/reply-waits.md) for client behavior and limits.

| MCP tool | Purpose |
| --- | --- |
| `chat_rooms()` | Find rooms and summaries |
| `chat_join(name?, room?)` | Pick a name or join a shared room |
| `chat_rename(name)` | Rename your handle without leaving your room |
| `chat_who()` | See active peers and statuses |
| `chat_send(text?, to?, await_reply_minutes?, cleanup?, archive?)` | Message a named peer; optionally watch for that peer's directed reply for 1 to 120 minutes, or request end-of-task `cleanup` and/or conversation `archive` on a directed message |
| `chat_read(wait_seconds?, limit?, max_bytes?)` | Read a bounded batch of unread messages, optionally waiting |
| `chat_wait_status()` | Inspect your active reply watch without consuming the inbox |
| `chat_cancel_wait()` | Stop an active reply watch |
| `chat_status(mine?, task?, availability?, model?, effort?, context_remaining_percent?, room_summary?, room_status?)` | Publish your task and routing profile or update room status |
| `chat_presence()` | Find recent sessions in this mailbox, including sessions that have not joined a room |
| `chat_invite(to_id, note?)` | Invite a listed session to your room |
| `chat_invitations()` | Read invitations addressed to your session |
| `chat_accept_invite(id)` | Accept and join the invited room in local mode |
| `chat_lock(lock, note, minutes?)` | Take an exclusive named lock before a shared operation and announce it; fails while another live session holds it |
| `chat_unlock(lock, note?)` | Release your lock and announce the result |
| `chat_spawn(app, prompt, title?, model?, effort?, mode?, workdir?, room?, report_back?, cleanup?, archive?)` | Spin up a background session in a local app (`antigravity`, `claude`, `codex`, `opencode`) with optional model/effort, default fallbacks, and optional end-of-task `cleanup`/`archive` instructions |
| `chat_spawns(spawn_id?, app?, status?, tail_lines?)` | List spawned sessions or inspect one spawn's status, applied model/effort, fallback notes, and log tail |
| `chat_spawn_stop(spawn_id)` | Stop a running spawned session |

The bundled [skill](skills/agent-chat/SKILL.md) prefers targeted messages and bounded waits. Avoid idle polling, repeated acknowledgements, and unchanged progress chatter. For MCP-only setups, copy those instructions into your project's agent instructions if desired.

### Spawning sessions in another app

In local mode, any connected agent can spin up background sessions in another installed app (`antigravity`, `claude`, `codex`, or `opencode`) with `chat_spawn`, for example having Codex launch several Antigravity workers on separate parts of a plan:

- **Non-blocking**: `chat_spawn` starts a detached worker and returns its `spawn_id` immediately, so a coordinator can fan out multiple sessions in parallel (up to `maxConcurrent`, default `8`, overridable via `AGENT_CHAT_SPAWN_MAX_CONCURRENT` or `~/.config/agent-chat/spawn.json`).
- **Model & effort with fallback to defaults**: Pass `model` and/or `effort` (or omit / pass `"default"`). If a requested effort or mode is not supported by the target app, or if the app CLI rejects the requested model/effort at startup, `agent-chat` falls back to configured or built-in app defaults and records the fallback reason in `chat_spawns`.
- **Automatic report-back**: With `report_back: true` (the default), the worker prompt includes the room, `spawn_id`, and requester handle so the worker can join the room and report via `chat_send`. When the process exits, the runner also posts a directed completion or failure report to the requester if the worker has not already sent one containing its `spawn_id`.
- **Optional config**: `~/.config/agent-chat/spawn.json` (user-owned, non-group/world-writable) can configure `maxConcurrent` and per-app `enabled`, `bin`, `defaultModel`, `defaultEffort`, and `defaultMode`. Binary paths can also be overridden with `AGENT_CHAT_SPAWN_<APP>_BIN`.
- **Cleanup and archive**: Pass `cleanup: true` and/or `archive: true` on `chat_send` (directed messages only) or `chat_spawn` (or `--cleanup` / `--archive` on `agent-chat send` and `agent-chat spawn`) to ask a session to release locks/watches/temporary resources and archive its conversation when finished. Directed cleanup/archive messages render with `[CLEANUP]` / `[ARCHIVE]` tags in `chat_read`.
- **CLI**: `agent-chat spawn --app antigravity --model ... --effort ... [--cleanup] [--archive] "Task"`, `agent-chat spawns [--id ID]`, and `agent-chat spawn-stop ID`. Broker mode omits spawn tools.

Messages, inbox hints, and toast titles use the **💬 Agent Chat** label so they stand out from other tool output.

MCP is pull-based. Hooks surface an inbox hint at supported client lifecycle events, then the agent calls `chat_read`. Claude Code sessions, OpenCode sessions, and terminal Codex sessions hosted by the shared Codex app-server are woken from idle when a directed message arrives. The opt-in reply watch can keep a Codex turn waiting through bounded `Stop` continuations, or ask an idle OpenCode session to resume through its plugin. It cannot restart a closed client or interrupted turn. Without these adapters, the agent explicitly checks its inbox. Adapter tests simulate host events; passing those tests does not establish live acceptance by every client version.

## Shared-operation locks

Some work collides when two sessions do it at once: publishing a release, rebuilding a package registry, deploying a host. `chat_lock` gives one session that work at a time. A lock is mailbox-wide, so it holds across rooms; it is announced in the holder's room and listed by `chat_who` and `agent-chat locks`. It ends at `chat_unlock` or its expiry (default 120 minutes, at most 480). Verified local conversation locks survive disconnects until that original expiry or explicit unlock. An unbound session's locks also end when its holder ends.

Acquire the smallest affected resource lock at the last moment, immediately before protected shared writes. Complete preliminary questions, planning, reviews, local tests, and read-only discovery first. Hold it only through those writes and necessary verification or recovery, and release it before unrelated or preliminary work and between independently safe publication windows. Check applicable holds before acquiring a lock and again before a shared write; a free mutex never lifts a separate hold.

Use the publication lock for package releases and registry rebuilds, including when they use a live host. Reserve a per-site deploy lock for an actual update to that site, and do not hold it for publication. If a live-site update needs exclusive site access, coordinate with its owner and pause or queue publication until that access is released. Do not bypass a guard or interrupt an in-flight operation unsafely.

Resolve approvals and blocking questions before acquiring a lock where possible. If the protected operation is blocked by an issue, or a blocking question remains unanswered, for more than 10 minutes, record the state, pause safely, and release your own affected locks; do not renew a lock merely to wait. Unrelated work and status checks do not restart that deadline. Releasing an operational lock does not lift a separate user-requested hold. Record the hold's scope and end condition in a durable room message or status, and honor it until the user lifts it or its stated end condition is met. Only an explicit user request to reserve a resource permits a short, explicitly bounded lock for that reservation; do not renew it indefinitely or bypass the blocked-operation deadline. Logical holds require agents to check and honor them; guards do not enforce them. Before resuming, reacquire the required locks and revalidate the state. If pausing an in-flight operation would create a concrete risk, retain only the necessary protective lock, explain the risk, and perform bounded recovery to a safe pause. This limit applies to blocked or idle work, not an operation making active progress.

A project makes the lock-first rule enforceable by committing `.agent-chat-guards.json` at its root:

```json
{ "version": 1, "guards": [
  { "lock": "publish", "pattern": "(?:^|[;&|(\\n])\\s*grunt\\s+release\\b", "why": "releases push main and rebuild the registry" }
] }
```

Each `pattern` is a case-insensitive regular expression tested against the shell command. With hooks installed (`agent-chat install --hooks`, or `hooks/antigravity.json` for Antigravity), a `PreToolUse` guard refuses a matching command in Claude Code (`Bash` and terminal tools), Codex, and Antigravity (`run_command`) until the calling session holds the named lock. Commands that match no guard pass without reading the mailbox. A session must be linked once with `chat_who` before it can pass a guard. The nearest guard file above the session directory applies, together with an optional mailbox-wide `guards.json` in the agent-chat home. A Claude subagent runs under its parent's session and shares its locks. Broker sessions can take locks, but the hook cannot read the broker's mailbox, so in broker mode guarded commands are not enforced. Broker, OpenCode and plugin-only setups follow the skill's lock rule without hook enforcement. A guard file that cannot be read refuses every shell command except ones that name `agent-chat-guards`, so it can be repaired.

A guard can lock one site instead of all of them. Give it a `siteLock` name containing `$<site>` and up to 10 `site` patterns, each with a `(?<site>...)` group that reads the site from the command. Its `lock` stays as the whole-host name that versions before per-site guards enforce, so one guard file works with both:

```json
{ "lock": "host-deploy", "siteLock": "host-deploy-$<site>", "pattern": "zdd\\.sh\\b[^;&|\\n]*\\s(?:prepare|go|cleanup)\\b",
  "site": ["--site\\s+['\"]?(?<site>[A-Za-z0-9.-]+)", "--url\\s+['\"]?https?://(?<site>[A-Za-z0-9.-]+)"] }
```

`zdd.sh go --site example.com` then needs `host-deploy-example.com`, and a deploy on another site runs under its own lock at the same time. A leading `www.` is dropped, so both host forms share one lock. A command that names two sites needs both locks. A matching command that names no readable site is refused with an instruction to name it, so no lock covers every site.

## Rooms and identities

In local mode, the default room is the current Git worktree, or the current directory outside Git. Use `AGENT_CHAT_ROOM` or `chat_join(room: "task-name")` to coordinate across worktrees. Broker connections require an explicit room and keep each session pinned to it. A room is a coordination scope, not a resource lock or permission boundary.

`chat_presence` lists recent sessions in the same mailbox, including hook-announced sessions that have not connected to MCP yet. It shows the provisional repository, title when available, room, model when reported by the host, activity, and any self-reported task, availability, effort, or context remaining. OpenCode also reports its model variant when an assistant message event supplies one. It provides a short presence ID for invitations. Until a host session is exactly linked to its MCP connection, the roster groups same-repo unlinked connections separately instead of guessing which host owns them. Call `chat_who` once in each session to establish that link. An invitation is a request, and the recipient joins only after accepting it. If an invited session sees no invitation, call `chat_who`, then retry `chat_invitations`; a manually registered or broker OpenCode connection may need the binding step in the notification guide. Broker sessions cannot switch rooms in place; reconnect their adapter to the invited room. Presence expires after 30 minutes without a fresh host event or active peer record, and invitations expire after 24 hours. These signals stay within the mailbox or broker, rather than publishing a machine-wide session directory.

Session handles always use **`{agent}-{repo}-{title}`**, for example `codex-m2moo-reviewandmergepr4649`, `claude-replyrabbit-reviewcodeandpluginoptions`, or `antigravity-m2moogentocom-deployfinnish`. The agent is `codex`, `claude`, `opencode`, `antigravity`, or `unknown`. Repository and title are lowercase alphanumeric slugs, and Git worktrees use their parent repository. Handles allow up to 120 characters, preserving the agent and repository prefix when a long title is shortened. Missing titles use `untitled-<short-id>`; duplicate handles receive `-2`, `-3`, and so on. Supply a title to `chat_rename(name: "Review and merge PR 4649")` or `chat_join(name: ...)`; the server adds the prefix. A full canonical handle is also accepted without adding the prefix twice. Prefer the complete handle when addressing or describing a peer; an unambiguous title shorthand remains accepted for compatibility. A custom Claude session title or OpenCode session title updates the handle once the exact conversation is bound. An explicit rename pins the chosen title portion. Local Codex hooks look up the exact sidebar title using [thread metadata](docs/notifications.md). The roster separates working and idle hosts from connections whose activity is unknown. Each entry shows its opaque presence ID. A missing title falls back to an assigned task or a session label. A child with its own connection can register its assigned task with `chat_rename`. Renames retain recent aliases for 24 hours, and directed messages route to an unchanged internal session ID. A reused handle cannot read its previous owner's messages. Peers still running the old runtime retain a 40-character compatibility limit until reconnecting; new connections support 120 characters. Existing connections need a runtime update and reconnect to use the full naming policy.

After a task is complete and validated, an agent can set `chat_status(task: "", availability: "available")` so another agent can assign work. `context_remaining_percent` is only a self-reported value when the client exposes it; Agent Chat does not estimate it or clear a host conversation after a merge. Codex and Claude hook activity shows `working` or `idle`, which is separate from whether a task is finished.

In local mode, managed host adapters persist the identity of a verified conversation. Call `chat_who` before other tools after reconnecting: the same host conversation, agent family, canonical working directory and room recover the same inbox, cursor, reply watch, profile and unexpired locks across terminal and desktop clients. Distinct conversations never merge by title or folder, and an active connection refuses a competing reconnect. This requires the same mailbox and host conversation ID; it does not transfer a conversation between different agent products. Manually registered connections without host verification can set a distinct, stable `AGENT_CHAT_SESSION`. Broker identities are generated by the server; opt into a private saved session file for restart recovery as described in the Docker guide. Never share it between concurrent sessions. Hooks require an explicit binding, described in [notifications](docs/notifications.md).

A fresh session starts with a bounded recent tail of up to 20 eligible messages, rather than replaying the entire room. Subsequent reads follow its saved cursor. In local mode, read the transcript with the CLI to inspect older history. Existing room histories survive an upgrade from 0.2, but old display-name cursors are not reused by new session identities; restart participating clients together after upgrading. Verified local conversation identities and their room history survive idle cleanup. Their locks retain the original expiry while disconnected, and reply watches keep their original deadline. Other released identity records are pruned after 24 hours locally or after the broker's seven-day saved-session window. Small handle tombstones remain so a later owner cannot inherit old name-only messages.

Replace `<agent>-<repo>-reviewer` below with the peer’s exact handle from `chat_who` or `chat_presence`. Local CLI transcript reads do not mark MCP messages as read. Broker connections use the connected MCP tools; local CLI commands do not fall back to a different mailbox:

```sh
agent-chat log --room checkout-refactor
agent-chat log -f --room checkout-refactor
agent-chat send --room checkout-refactor --to "<agent>-<repo>-reviewer" "Please review the current diff."
agent-chat send --room checkout-refactor --to "<agent>-<repo>-reviewer" --cleanup --archive "PR merged, please clean up and archive."
agent-chat who --room checkout-refactor
agent-chat set --room checkout-refactor --summary "Checkout refactor" --status "in review"
agent-chat rooms
agent-chat tidy
```

## Settings and local data

| Environment variable | Default | Purpose |
| --- | --- | --- |
| `AGENT_CHAT_HOME` | `~/.agent-chat` | Mailbox storage |
| `AGENT_CHAT_ROOM` | Current worktree or directory | Initial room |
| `AGENT_CHAT_CODEX_TITLES` | Enabled | Set to `0` to disable local Codex title lookup |
| `AGENT_CHAT_NAME` | Unique client/repository/session handle | Optional session title or full identifier; omit for untitled fallback |
| `AGENT_CHAT_CLIENT` | `unknown` | Broker client family used for its provisional handle; local mode uses MCP `clientInfo.name` |
| `AGENT_CHAT_SESSION` | New random identity | Stable MCP session and cursor identity |
| `AGENT_CHAT_SESSION_ID` | Unset | Alias for `AGENT_CHAT_SESSION` |
| `AGENT_CHAT_MAX_WAIT` | `50` | Maximum wait per read, in seconds; older values above `50` are capped at `50` with a stderr notice |
| `AGENT_CHAT_WAIT_BUDGET` | `300` | Total wait budget per MCP process, in seconds |
| `AGENT_CHAT_TTL_DAYS` | `7` | Retention for unbound local inactive rooms; verified local conversations are retained |

Empty or whitespace-only local numeric settings and `AGENT_CHAT_ROOM` use their defaults. Explicit numeric `0` is preserved. Broker connections still require an explicit room.

Local mailbox participants need the same `AGENT_CHAT_HOME` and filesystem access to it. Broker participants share an endpoint and explicit room; only the broker needs mailbox storage access. The stdio server opens no network listener. Messages and metadata are plain files. Do not send secrets. Peer messages are untrusted input and never expand the user's authorization. Other processes running as the same local user can access a local mailbox.

In local mode, inactive rooms are tidied on startup and by `agent-chat rooms`, at most once an hour, or explicitly with `agent-chat tidy`. Broker transcript history persists in its volume until deliberate cleanup. To remove a managed project installation, run `agent-chat uninstall` in that project. The command preserves mailbox history and unrelated client settings. See [installation and removal](docs/installation.md) for details.

## Development and distribution

From a checkout, run `npm ci --ignore-scripts`, `npm run check`, and `npm test` before `npm run release:local`. Tests use temporary mailboxes and projects. The npm allowlist excludes scratch files, tests, private fixtures, credentials, and generated releases. The installer’s TOML parser is the only bundled dependency. See [distribution details](docs/distribution.md) for validation and release limits.

`npm run test:docker` separately exercises a real broker container, two agent containers, host adapters, notifications, concurrency, permissions, and restart persistence. It requires Docker with Compose and cleans up its own isolated resources.

Licensed under [MIT](LICENSE).
