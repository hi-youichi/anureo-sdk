# @anureo/adapter-claude

Adapter connecting the Anureo SDK to the official [`@anthropic-ai/claude-agent-sdk`](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk). It drives the Claude SDK's streaming `query()` interface and maps messages, permissions, tool use, and subagents onto the unified AHP session model.

> Part of the [Anureo SDK workspace](../../../README.md). Install with `npm install @anureo/adapter-claude`.

## Usage

This example uses the revised workspace API described under [Capabilities](#capabilities).

```typescript
import { createClient } from '@anureo/sdk'
import { createClaudeAdapter } from '@anureo/adapter-claude'

const client = await createClient({
  adapter: createClaudeAdapter({
    // Claude must run under an isolated, explicit CLAUDE_CONFIG_DIR…
    stateDir: '/var/my-host/claude-state',
    // …or deliberately reuse the CLI's login/profile home:
    // defaultHome: true,
  }),
  identity: { adapterId: 'claude', runtimeConfigId: 'local' },
})
// Use client.sessions.create(...) and session.submit(...); dispose in finally.
```

Initialization fails with `HARNESS_CONFIG_INVALID` unless one of `stateDir` (or `env.CLAUDE_CONFIG_DIR`), `defaultHome`, or an injected `queryFactory` is provided — accidental reuse of a user's default Claude home is never silent.

## Capabilities

The revised workspace API shown here differs from the published 0.2.0 API.
The adapter pins `@anthropic-ai/claude-agent-sdk` to 0.3.265.

What the adapter can offer depends on the options it was constructed with:

| Condition | Unlocks |
|---|---|
| A session store is present (`stateDir`, or injected `sessionStore`) | `session.resume`, fork (`before`/`through`), `revert: conversation`, `history` |
| `enableFileCheckpointing: true` | `revert: files` (and `both` together with a store), backed by the SDK's checkpoint/rewind support |

Goals use the CLI's native `/goal` command, so the adapter always advertises `goal: set, clear`.
`goal/set` sends `/goal <objective>` (at most 4000 characters; not one of the CLI's clear words such
as `clear` or `off`) and returns `{ goal: { objective }, status: 'active' }`. The CLI then keeps the
model working until its own Stop-hook check says the condition holds; this surfaces as an ordinary
execution without a submission receipt. `goal/set` rejects with `SESSION_BUSY` while an execution or
pending input exists. `goal/clear` sends `/goal clear` and is also accepted while a goal loop runs.
The CLI reports no goal events to SDK consumers, so the adapter tracks the goal itself: a finished
or failed execution marks it `cleared`, an interrupted one leaves it `active`, and a resumed
session starts without a goal.

Revert requires no active execution or pending input. Those cases, and input,
configuration changes or another revert attempted during a revert, reject with
`SESSION_BUSY`. Finish or interrupt the current execution and await its terminal
result before reverting.

The revised workspace exposes native input delivery (`native` → `next`,
`afterTurn` → `later`) and **session-scoped** interrupt with pending-input receipts.
`turn/steer` is declared (`steer: { target: 'turn', atomicMatch: true }`): the target must be the active execution (otherwise `TURN_MISMATCH`, nothing enqueued) and the input joins the running loop at its next boundary. Exact-turn interrupt is not declared. A native abort (`aborted_streaming` / `aborted_tools`) settles as `interrupted`, never `failed`. It also supports `approval` / `userInput` / `elicitation` interactions, nested subagent events, MCP (stdio + http, with `form`/`url` elicitation), and `turn.outputSchema`.

Validation covers two layers:

- Injected Query fixtures exercise native input priority mapping, multi-message
  correlation, and session interrupt mapping, including pending-input receipts.
- Transport tests run the pinned official SDK against a simulated child executable
  to check single-input correlation.

Validation of native input priority, multi-message correlation, and interruption
behavior with real Claude execution remains unconfirmed by these tests.

Additional guidance uses another `await session.submit({ input, delivery: 'native' })`.
It may join the same execution or reach a later one. Session input delivery is
distinct from `turn.steer`, which is rejected unless it names the active execution. See the
[Claude example](../../../docs/native-harness-lifecycle.md#42-claude追加会话指导与精确-steer-分开).

### Background subagents

`turn.result()` settles when Claude completes the execution that accepted the
input. To observe background work, subscribe to `session.events()` before
submitting and keep the session open. A background subagent's terminal
`item/completed` event keeps the spawning turn ID and the parent tool-call ID
when Claude supplied one. Its native summary is available under
`item.extensions.native.summary`.

Claude can generate a reply after processing a background-task notification.
The session stream exposes that reply as a separate turn. When Claude reports
its origin, the final `agentMessage` carries
`extensions.native.origin.kind === 'task-notification'`.

`session.snapshot.backgroundTaskCount` reports live, non-ambient background
tasks. A turn can finish while the count is still positive. Claude Goal updates
arrive as `session/goal` events independently of turn completion. When Claude
removes a goal without reporting its outcome, its goal record has
`status: 'ended'` inside the cleared state.

## Structured output

Pass a self-contained draft-07 JSON Schema with `type: 'object'` at its root:

```typescript
const turn = await session.submit({
  input: 'Return the number of matching files.',
  outputSchema: {
    type: 'object',
    properties: { count: { type: 'integer', minimum: 0 } },
    required: ['count'],
    additionalProperties: false,
  },
})
const result = await turn.result()
if (result.status === 'completed') {
  const data = JSON.parse(result.text)
  console.log(data.count)
}
```

The adapter passes the schema to the official Agent SDK's `outputFormat` option.
The SDK handles tool use, output validation and correction attempts. The adapter
validates the returned `structured_output` with draft-07 AJV and publishes its
JSON serialization as the final `agentMessage` and `TurnResult.text`. Intermediate
prose remains commentary. `format` annotations are accepted without enforcement;
asynchronous schemas, external references and newer schema dialects are rejected
with `INVALID_PARAMS` before input dispatch.

The pinned SDK sets output format at Query initialization. Equal schemas (object
key order does not matter) reuse the existing Query, including native overlapping
input. Changing or omitting the schema closes and drains that Query, then starts
another with the same native session ID and the latest session configuration.
After an execution, the new Query resumes the saved conversation. This adds
process startup cost when switching formats. A switch requires no active execution,
pending inputs or configuration changes; otherwise it rejects with `SESSION_BUSY`,
including for `delivery: 'afterTurn'`. Omit `outputSchema` to return to ordinary text;
the previous schema is never implicitly inherited. Input and configuration changes
are also refused while a format switch is in progress.

Missing or invalid structured output fails the turn with
`CLAUDE_STRUCTURED_OUTPUT_MISSING` or `CLAUDE_STRUCTURED_OUTPUT_INVALID`.
Native correction-limit exhaustion maps to
`CLAUDE_STRUCTURED_OUTPUT_RETRIES_EXCEEDED`; interruption remains `interrupted`.
The adapter never resubmits the task to repair output or recover a failed switch.
When a session store is available, history also exposes saved structured-output
attachments linked to surviving `StructuredOutput` calls, including after resume
or fork. Reading these saved attachments does not rerun schema validation.

## Exports

| Entry | Contents |
|---|---|
| `@anureo/adapter-claude` | `createClaudeAdapter`, `ClaudeNativeAdapter`, `ClaudeAdapterOptions`, `ClaudeQuery`, `ClaudeQueryFactory`, `createClaudeCatalogSession` |
| `@anureo/adapter-claude/store` | `FileSessionStore` |
| `@anureo/adapter-claude/catalog` | `createClaudeCatalogSession` |

### FileSessionStore

Resume, fork, and history need the official `SessionStore` contract. `FileSessionStore` implements it with one JSON file per session under a directory you own, using the SDK's opaque entries — it never parses Claude's private transcript files. Concurrent writers coordinate through lock files whose abandoned locks are reclaimed only after proving the owning process is gone.

### Model catalog

`createClaudeCatalogSession(options)` opens a prompt-less connection to list supported models (including effort levels per model) without creating a product session. Set `options.cwd` to match the execution working directory; omission uses `process.cwd()`. `adapter.listModels(cwd)` is the one-shot variant.

## Code structure

| Path | Responsibility |
|---|---|
| [`src/index.ts`](src/index.ts) | Assembles the application factories, adapter types, store and catalog exports. |
| [`src/adapter.ts`](src/adapter.ts) | Implements the native adapter and its backend sessions, including input, events and query lifecycle. `ClaudeBackendSession` remains exported for compatibility; the adapter constructs it. |
| [`src/options.ts`](src/options.ts) | Defines host launch options and query-factory extension contracts shared with catalog discovery. Hosts supply these contracts; adapter and catalog operations invoke the factories and close their queries. |
| [`src/catalog.ts`](src/catalog.ts) | Owns reusable prompt-less discovery queries and cancellation, sharing adapter launch options through `queryOptions()`. |
| [`src/store.ts`](src/store.ts) | Implements the public opaque session store used for resume, fork and history. |
| [`src/file-changes.ts`](src/file-changes.ts), [`src/output-schema.ts`](src/output-schema.ts), [`src/turn-error.ts`](src/turn-error.ts) | Project native file changes, validate structured output and classify terminal failures. |

## Configuration options

Session-scoped config options exposed through AHP: `model`, `permissionMode` (`default` / `acceptEdits` / `bypassPermissions` / `plan` / `dontAsk` / `auto`), `effort` (`low`–`max`, per-model support reported by the catalog), `fastMode`, and `maxThinkingTokens`. Text and image inputs are supported.

### Native control hooks

Configure these through [the client's hooks](../../core/README.md#native-control-hooks).
`beforeTool` can select Claude's `Read`, `Write`, `Edit`, `Glob`, and `Grep`
built-ins. Coverage is limited to these exact native tool calls. Claude's
permission handling still applies when the host callback lets the call proceed.
`beforeStop` runs on primary text turns and can ask Claude to continue the
same turn once. Structured-output turns follow their existing schema validation
path. Interruption and query teardown cancel in-flight callbacks.

The pinned Claude Agent SDK delivers decisions through its native callback
channel. Use Claude's native permission settings for enforcement that must
survive a disconnected or unresponsive callback channel.

For script-based Claude executables, `executableRuntime: 'node' | 'bun' | 'deno'` names the interpreter; native binaries need none. Tests can inject `queryFactory` and the store/history functions — that is how `@anureo/conformance` drives this adapter without credentials.

## Code structure

| Source | Responsibility |
| --- | --- |
| [`src/index.ts`](src/index.ts) | Exports the adapter, constructs Claude SDK queries, and projects session events and interactions. |
| [`src/hooks.ts`](src/hooks.ts) | Validates Claude hook coverage and translates local hook callbacks into native SDK decisions. |
| [`src/output-schema.ts`](src/output-schema.ts), [`src/file-changes.ts`](src/file-changes.ts) | Validate structured results and project native tool and file-change data. |
| [`src/catalog.ts`](src/catalog.ts), [`src/store.ts`](src/store.ts) | Implement model discovery and session persistence. |

## Development

```sh
cd packages/adapter/claude
bun run typecheck
bun test src
```

## Documentation

- [Architecture](../../../docs/architecture.md) — adapters' role in the SDK (currently in Chinese)
- [AHP v1 protocol](../../../spec/ahp-v1.md)

## AHP v1 lifecycle revision

See the [design and implementation plan](../../../docs/native-harness-lifecycle.md).
