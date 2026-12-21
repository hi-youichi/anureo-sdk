# Anureo Compose

Anureo Compose combines agent calls in TypeScript, with optional checkpoints
and replay of completed steps. Use
`agent` for one prompt, `parallel` for independent callbacks, `pipeline` for
per-item stages, and `runDurable` when you need a disk-backed run and agent replay.
Import `@anureo/compose` for TypeScript composition and `@anureo/compose/dsl`
for text workflows with typed ports and a serializable node graph. The package
requires Node.js 22 or newer. Applications supply their TypeScript tooling.

## Usage

This function accepts an initialized SDK Client and reviews files in two stages
before running two synthesis tasks concurrently. The application creates and owns
the Client. See the [SDK README](../../README.md) for Client setup.

```ts
import type { Client } from '@anureo/sdk'
import { agent, parallel, pipeline } from '@anureo/compose'

export async function reviewFiles(client: Client, files: readonly string[], cwd: string) {
  const options = { client, cwd }
  const verified = await pipeline(
    files,
    file => agent(`Review ${file}; include code locations and evidence.`, options),
    (findings, file) => agent(`Independently verify ${file}:\n${findings}`, options),
  )
  if (verified.some(value => value === null)) throw new Error('Some file reviews failed')
  const [summary, tests] = await parallel([
    () => agent(`Summarize: ${JSON.stringify(verified)}`, options),
    () => agent(`Suggest regression tests: ${JSON.stringify(verified)}`, options),
  ])
  if (summary === null || tests === null) throw new Error('Review synthesis failed')
  return { verified, summary, tests }
}
```

`pipeline` and `parallel` turn rejected agent calls into `null` at the affected
positions. The two guards report those positions as batch-level errors. Keep the
Client usable until `reviewFiles` settles, then release it when the application
has finished using it.

