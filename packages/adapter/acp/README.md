# @anureo/adapter-acp

Adapter connecting the Anureo SDK to agents implementing the [Agent Client Protocol](https://agentclientprotocol.com) (ACP), using the official `@agentclientprotocol/sdk` 1.4.0. ACP is an editor↔agent protocol; this adapter brings any standard ACP agent behind the AHP session model — the interoperability proof that AHP is a host-side semantic layer, not a competing agent protocol.

> Part of the [Anureo SDK workspace](../../../README.md). Install with `npm install @anureo/adapter-acp`.

## Usage

This shows the revised workspace API, not the published 0.2.0 API. Root migration and local
validation are complete.

```typescript
import { createClient } from '@anureo/sdk'
import { createAcpAdapter } from '@anureo/adapter-acp'

const client = await createClient({
  adapter: createAcpAdapter({
    command: 'my-acp-agent',        // spawn over stdio; or use connect() below
    args: ['--stdio'],
    cwd: '/workspace',
  }),
  identity: { adapterId: 'acp', runtimeConfigId: 'local' },
})
// Use client.sessions.create(...) and session.submit(...); dispose in finally.

// Remote or custom transports inject an official v1 message stream:
// createAcpAdapter({ connect: () => openMyStream() })
```

## How capabilities are mapped

ACP's core protocol covers sessions, turns, messages, and permission requests. AHP-only features are opt-in through an extension object in the agent's `initialize` response (`_meta.ahp`, version 1):

- **Optional methods** — `fork`, `revert`, `steer`, `history`, `goalSet`, `goalClear`, `compact`, `review`, each declaring its private `_…` method name, plus fork boundaries and revert scopes where applicable
- **Provider-neutral goal control** — independent of `_meta.ahp`. An `initialize` response carrying `_meta.goal` (top level, or `agentCapabilities._meta.goal`) with `version: 1`, a private `controlMethod` and `actions` advertises `goal.actions` for the `set` and `clear` actions AHP can express (pause/resume/edit are ignored). `goal/set` sends `{ sessionId, action: 'set', objective, tokenBudget? }` and `goal/clear` sends `{ sessionId, action: 'clear' }` to that method, which answers `{ goal }`; `goal/set` requires a string `objective`. The peer's `session_info_update._meta.goal` snapshots (also republished on `session/load`; `null` clears) update the session goal and publish `session/state`. Snapshots map to AHP as `status: 'cleared'` when the neutral status is `complete` and `'active'` otherwise, with the snapshot kept in `goal`. A goal method served through `_meta.ahp.methods.goalSet`/`goalClear` takes precedence for that action.
- **Client requests** — `userInput` (`_ahp/user_input`) and `dynamicTool` (`_ahp/dynamic_tool`) interactions
- **Features** — nested subagent events and custom instructions

Agents that do not advertise the extension still work: the adapter publishes only the standard ACP baseline (session-scoped interrupt, approval interactions, text/image/file input). fs and terminal capabilities are announced **only** when the host injects the corresponding ports — connecting an adapter never grants filesystem or terminal permission by itself.

Session snapshots loaded via ACP `session/load` have no turn boundaries; they are handed to the host through `onLoadSnapshot` instead of being replayed as realtime events.

Configuration patches apply one field at a time. Each confirmed field updates
the session state immediately. If a later field fails, `CONFIG_PARTIAL` reports
`details.appliedKeys`, `details.failedKey` and the underlying `details.cause.code`;
confirmed changes remain applied. `outcomeUnknown` describes uncertainty about
the failed field and requires recovery when true.

## Options

| Option | Purpose |
|---|---|
| `command`, `args`, `cwd`, `env` | Spawn the agent binary and speak nd-JSON over stdio |
| `connect` | Provide an official `acp.Stream` factory for remote transports or deterministic wire tests |
| `fs` (`AcpFileSystemPort`) | Host-implemented read/write text-file callbacks |
| `terminal` (`AcpTerminalPort`) | Host-implemented terminal lifecycle callbacks |
| `requestTimeoutMs` | Timeout in milliseconds for ACP requests other than `session/prompt` (default 30,000; DSH preset 120,000) |
| `maxFrameBytes` | Maximum bytes per incoming or outgoing stdio line (default 8 MiB; oversized frames fail with `BACKPRESSURE_EXCEEDED`) |
| `onLoadSnapshot` | Receive `session/load` snapshot updates separately from the realtime event stream |
| `stderrTailLines`, `onStderr` | Set the retained stderr line limit (default 200) and receive redacted lines; `0` disables capture and callbacks |
| `authenticate` | Opt in to ACP `authenticate` after `initialize` (`methodId`, `methods` allowlist, `meta`, `hint`). Omitted means the adapter never authenticates; see [Driving Grok Build](#driving-grok-build) |
| `sessionMeta` | Vendor `_meta` merged into `session/new`, `session/load` and `session/resume`; adapter-owned `ahp` entries win on conflict |
| `autoRespondPermission` | Answer `session/request_permission` without an AHP interaction; undecided or unoffered kinds fall back to the human path |

ACP JSON-RPC error codes map to typed SDK errors (`-32601` → `CAPABILITY_UNSUPPORTED`, `-32602` → `INVALID_PARAMS`, `-32000` → `AUTH_REQUIRED`, `-32002` → `RESOURCE_NOT_FOUND`); a dropped connection surfaces as `ACP_CONNECTION_CLOSED` with `outcomeUnknown`, never as a silent success.

For spawned agents, stderr is never forwarded raw: the adapter redacts `sk-…`, bearer tokens, `key=value` secrets, and URL credentials. `stderrTailLines` controls the retained line limit (default 200; `0` disables capture and `onStderr` callbacks). The retained tail is also limited to 32,768 UTF-16 code units, counting each redacted line's length plus one for a separator, so fewer lines may be retained. The adapter attaches that tail to startup and disconnect failures as `details.diagnostics.stderrTail`.

`session/prompt` stop reasons map explicitly: `end_turn` and `cancelled` keep their existing meaning, `max_tokens` / `max_turn_requests` complete the turn with an `ACP_STOP_MAX_TOKENS` / `ACP_STOP_MAX_TURN_REQUESTS` notice, `refusal` fails it, and any unclassified reason fails closed with `ACP_STOP_UNKNOWN`. A backend that stops for an unknown reason is never reported as clean success.

Automatic approval decisions emit an `ACP_PERMISSION_AUTO_ANSWERED` notice carrying only the tool-call id and chosen option; the request's raw input never reaches the notice. Policies never fabricate an option id: when the agent does not offer the requested kind, the request falls back to `interaction/requested`.

## Driving DeepSeek Harness

`createDshAcpAdapter()` presets the one-liner for `dsh --profile acp` (DSH 0.2.2+, Node.js ≥ 24.9):

```typescript
import { createClient } from '@anureo/sdk'
import { createDshAcpAdapter } from '@anureo/adapter-acp'

const client = await createClient({
  adapter: createDshAcpAdapter({ cwd: workspace, autoApprove: true }),
  identity: { adapterId: 'dsh-acp', runtimeConfigId: 'local' },
})
const session = await client.sessions.create({ cwd: workspace, model: 'deepseek-v4-flash' })
```

DSH advertises the standard ACP v1 baseline only — no `_ahp` extension, no modes, `embeddedContext: false` — so `fork`, `revert`, `steer`, `history`, `goal`, `compact`, `review` and `file` prompt blocks stay unavailable, and `permissionMode` must not be passed. Model values resolve against the advertised `provider/model` enum, so a bare `deepseek-v4-flash` becomes `deepseek-official/deepseek-v4-flash` before it reaches the backend. Auto-approval is opt-in because DSH offers only `allow_once` / `reject_once`; the policy is the only way to run unattended.

## Driving Grok Build

`createGrokBuildAcpAdapter()` presets `grok --no-auto-update agent --no-leader stdio` for xAI's Grok Build agent (Grok Build must be on `PATH`; credentials come from `grok login` or `XAI_API_KEY`):

```typescript
import { createClient } from '@anureo/sdk'
import { createGrokBuildAcpAdapter } from '@anureo/adapter-acp'

const adapter = createGrokBuildAcpAdapter({ cwd: workspace, autoApprove: true })
const client = await createClient({
  adapter,
  identity: { adapterId: 'grok-build', runtimeConfigId: 'local' },
})
const session = await client.sessions.create({ cwd: workspace })
```

Grok advertises `authMethods` and refuses `session/new` until the client authenticates. The preset opts in to `authenticate` with `_meta: { headless: true }` and picks the first advertised method among `xai.api_key` and `cached_token`; pin one with `authMethodId`. The advertised set depends on the build and the environment: a Grok 2.0.15 unified build with no credentials advertised only the interactive `grok.com` method, whose `authenticate` blocks waiting for a browser sign-in. The preset never calls it, so client initialization fails fast with `AUTH_REQUIRED`. It never starts a login flow, never reads Grok's credential files, and never falls back to a second method: a rejection fails client initialization with `AUTH_REQUIRED` and a hint to run `grok login` or set `XAI_API_KEY`. A session token saved by `grok login` takes precedence over `XAI_API_KEY` inside Grok itself.

| Option | Purpose |
|---|---|
| `command` | Executable, default `grok` |
| `grokHome` | Child `GROK_HOME` for credentials, sessions and config; an explicit `env.GROK_HOME` wins |
| `authMethodId` | Pin one advertised authentication method |
| `nativeStructuredOutput` | Enable Grok's native JSON Schema output for a schema-capable endpoint. Defaults to the MCP output bridge. |
| `autoApprove` | Client-side allow-once policy with `ACP_PERMISSION_AUTO_ANSWERED` audit notices; default off |
| `alwaysApprove` | Starts the agent with `--always-approve`; Grok skips approval itself and the adapter sees no requests, so there is no audit notice. Grok deny rules and hooks still apply; default off |
| `agentArgs` | Extra agent flags inserted before `stdio` |
| `rules`, `systemPromptOverride`, `agentProfile`, `pluginDirs` | Sent as `session/new` `_meta` |

The preset sets `RUST_LOG=error` unless the host already defines it, because headless Grok logs nothing by default and the retained stderr tail would be empty. `--no-leader` gives every adapter its own agent process. The `requestTimeoutMs` default is 120,000.

With `nativeStructuredOutput: true`, use `session.submit({ input, outputSchema })` with a JSON Schema object. On Grok agent 2.0.15 and later 2.x versions, the preset sends the schema in that turn's prompt metadata. The SDK validates the native result and exposes its JSON in `turn.result().text` on success. Use a model endpoint that supports structured output. Cursor-managed inference rejects native schemas with `CAPABILITY_UNSUPPORTED`. The preset uses the MCP output bridge by default and for builds outside the supported range.

To send a text follow-up without cancelling the active prompt, call `await adapter.interject(session.id, text)` while the turn is running. Pass the SDK session ID from the same adapter. The call uses Grok's `_x.ai/interject` request and resolves with `{ status: 'queued' }` when Grok acknowledges it. Grok can pick the text up at its next tool or model step, or run it as a follow-up if the active prompt ends first. Use `turn.result()` to observe completion of the original turn.

Subscribe to `session.events()` for native follow-up turns and queue snapshots. A Grok follow-up emits `turn/started` with `origin: 'native'`. If you supply an interjection ID as the third argument to `interject`, a follow-up whose initiating message echoes that ID also includes `sourceInterjectionId`. A `turn/completed` for the new turn follows native confirmation. The `x-anureo/grok-queue` extension emits `queue/changed` with an ordered list of native waiting entries and the running prompt ID when available.

`adapter.queueSnapshot(session.id)` returns the last observed queue once Grok has sent one. `adapter.updateQueue(session.id, command)` sends a typed edit, remove, reorder, clear, send-now (`interject`), hold-edit or release-edit notification. Pass the version of the observed entry for edit, remove and send-now. Edit checks that version against the local snapshot. Grok applies the native version guard for remove and send-now. Commands with confirming evidence return `observed`. Send-now also reports whether the prompt was interjected, became the running prompt, or moved to the front of the queue. A missing confirmation raises `RESULT_UNKNOWN`. Hold and release return `sent` because Grok has no dedicated confirmation for them.

An idle session rejects with `TURN_NOT_ACTIVE`. A build without `_x.ai/interject` rejects with `CAPABILITY_UNSUPPORTED` and withdraws `x-anureo/session-interject` from the session capabilities. The adapter uses its configured request timeout and leaves the queue outcome unknown if that wait expires.

Use `adapter.listBackgroundTasks(session.id)` to read Grok's background jobs and `adapter.stopBackgroundTask(session.id, task.id)` to stop an owned job. A `stop-requested` receipt confirms acceptance. The `x-anureo/grok-tasks` extension publishes `tasks/changed` snapshots with each task's latest status and available timestamps and exit code. A build without the task list endpoint withdraws the capability.

Use `adapter.listSubagents(session.id)` to list the parent's observed Grok children. Pass each child's `childSessionId` with the SDK parent's ID to `getSubagent`, `readLiveSubagentHistory`, or `cancelSubagent`. The `x-anureo/grok-subagents` extension emits `subagent/changed` with the observed lifecycle. Use `readPersistedSubagentHistory` with initialized transport and native IDs to read across attachments. The adapter verifies the spawn in the parent's replay before reading the child. When `canMessage` is true, `messageSubagent` accepts literal text and a flag to queue it or steer the current child turn.

On an idle Grok Build session, `session.request('compact/start', { sessionId: session.id, requestId })` waits for native context compaction to finish. A build without `_x.ai/compact_conversation` withdraws the compaction capability.

Use `adapter.mcp.list(session.id)` to read a sanitized session MCP catalog and `adapter.mcp.authStatus(session.id)` for native authorization state. `adapter.mcp.command(session.id, command)` handles server and tool enablement, authorization, setup values, and provider configuration changes. `adapter.mcp.readResource(session.id, server, uri)` reads from a named enabled server. `adapter.mcp.replaceSessionServers(session.id, servers)` replaces the MCP attachments supplied by the caller while preserving the SDK structured-output connection. Native catalog changes emit `catalog/changed` in `x-anureo/grok-mcp` v1. Reload the catalog after that event.

On builds that expose direct MCP tool invocation, `adapter.mcp.callTool(session.id, server, tool, args)` invokes an enabled tool and returns the native text content and error flag. Grok 2.0.15 Unified returns `CAPABILITY_UNSUPPORTED` for direct tool invocation.

Use `adapter.nativeTerminals.start(session.id, { command, args })` to run a command in the attached session's working directory. Use the returned terminal ID with `list`, `output`, `wait`, and `command`. `output` returns Grok's retained text, a truncation flag, and the latest exit state. `wait` returns the observed state at completion or at its deadline. For a backgrounded terminal, the adapter reads the output snapshot to confirm the exit after Grok releases the foreground waiter. The `background`, `stop`, and `release` commands use the same scoped ID. Closing the session stops and releases the terminals acquired by this adapter.

Use `adapter.listForegroundShells(session.id)` to identify Shell calls observed in the current Grok turn. `adapter.backgroundForegroundShell(session.id, toolCallId)` moves an owned call to the background. The receipt includes `taskId` once the matching native background-task event arrives.

On Grok Build 2.0.15 Unified, `history/read` provides a paginated snapshot of the native transcript after the session is idle. The native turn identity is the Grok user-message ID. Use `nativeTurnId` from the turn start event or history when opening a fork with a `before` or `through` boundary. `session/revert` supports the same boundaries with `scope: 'conversation'`. For a fork into another directory, include the original session directory as `fork.sourceCwd` when the original session is on a separate adapter instance.

The preset maps Grok's question and plan-review requests to the SDK's `userInput` and `approval` interactions. Register handlers or enable manual handling for those kinds when creating the client. The preset also bridges ACP sessions (including `session/load`), streamed messages and reasoning, tool calls, plans, permissions, cancellation, and the `model` and `reasoning_effort` config options.

For a Grok question, use the offered option IDs in `answers`, with an array for multiple selections. Questions marked `allowsNotes` accept separate free text in `notes` under the same question ID. A note can accompany a selection or supply the entire answer. When a single-choice option has a `preview`, the adapter forwards the selected option's native preview automatically. In plan mode, `answers.action` can be `chat_about_this` or `skip_interview`; these actions send partial selections and omit annotations. Omit the action to submit the answers.

Grok plan approvals use `presentation: 'planReview'` and provide the plan Markdown in `request.input.plan` when available. If the `cancelled` option advertises `allowsFeedback: true`, respond with `{ kind: 'approval', optionId: 'cancelled', feedback: 'Add a recovery test.' }` to return revision notes to the current planning turn. Use `cancelled` alone to keep planning without feedback, `approved` to begin implementation, or `abandoned` to leave plan mode.

`adapter.readSessionUsage(session.id)` reads the attached Grok process's cumulative tokens, cache use, per-model totals, and reported cost. The Grok process owns the ledger and may reset it on resume. Costs use units of 1/10,000,000,000 USD and are omitted when Grok marks usage or cost incomplete. The adapter withdraws `x-anureo/grok-session-usage` if the runtime returns method not found.

Use `adapter.readCommands(session.id)` for the attached Grok session's slash commands and advertised tools. Command descriptions, argument hints and origin are preserved. An `x-anureo/grok-commands` `catalog/changed` event means the client can pull a fresh list. Use `adapter.readSessionInfo(session.id)` for the current model, turn counters, held input counts and native context window breakdown.

`adapter.listSkills(session.id, refresh)` and `adapter.listWorkflows(session.id)` read the catalogs available to the attached session. `adapter.setSkillEnabled(session.id, name, enabled)` updates the configuration shared by sessions that use the same Grok home, then checks the returned skill state. The Hx Host restricts skill administration to runtime administrators.

`adapter.readPromptHistory(session.id)` returns recent prompts confirmed against the attached session's visible replay. Use `adapter.setSessionTitle(session.id, title)` to set a manual title and pass `null` to restore automatic titles.

`adapter.requestRecap(session.id)` queues a native recap. Listen for the `x-anureo/grok-recap` extension event with method `recap/completed` to receive the summary. `adapter.suggestNextPrompt(session.id)` requests an optional next-prompt suggestion from Grok.

Use `listWorkspaceSessions` and `searchWorkspaceSessions` to read the current Grok workspace's native session directory. The results include the native session ID and a display title when available. Use `findWorkspaceSession` to confirm an existing native session still belongs to the current workspace before adopting it.

Enable interactive workspace trust with `createGrokBuildAcpAdapter({ interactiveFolderTrust: true })` and register an approval handler. Grok sends a folder trust request only when it detects gated project configuration. The approval has `presentation: 'folderTrust'` and shows the workspace and configuration kinds. Respond with option `trust` to save an explicit grant, or `reject` to leave the project configuration disabled.

Set `hunkTracking: 'agent_only'` to review agent edits in a Git workspace, or use `all_dirty` to include tracked edits from other sources. Call `listTrackedFiles`, `listTrackedHunks`, and `reviewTrackedHunk` on a live Grok session. Review one pending hunk with its file and ID after the turn finishes. Accept retains the edit, and reject reverts it.

Use `readTrackedSummary` to get the pending changes by Grok prompt index and `readTrackedFileContents` to inspect the baseline and current version of a tracked file. With `reviewTrackedSelection`, pass the exact pending hunk IDs you reviewed and select a file, a Grok prompt index, or the whole session. A selection that has changed returns `GROK_HUNK_SELECTION_CHANGED`.

Use `readGitStatus`, `readGitInfo`, `readGitFile` and `readGitDiff` on a live Grok session to read its native Git state. File and diff requests are scoped to the session workspace and use workspace-relative paths. File reads support `HEAD`, `staged` and `working`. Repository details include the current ref, branches and remote names.

Call `applyGitFileCommand` with an explicit workspace file to stage or unstage it, replace its staged text, or discard working or staged changes. These commands run while the session is idle and return the refreshed native working-tree status.

Use `applyGitRepositoryCommand` in a session rooted at the repository checkout to commit, stash, and check out a branch or commit. Commit commands accept sign-off, amend, push, and sync options. Restoring the session’s starting commit requires a baseline recorded by Grok.

Use `listNativeWorktrees` and `showNativeWorktree` from a repository-root Grok session to inspect its native worktrees. The catalog is scoped to the canonical source repository, including when different repositories have the same name. `readNativeWorktreeStore` returns the Grok registry location and counts for runtime administration.

Use `applyNativeWorktreeCommand` with a local Grok session rooted at the source repository to create a sibling checkout, apply a native checkout’s changes, or preview and remove a checkout. Creation waits for the registry to report the requested checkout as usable.

Use the `fork` command to copy a native worktree with a clean checkout or its uncommitted edits. Clean copies can specify a Git ref. The `background` option starts Grok's asynchronous copy and still returns only after the new checkout is ready. Linked copies remain visible from the project after their source checkout is gone.

Read Grok's configured extensions with `adapter.listHooks(session.id)` and `adapter.listPlugins(session.id)`. Set a known entry's state with `setHookEnabled` or `setPluginEnabled`, and reload the catalog with `reloadHooks` or `reloadPlugins`. Changes apply to the runtime's Grok configuration. Successful mutations return the refreshed catalog and any required follow-up action.

Use `adapter.askSideQuestion(session.id, question)` to ask a text question in a live Grok session, including while its main turn is running. The call resolves to the separate answer and includes `forkId` when Grok supplies it. Call `adapter.promoteSideQuestion(session.id, forkId, title)` on the same live session to persist that conversation and obtain its native session reference. Grok Build 2.0.15 holds the promoted conversation until the originating ACP process exits. Dispose that client before opening the promoted conversation through a new client.

## Google Antigravity

Sign in with `agy` on the host first. Use `createAntigravityAcpAdapter({ cwd })` from
`@anureo/adapter-acp` in the example above, passing the project directory as both
the process and session working directory. The preset launches `agy acp` and
reuses CLI credentials. Set `command` for an absolute path. The optional
`processPerSession` and `sandbox` switches require support from the installed CLI.
Read the session's model, mode and thought_level options after opening and after
model changes. Close the session and dispose the client when done.

## Development

```sh
cd packages/adapter/acp
bun run typecheck
bun test tests
```

The conformance tests spawn a scripted ACP agent (implementing the standard wire protocol) as a real child process over stdio.

## Code structure

- [`src/adapter.ts`](src/adapter.ts) — `AcpAdapter` and `AcpBackendSession`: handshake, optional `authenticate`, session open, prompts, permissions, native lifecycle.
- [`src/options.ts`](src/options.ts) — host contracts: ports, `AcpAdapterOptions`, `AcpAuthenticateOptions`, permission policies.
- [`src/mapping.ts`](src/mapping.ts) — ACP updates, input blocks, MCP servers and configuration to AHP items.
- [`src/extensions.ts`](src/extensions.ts) — optional `_meta.ahp` and neutral goal capabilities.
- [`src/stdio.ts`](src/stdio.ts), [`src/diagnostics.ts`](src/diagnostics.ts) — child-process transport, frame limits, redacted stderr tail.
- [`src/stop.ts`](src/stop.ts), [`src/request-error.ts`](src/request-error.ts), [`src/file-changes.ts`](src/file-changes.ts) — stop reasons, native error translation, file-change projection.
- [`src/antigravity.ts`](src/antigravity.ts), [`src/dsh.ts`](src/dsh.ts), [`src/grok-build.ts`](src/grok-build.ts) — agent presets and Grok's session interjection. [`src/index.ts`](src/index.ts) is the public entry.
- [`src/grok-interactions.ts`](src/grok-interactions.ts) — Grok question and plan approval wire mapping.
- [`src/grok-events.ts`](src/grok-events.ts) — Grok queue snapshots and native follow-up execution events.
- [`src/grok-history.ts`](src/grok-history.ts) — Grok paginated replay and native prompt boundaries.
- [`tests/`](tests) — scripted ACP peers in `tests/fixtures` (`dsh-acp.mjs`, `grok-acp.mjs`, `fake-acp.mjs`) driven as real child processes.

## Documentation

- [Architecture](../../../docs/architecture.md) — adapters' role in the SDK (currently in Chinese)
- [AHP v1 protocol](../../../spec/ahp-v1.md)

## AHP v1 lifecycle revision

The lifecycle design updates AHP v1 and package root entries in place.
The root implementation and tests use the revised lifecycle; parallel versioned
entries have been removed. Local conformance and clean-install checks have passed. Standard ACP remains limited to guarantees it can prove; overlapping input requires an explicit correlation extension, and session cancellation must not masquerade as exact-turn interrupt.
See the [design and implementation plan](../../../docs/native-harness-lifecycle.md).
