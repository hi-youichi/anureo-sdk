# @anureo/host

Persist agent sessions, observe their events, and expose scoped access through a
local API or a WebSocket endpoint. The application supplies runtime clients,
authenticated actors, workspace resolution, and an authorization policy.

```ts
import { createHarnessHost } from '@anureo/host'
import { HarnessStore } from '@anureo/host/sqlite'

const actor = { userId: 'owner' }
const host = createHarnessHost({
  store: new HarnessStore('./sessions.sqlite'),
  runtimes: [],
  resolveWorkspace: scopeId => scopeId === 'workspace' ? process.cwd() : undefined,
  authorize: (candidate, scopeId) =>
    candidate.userId === actor.userId && scopeId === 'workspace',
})
try {
  console.log(await host.sessions.list({ actor }, { scopeId: 'workspace' }))
} finally {
  await host.close()
}
```

Register runtime descriptors whose `create` callback returns an initialized SDK
Client to execute model turns. Empty runtime registration still permits reading
stored sessions. Scope IDs are application-defined workspace identities; the
Host enforces the injected authorization policy for each operation.

## Storage and lifecycle

`@anureo/host/sqlite` selects Bun SQLite under Bun and Node SQLite under Node.
Use a separate database per Host instance; concurrent writers are rejected.
`HostStorage` is the storage port for an application-owned implementation.
Await `host.close()` to release runtime observations, subscriptions, and storage.
Closing an observation does not by itself prove that a shared native execution
has stopped; interruption and recovery use the runtime's declared capabilities.

Set `beePromotionDirectory` on the Host to enable fixed Bee creation when temporary Bees finish. Use a private, durable path. The Host scopes these records by project and owner before passing them to the Swarm adapter.

## WebSocket access

`createScopedHostDispatcher(host)` adapts the Host to the scope-based JSON-RPC
contract. Pass it to `createHostWebSocket` to embed the transport in an existing
server, or `listenHostWebSocket` from `@anureo/host/ws` for a standalone listener.
The application authenticates each connection; authentication does not replace
the Host's per-scope authorization policy. Close the listener before the Host.
`@anureo/host/protocol` exports the scoped protocol types and codecs.

## Compatibility

`HarnessHost` and `@anureo/host/compat` retain the existing project-based Hx
integration surface. New applications should use `createHarnessHost` and the
scoped dispatcher. Projection and UI presentation remain application-owned.

## Swarm Workflow DSL

Set `enableWorkflowDsl: true` to expose `.workflow` files under the Swarm session workspace's `.anureo/compose/`. Sessions advertise `hostCapabilities.workflowDsl`. Send `hx.compose.dsl.inspect` with `sessionId` to list files, then include `file` to inspect its inputs, graph, or diagnostics. Submit `/compose dsl` with a JSON object containing `file`, `revision`, and `args` through the normal turn API. The Host validates the revision again against the source it compiles for execution.

The internal `@anureo/host/workspace-workflow` entry point lets the CLI reuse the loader and revision checks for local workflow runs.

Use `using` on a built-in or DSL-defined `agent` step to choose its execution settings. Supply the registered `runtimeConfigId` for `harness` and the selected runtime's exact model ID for `model`.

Agent steps default to `approvalMode: "auto"`. A host can authorize `bypass` for a trusted session and node by returning `true` from `allowWorkflowApprovalBypass`. This applies to file-backed and inline workflows and preserves the session's native permission settings. See [Workflow DSL](../compose/README.md#declaring-agent-nodes) for all three modes.

```text
node review(document: Text) -> (summary: Text, findings: Text) = agent {
  prompt: "Review the document. Return a short summary and a list of concrete problems."
}

workflow audit(document: Text, reviewerModel: Model): Text {
  step check = agent review(document: document) using {
    harness: "claude-native"
    model: reviewerModel
  }
  return check.findings
}
```

Omitting `harness` uses the Swarm session runtime. Omitting `model` lets the runtime choose its default. Use `Harness` and `Model` for workflow parameters that feed these ports. Explicit runtimes are checked when the step starts. An unavailable runtime fails the step. When a step changes harness families and inherits an explicit permission mode, Codex uses `read-only` and Claude uses `plan`. A target without a supported cross-family permission mapping fails the step.