See the [Compose authoring guide](../../docs/workflow/SKILL.md) for composition and
recovery patterns, the [primitives reference](../../docs/workflow/README.md) for API contracts,
and the [CLI guide](../../apps/cli/README.md#run-a-registered-compose-task) to register,
run, and resume a task from the terminal.

## agent

```ts
import type { Client } from '@anureo/sdk'
import { z } from 'zod'
import { agent } from '@anureo/compose'

export function listIssues(client: Client, cwd: string) {
  return agent('List the authentication module’s issues.', {
    client,
    cwd,
    schema: z.strictObject({ issues: z.array(z.string()) }),
  })
}
// listIssues returns Promise<{ issues: string[] } | null>.
```

For fresh execution, `agent` opens a Session, submits one prompt, awaits the native
terminal result, and attempts to close and dispose the Session before settling.
The root exports `AgentOptions` for callers building options. Supply an initialized
`client` and a `cwd`. You can also supply `model`, `instructions`, and `permissionMode`
for session creation. The caller owns the Client.
Omit `schema` to receive the final text, which can be empty, or `null`.

`schema` accepts a Zod 4 object schema. The library converts it to draft-07 JSON
Schema, validates the raw JSON result, then validates it with the original Zod schema
and returns `z.output<S>`. By default, schema mode requires effective session
`turn.outputSchema` support. Set `outputFallback: 'json-text'` to include the schema
in the prompt when the session lacks that capability.
This package depends on Zod 4.6.7. Applications that import Zod to author schemas
should also declare it as their own dependency. Schema-associated types infer business fields;
there is no unbound result-type generic or raw JSON Schema overload.

Use closed objects and required fields; nullable fields, array properties, enums,
nested unions and local recursion are supported. Optional properties, open
objects, records, tuples, value transformations and non-JSON types are rejected.
Defaults do not fill omitted model answers. Async refinements are supported
locally; their failures reject without replaying input. See the
[full schema and failure contract](../../docs/workflow/README.md#schema-mode).

Confirmed native failed terminals for authentication, usage or rate limits, and
service unavailability can return `null`. Explicit user skip on interruption and
tagged startup denial can also return `null`. Other failures and ordinary
interruptions reject. Unknown execution outcomes reject with `outcomeUnknown: true`.
The caller decides whether and when to retry.

Cleanup is attempted for successful, failed and discarded executions. A cleanup
failure rejects with `RESOURCE_RELEASE_FAILED`, or preserves a primary execution
exception with attached `details.cleanupErrors`. Releasing observation does not
prove the backend stopped. Use SDK Session/Turn APIs for raw items, usage, event
observation, multi-turn context, and exact execution controls.

Run `bun run example:compose-schema [all|codex|claude]` for the
[Zod example](../../examples/workflow-structured.ts) using authenticated local
CLIs and real model requests.

## parallel

`parallel([() => taskA(), () => taskB()])` starts every callback and returns
input-ordered results. Callbacks may return ordinary values or Promises; inline
heterogeneous tuples preserve each result's type. An empty batch returns `[]`.

`parallel` snapshots the array and validates every entry before any callback
starts. Invalid arguments reject with `TypeError`. The promise waits for all
callbacks to settle. A synchronous throw, a rejected promise, or a `null` return
all produce `null` at that position. Use `value !== null` to retain other falsy
values, and handle errors inside callbacks if you need their original causes.
The caller manages concurrency limits, cancellation, and callback resources.

## pipeline

`pipeline(items, stage1, stage2, ...)` runs each item through its own sequence of
stages. A fast item can enter stage two while another item is still in stage one.
Results retain input order. Empty input returns `[]` before stage validation.
Zero stages are allowed and return the awaited inputs, with failures as `null`.

Every stage receives `(prevResult, originalItem, index)`. The first stage gets
the awaited input value; later stages get the awaited prior result. The original
input entry and zero-based index remain available throughout. Stages may change
types and pass ordinary TS values, including objects and Maps, without a JSON
serialization boundary.

Inline callbacks have contextual type inference for up to six stages. Longer
chains accept typed stage functions with no runtime stage-count limit. Incompatible
stage inputs are compile-time errors. A `null` input or stage result skips that
item's remaining stages. An item failure also skips its remaining stages and
becomes `null`. The returned Promise waits for all item chains to settle; its
result type always includes `null`. Stage input types exclude only `null`, so
`undefined` and other falsy values continue normally. A non-array input or a
non-function stage on nonempty input rejects with `TypeError`. The caller manages
concurrency limits, cancellation, and resources used by input work or stages.

## Durable runs

`runDurable(options, body)` creates a new file-backed run and saves its initial
manifest before calling `body({ runId, input })`. Supply strict JSON for the input
and the awaited body result. Set `directory` to the storage root and `name` and
`revision` to identify compatible runs. `runId` defaults to a new UUID. The body
receives a deeply frozen input copy. The root exports `DurableRunOptions`,
`DurableRunContext`, and `DurableRunResult` for typing the options, callback context,
and published result.

Every `agent()` call made inside the body is journaled automatically: identical
calls on a `resumeFrom` run return their saved results without opening new
sessions, and any changed call invalidates the calls after it. A saved call whose
previous outcome is unknown rejects resume with `WORKFLOW_RECONCILIATION_REQUIRED`
until the previous execution's outcome is confirmed.

To resume, set `resumeFrom` to an inactive source run with the same name and
revision. The body runs again from the beginning in a new run. After schema
validation, journaled calls reserve keys in invocation order using their prompt,
options, and predecessor. Eligible saved results are reused without opening a
Session. A changed key ends replay for later calls. A matching call left at a
started record can rerun while later calls remain eligible. A prior terminal
failure with an unknown outcome requires reconciliation before that call can run.
The body owns any side effects that may repeat during resume.

The promise drains registered agent calls, publishes a JSON copy of the body result, and
releases the writer lock before resolving with `{ runId, status, result }`.
A registered agent rejection or drop can produce `status: 'incomplete'` if the
body still returns a publishable result. Body errors, fatal agent failures, and
storage failures reject. Keep Clients usable until settlement and await any
other background work inside the body. See the [persistence reference](../../docs/workflow/persistence.md)
for cache keys, failure recovery, and file guarantees.

## Workflow DSL

Register host actions and their Zod types with `createDslHost`, compile the
source with its `catalog`, and run the compiled graph. A connection forwards a
named output to a named input after the producer succeeds. The compiler checks
port type IDs, required inputs, duplicate bindings, and cycles before execution.

```ts
import { compileWorkflow, createDslHost, runWorkflow } from '@anureo/compose/dsl'
import { z } from 'zod'

const host = createDslHost({
  types: [{ id: 'Text@1', schema: z.string() }],
  actions: [{
    id: 'uppercase@1', kind: 'code',
    inputs: [{ id: 'text', type: 'Text@1', required: true }],
    outputs: [{ id: 'text', type: 'Text@1' }],
    invoke: ({ text }) => ({ text: String(text).toUpperCase() }),
  }],
})
const compiled = compileWorkflow(`workflow shout(text: Text): Text {
  step upper = code uppercase(text: text)
  return upper.text
}`, host.catalog)
if (!compiled.ok) throw new Error(compiled.diagnostics[0]?.message)

const run = runWorkflow(compiled.workflow, { text: 'hello' }, host, { maxConcurrency: 2 })
console.log(await run.result) // { status: 'succeeded', value: 'HELLO' }
```

An `agent` action binding supplies `prompt(input)` and `options(context, input)`. Both receive the validated input ports, so a host can pick the client, model or instructions per step from its inputs.

Use `compiled.workflow.plan` to render the graph and input form. The plan carries
JSON Schema descriptions, ports, and UTF-16 source ranges. `runWorkflow` accepts
the compiled handle and verifies its contracts against the current host before
starting work. `snapshot()` and `subscribe()` expose run and node states, while
`readNodeOutputs(id)` reads a successful node's port values. Unsubscribe when
the observer is finished. The final result awaits every dispatched handler.

### Constants and text blocks

A binding value is a JSON literal, a workflow parameter, or a constant. Declare
constants after the imports and before `workflow`. A constant holds any JSON
literal and is inlined at each use, so it appears in the plan as a literal binding
and is checked against the port type. Constant and parameter names share one
namespace, and a duplicate is `DSL_DUPLICATE_CONST`.

A `"""` text block is a string literal that may span lines. Its content is
verbatim, with no escapes, and line endings become `
`. A line break right after
the opening `"""` is dropped. When the closing `"""` is alone on its line, the
break before it is dropped and its indentation is stripped from every line, so
nested source stays readable. A line indented less than the closing `"""` is
`DSL_INVALID_LITERAL`. A block cannot contain `"""`. Use a JSON string with `\"`
escapes for that case.

```
const TASK = """
  Summarize the document.
    - Cite line numbers.
  """

workflow main(): Text {
  step answer = agent respond(task: TASK)
  return answer.text
}
```

Constants are not expressions: they cannot reference other constants or appear
inside an array or object literal.

### Declaring agent nodes

Declare a local `node` before `workflow` to share an agent prompt and its named input and output ports. Each `step = agent name(...)` call has its own identity and state. Port types come from the host catalog. The agent receives the prompt followed by a JSON object keyed by input port and returns a structured object keyed by output port.

```text
node review(document: Text) -> (summary: Text, findings: Text) = agent {
  prompt: "Review the document for contradictions. Return a short summary and concrete findings."
}

workflow audit(document: Text, reviewerModel: Model): Text {
  step review = agent review(document: document) using {
    harness: "claude-native"
    model: reviewerModel
    approvalMode: "manual"
  }
  return review.findings
}
```

Agent steps can use `using` with local or registered agents. Bind `harness` and `model` with a string literal, constant, or workflow parameter of type `Harness` or `Model` respectively. These settings select execution outside the data ports. Declare each node in the same file as its callers. An imported workflow keeps its own local nodes when expanded.

`approvalMode` also accepts a literal, constant, or a workflow parameter of the built-in `ApprovalMode` type. It applies only to the current agent step.

- `auto` is the default. The SDK approves the current step's authenticated structured-output MCP submission once when the harness offers a one-shot approval. Other requests follow the host's existing approval handling.
- `manual` sends harness approval requests through the host's existing interaction handling.
- `bypass` selects a one-shot approval when the harness offers one. The host must explicitly authorize the node via `authorizeBypass`; otherwise the step fails with `DSL_APPROVAL_BYPASS_DENIED`. Harness sandbox and native permission settings still apply.

To run local agent definitions or select a `harness` or `model` in `using`, implement `resolveAgent(context, execution)` in `createDslHost`. Return agent options containing the initialized client and working directory for that execution. Register `Harness` and `Model` types for those fields. A registered agent keeps its action options when the step only sets `approvalMode`.

### Declaring LLM nodes

Declare a local `node` as `llm` to make one structured model request without opening an agent session. Its output ports form a closed JSON Schema. Compose passes the schema to the resolver, parses the returned object, validates it with the host's Zod types, and validates the ports again before publishing the node result.

```text
node triage(ticket: Text) -> (category: Category, urgent: Boolean, reply: Text) = llm {
  prompt: "Classify the ticket and draft a concise reply."
}

workflow handleTicket(ticket: Text, model: Model): Text {
  step result = llm triage(ticket: ticket) using {
    model: model
    baseUrl: "https://api.openai.com/v1"
    apiKeyRef: "openai-main"
  }
  return result.reply
}
```

`using` options belong to each LLM step, so separate calls can select different models, API base URLs, and key references. `Model` is a host-registered string type. `ApiBaseUrl` and `ApiKeyRef` are built-in string types. Keep key values in the host's secret source and put only reference names in workflow source:

```ts
import { createDslHost } from '@anureo/compose/dsl'
import { z } from 'zod'

const host = createDslHost({
  types: [
    { id: 'Text@1', schema: z.string() },
    { id: 'Model@1', schema: z.string() },
    { id: 'Boolean@1', schema: z.boolean() },
    { id: 'Category@1', schema: z.enum(['billing', 'bug', 'account', 'other']) },
  ],
  actions: [],
  openai: {
    apiKeys: { 'openai-main': process.env.OPENAI_API_KEY! },
  },
})
```

The built-in `openai` resolver sends non-streaming requests to the Responses API at `<baseUrl>/responses` and requests strict JSON Schema output. Its default base URL is `https://api.openai.com/v1`. `resolveLlm(context, execution)` can replace it when a provider uses another request route or authentication scheme. Changing `baseUrl` alone does not change the API route: an OpenAI-compatible service that only implements `/chat/completions` needs a custom resolver. The custom resolver receives `{ prompt, model, schema, signal }` and returns the parsed output object. Forward `signal` to the HTTP request so workflow cancellation can abort it.

`createOpenAiLlmResolver` and `createOpenAiLlmResolvers` are exported from `@anureo/compose/dsl`. Both use the Responses API route. The selected model and endpoint must support strict structured output; Compose also validates the returned object locally against the declared ports.

The ModelGate deployment checked during development accepted `POST /chat/completions` with strict JSON Schema but returned `404` for `POST /responses`. Pointing the built-in resolver at that base URL is therefore insufficient; use `resolveLlm` with the Chat Completions route for that deployment. This is a route check for that deployment, not a claim that all ModelGate endpoints behave the same way.

### Importing workflows

A workflow file can import other workflow files and call them as steps. An import
brings in the one workflow its file declares, under that workflow's name. A call
takes the imported workflow's parameters as inputs and has one output port,
`result`, which carries its `return` value.

```
import "./lib/review.workflow"

workflow main(path: Path): ReviewFindings {
  step r = workflow review(path: path)
  return r.result
}
```

The compiler expands each call into the imported workflow's nodes, named
`<step>.<node>` (`r.read`, `r.review`), so the plan, the runner and previews see
one flat graph of `code`, `agent` and `llm` nodes. Calling the same workflow twice
creates two independent copies. Inlined nodes carry the source range of the
call, because the imported text is not part of the importing document. Import
cycles, duplicate workflow names, unknown workflows and type mismatches at the
call are compile diagnostics. A diagnostic inside an imported file has a
`module` field naming that file, and its range refers to that file's text.

`compileWorkflow` never reads files. Pass `resolveImport(specifier, importer)`
in its options to supply the text, and decide there which specifiers are
allowed. Without it, imports fail with `DSL_IMPORT_UNAVAILABLE`. A resolver
returns `{ id, source }`, where `id` identifies the module for cycle detection
and diagnostics, and `importer` is the `id` of the importing module, or
`undefined` for the root. Set `options.id` to the root's own module ID so an
import that leads back to it is caught immediately. The resolver is synchronous.
Call `listImports(source)` to read the specifiers a source declares, load those
files, and then compile.

Swarm hosts resolve imports as `./` or `../` paths relative to the importing file,
inside `.anureo/compose`. They load at most 16 files, require the `.workflow`
extension, reject symbolic links, and include imported files in the preview
revision. Workflows authored inside a session cannot import.

Host authors implement `ActionBinding`. A `code` binding supplies `invoke` and
can honor the context's `AbortSignal` for cooperative cancellation. An `agent`
binding supplies a prompt function and Compose agent options, including its
borrowed Client. Compose builds the structured response schema from the action's
output ports. Keep the Client usable until the run settles and dispose it when
the application is finished with it. `cancel()` stops new dispatches. Already
dispatched agents await backend settlement and cleanup. Node runs are held in
memory. An uncertain execution result remains distinguishable as `unknown`.

Run `bun examples/workflow-dsl.ts` for the [two-node code-to-agent workflow](../../examples/review.workflow)
with a scripted adapter, or `bun examples/workflow-dsl.ts --ui` for its
interactive local preview. Both commands run without model credentials.

The [single-file code review workflow](../../examples/code-review.workflow)
fans out to six independent reviewers and combines their structured findings.
Run `bun examples/code-review-workflow.ts --demo examples/review.workflow` to
exercise the graph with a scripted adapter. Pass a file without `--demo` to use
a configured Codex CLI. The example prints Markdown by default, accepts `--json`
for the report data, and exposes the graph through `--plan`.

## Code structure

- [Package entry](src/index.ts) exposes the four application primitives and links their public
  types directly to the modules that define them. [TypeScript configuration](tsconfig.json)
  checks `src`, including tests, with Bun and Node types. The [package manifest](package.json)
  declares the package entries and the no-emit build and typecheck scripts.
- [Agent calls](src/agent.ts) choose between fresh execution and journal replay, and record
  the outcome of journaled calls. [Fresh execution](src/agent-execution.ts) owns the SDK
  session from creation through release. [Output schemas](src/output-schema.ts) prepare the
  request schema and validate fresh and replayed results.
- [Parallel](src/parallel.ts) starts independent callbacks. [Pipeline](src/pipeline.ts)
  advances each input through its own typed stage chain.
- [Workflow](src/workflow.ts) opens the run, invokes the body, drains registered agent work,
  and publishes the result or failure before releasing the run. [Workflow types](src/workflow-types.ts)
  define the application contract. [Run state](src/workflow-state.ts) gives nested agent calls
  access to the active run and tracks admission, pending work and sticky failures.
- [DSL entry](src/dsl/index.ts) exposes the [compiler](src/dsl/compile.ts),
  [host registry](src/dsl/host.ts), [OpenAI resolver](src/dsl/openai.ts), and [graph runner](src/dsl/run.ts).
  The [parser](src/dsl/parser.ts) captures source ranges and import declarations. The compiler
  resolves imports through the caller's resolver and inlines them. The
  [plan contract](src/dsl/plan.ts) supplies data for preview and execution.
- [Persistence](src/persistence/) holds the [target writer](src/persistence/store.ts), the
  [source reader](src/persistence/replay.ts), and the [journal](src/persistence/journal.ts).
  [Checkpoint records](src/persistence/records.ts) define the shared file layout and schemas.
  [Checkpoint file I/O](src/persistence/checkpoint-files.ts) owns atomic publication and
  checked reads. [Canonical JSON](src/persistence/json.ts) supplies copying and hashing rules.

## Adapter-facing helpers

Root exports also include three functions for adapter authors composing their
own journaled step primitives (for example `beer()` in
[`@anureo/adapter-swarm`](../adapter/swarm/README.md#anureo-compose)).
`journaledCall({ prompt, canonical, inputHookRevision?, droppedCode?,
failureCode? }, execute, revive?)` runs one memoized step with exactly the
`agent()` journal semantics: it executes unbundled outside a `runDurable()` body.
`prepareOutputSchema(schema)` turns a zod object into the canonical JSON schema
plus `parse` used by structured-output steps, and `isDroppedOutcome(error,
status)` detects drop-class turn failures that map to a journaled null result.

## Examples

Run `bun run example:compose` from the repository. The ordinary
[TypeScript example](../../examples/workflow.ts) directly imports all three
primitives and uses the Codex adapter. It requires a configured, authenticated
Codex CLI on PATH (`CODEX_BIN` can override its path). It prints every agent
input and output; each prompt requests arithmetic without tools.

For `[2, 3, 4]`, the pipeline asks the model to double then square each value, expecting
`[16, 36, 64]`. Two parallel agent calls then calculate the sum `116` and maximum `64`.
The eight agent calls each use an independent Session.

Run `bun run example:compose-persistence` and repeat with the printed run ID to
replay the saved agent results. The example uses a scripted backend, and the
resumed run opens zero new sessions.
