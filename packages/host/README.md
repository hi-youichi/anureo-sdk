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

Set `enableProjectBeeProfiles: true` to register `<workspace>/.anureo/bees/<id>.yaml` as project-scoped fixed Bees when a Swarm session opens. The main agent can then use them with `bee_create({ profileId })`, and Compose or DSL steps can run on them (`beer(..., { profileId })`, or `profile: "project/<id>"` on a DSL agent step). The loader reads only regular files directly inside the workspace's own `.anureo/bees` (no parent repository, no user-level home profiles, no symbolic links), at most 64 files of 64 KiB each, and reports origins as workspace-relative paths. A file that is malformed or whose `id` differs from its filename is skipped and reported through `onError('SWARM_PROFILE_LOAD_FAILED')` without blocking the session. Profiles are read per session open, so edits apply to the next session. Profile instructions steer members as prompts, so enable this only for workspaces you trust to define them.

The built-in catalog provides `Path`, `Document`, `ReviewFindings`, `code readDocument`, and `agent reviewDocument`. Document reads stay inside the session workspace. Use the Compose run item and its `extensions.swarm.compose.workflow` for progress and the result preview. The turn's interrupt operation signals the workflow. Workflow state can be replayed from saved Host events, and the active graph lives in memory.

The same option enables the main agent to compile and run inline DSL with the
Compose MCP tools. The catalog includes `Text`, `code readText`, `code joinText`,
and `agent respond` for ad hoc plans. Inline source is attached to the terminal
Compose item so clients can display the plan that actually ran.

## Code structure

- `src/host.ts`, `src/scoped-host.ts`: lifecycle, execution, and scoped APIs.
- `src/store.ts`, `src/sqlite-bun.ts`, `src/sqlite-node.ts`: durable storage.
- `src/catalog.ts`, `src/queue.ts`: model discovery and queued work.
- `src/ws.ts`, `src/ws-connection.ts`, `src/ws-listener.ts`: transports.
- `src/protocol.ts`, `schema/`, `scripts/generate.ts`: wire types and validation.