Set `enableProjectBeeProfiles: true` to register project-scoped fixed Bees when a Swarm session opens. Put each `<id>.yaml` file under the workspace's own `.anureo/bees` directory. Subdirectories become categories. The loader stays within that workspace directory, skips symbolic links and junctions, and reports origins as workspace-relative paths. It skips IDs duplicated across branches and then reads up to 64 sorted candidates of at most 64 KiB each. Invalid files report `SWARM_PROFILE_LOAD_FAILED`, and duplicate IDs report `SWARM_PROFILE_ID_CONFLICT` through `onError`.

The main agent receives the root catalog and calls `bee_catalog({ categoryPath })` to browse deeper levels. Use `bee_create({ profileId, profileScope: "project" })` for a chosen Bee, `beer(..., { profileId })` in Compose, or `profile: "project/<id>"` on a DSL agent step. Catalog and creation use the same session snapshot. Edits take effect on the next session open. Profile instructions steer members as prompts, so enable this only for workspaces you trust to define them.

A step with `profile` takes its execution settings from that fixed Bee. Existing `respond` and `reviewDocument` calls can supply execution settings as input ports. Use one form per step. Combining `using` with `profile`, `harness`, or `model` inputs on either built-in fails the step.

The built-in catalog provides `Path`, `Document`, `ReviewFindings`, `code readDocument`, and `agent reviewDocument`. Document reads stay inside the session workspace. Use the Compose run item and its `extensions.swarm.compose.workflow` for progress and the result preview. The turn's interrupt operation signals the workflow. Workflow state can be replayed from saved Host events, and the active graph lives in memory.

The same option enables the main agent to compile and run inline DSL with the
Compose MCP tools. The catalog includes `Text`, `code readText`, `code joinText`,
and `agent respond` for ad hoc plans. Inline source is attached to the terminal
Compose item so clients can display the plan that actually ran.

### Restore a removed queue item

A Host that advertises `queue-restore-v1` in `hx.initialize` accepts `hx.queue.restore`. Send the item ID, the completed removal operation ID, the current queue revision, and an idempotency key. The Host restores the original input, references, execution settings and turn identity. It places the item before its old successor or after its old predecessor when either is still queued, and uses the saved position otherwise. The queue keeps its current pause state.

A removal receipt can restore only that specific removal. Queue clearing, completed or in-flight items, runtime binding changes, and permission downgrades do not yield a usable receipt for this operation.

### Send one queued message

With `queue-dispatch-v1` in `hx.initialize`, use `hx.queue.dispatch` to send a selected item while the session is idle. Pass the session and queue item IDs, the current queue revision, and an idempotency key. The Host records one dispatch request using the original execution snapshot. Other items keep their order and the queue keeps its pause state. Observe queue and turn events for execution progress after the Host accepts the request.

### Move a queued message into a side chat

With `queue-side-chat-v1` in `hx.initialize`, send `hx.queue.sideChat` with the source session ID, queue item ID, current queue revision, and idempotency key. The Host stages a native fork through the last settled turn. When there is no settled turn, it can fork before the active turn if the runtime supports that boundary. It commits the new session, original queue item, and removal from the source queue together. The completed operation identifies the new session and the original turn. The side chat then dispatches the item with its captured input and settings.

Waiting items in the project workspace can move. A product workspace port can opt into worktree transfers with `withSharedWorktree`. Validate the canonical checkout and call the supplied commit while holding the same owner lock used for integration and discard. Use `store.hasActiveWorktreeSideChats(projectId, worktreeId)` under that lock before mutating the checkout. The Host includes staged forks in the check and releases a side chat's claim on archive once native execution has stopped. Restoring a side chat checks that the owner still has the checkout. The `queue-side-chat-worktree-v1` feature advertises support.

If the source queue revision changes during preparation, the move fails and the Host disposes the staged runtime.

## Code structure

- `src/host.ts`, `src/scoped-host.ts`: lifecycle, execution, and scoped APIs.
- `src/store.ts`, `src/sqlite-bun.ts`, `src/sqlite-node.ts`: durable storage.
- `src/catalog.ts`, `src/queue.ts`: model discovery and queued work.
- `src/ws.ts`, `src/ws-connection.ts`, `src/ws-listener.ts`: transports.
- `src/protocol.ts`, `schema/`, `scripts/generate.ts`: wire types and validation.
