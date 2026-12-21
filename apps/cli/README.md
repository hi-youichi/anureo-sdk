# @anureo/cli

Command-line runner for the Anureo SDK. Run a single turn against Codex, Claude, Hermes, Pi, ACP, or Swarm. The CLI writes AHP events as JSONL or the final result as one JSON object.

> Part of the [Anureo SDK workspace](../../README.md). Workspace package; not yet published to npm.

## Usage

Requires Bun ≥ 1.4.2 plus the selected harness: the Codex (`codex`), Claude Code (`claude`) or Hermes (`hermes`) CLI installed and authenticated; Pi runs in-process with its own credentials; ACP needs any ACP-speaking executable, passed via `--command`; Grok Build (`grok`) needs the `grok` CLI plus `grok login` or `XAI_API_KEY`.

```bash
# Stream one turn's events as JSONL (default)
anureo --harness codex "Summarize the failing tests"

# Print only the final result as a single JSON object
anureo --harness claude --output result "Reply with exactly: ok"

# Read the prompt from stdin
cat task.md | anureo --harness codex -

# Resume a session captured from an earlier run's envelope sessionId
anureo --harness codex --resume <sessionId> "Continue with step 2"

# Hermes, or any ACP-speaking agent over stdio
anureo --harness hermes "List the open design questions"
anureo --harness acp --command dsh "Review this diff"

# Let Swarm decide between a direct answer and a team
anureo --harness swarm:codex --sandbox read-only "Use a team to check whether Array.map mutates the input and how it handles sparse arrays."
```

## Command reference

```
anureo [options] [prompt]          # prompt omitted or "-" reads stdin

  --harness <codex|claude|hermes|pi|acp|grok|swarm|swarm:<name>>
                                   Required; selects the adapter and client identity
  --command <exe>                  Harness executable override; required for acp
  --args <json>                    Extra harness args as a JSON array (e.g. '["agent.mjs"]')
  -C, --cd <dir>                   Working directory for the session (SessionOpenParams.cwd)
  --model <name>                   Model override, passed through to the harness
  --resume <sessionId>             Resume a session created by an earlier run
  --sandbox <read-only|workspace|full>   Tool-permission posture (see mapping below)
  --schema <file>                  JSON Schema file constraining the final message
  --output <stream|result>         stream (default): AHP event JSONL
  --compose <id>                   Run a registered Compose task with optional JSON args
  --resume-compose <id> <runId>    Resume a registered Compose task from its journal
                                   result: one final JSON object
  --review-profile                 Propose improvements after a fixed bee completes
  --review-feedback <text>         Enable profile review and provide feedback
  --verbose                        CLI diagnostics on stderr (default: silent)
  -h, -V                           Help / version
```

There are no config files, no daemon, no interactive mode, and no passthrough escape hatch. One invocation runs one turn. Session opening and submission allow 180 seconds — slow-booting ACP agents (real dsh mounts plugin bundles for ~10 s) fit comfortably. Swarm result waits have no deadline; other harnesses allow 180 seconds for the result.

### Choosing the harness

`--harness` maps to the client identity's `adapterId` and selects a workspace adapter. The AHP session model is identical across all of them — only `--sandbox` has harness-specific mappings.

| Harness | Drives | Notes |
|---|---|---|
| `codex` | `codex app-server` over stdio JSONL | |
| `claude` | the Claude Agent SDK (drives the Claude Code CLI) | |
| `hermes` | the Hermes CLI over its native RPC | `--command` overrides the executable |
| `pi` | the Pi agent in-process (`@earendil-works/pi-coding-agent`) | no process isolation: runs with this process's credentials and file rights |
| `acp` | any ACP-speaking agent over stdio | `--command` required; script agents and Windows `.cmd` shims pass the interpreter plus entry script: `--command node --args '["agent.mjs"]'` |
| `grok` | Grok Build over ACP (`grok --no-auto-update agent --no-leader stdio`) | `--command` overrides the executable; `--args` adds agent flags before the `stdio` mode. Standard ACP features only |
| `swarm:<name>` | [Swarm adapter](../../packages/adapter/swarm/README.md) with one Client for the named backend | Choose `codex`, `claude`, `hermes`, `pi`, `acp`, or `grok`. `swarm` is shorthand for `swarm:codex`. `--command` and `--args` follow the selected backend's rules. |

The `ahp` protocol adapter (WebSocket, host-to-host) is intentionally not exposed: it is an embedding transport for SDK hosts, not a local harness.

### Run a registered Compose task

Install the CLI and Swarm adapter in the project so the registration file can
resolve the Swarm authoring entry point.

```sh
npm install @anureo/cli @anureo/adapter-swarm
```

Save the registration in `.anureo/compose/greet.mjs`.

```js
import { beer } from '@anureo/adapter-swarm/compose'

export default {
  id: 'greet',
  description: 'Ask one bee to write a greeting',
  revision: '1',
  run: async ({ name }, { client, cwd }) =>
    ({ greeting: await beer(`Write a greeting for ${name}.`, { client, cwd }) }),
}
```

Run the task with a configured Swarm backend, such as an authenticated Codex CLI.
The result's `text` field contains JSON with the `runId`. Pass that ID
alongside the registration ID to resume. To resume again from the latest
progress, use the previous result's `journalRunId` when present. Use `-` as
the prompt to read JSON arguments from stdin.

```sh
npx anureo --harness swarm --output result --compose greet '{"name":"Ada"}'
run_id='paste-the-run-id-here'
npx anureo --harness swarm --output result --resume-compose greet "$run_id"
```

The CLI reads registrations from the working directory and `~/.anureo/compose/`.
Project files win when IDs match. Run journals live in `.anureo/compose-runs/`
under the project root. In a Swarm session, use `/compose list`,
`/compose run greet {"name":"Ada"}`, or `/compose resume greet <runId>`.
See the [Compose migration guide](../../docs/workflow/migrate-to-compose.md)
for legacy aliases and recovery behavior.

### Run a Workflow DSL file

Save this workflow as `.anureo/compose/read.workflow` in your workspace.

```text
workflow read(path: Path): Text {
  step document = code readText(path: path)
  return document.text
}
```

Run it with a configured backend. This example reads `README.md` in the workspace.

```sh
printf '%s' '{"path":"README.md"}' | npx anureo workflow run .anureo/compose/read.workflow --harness codex --input -
```

`--input <file>` reads a JSON object from disk. Use `--input -` for stdin or omit
it to pass `{}`. Both the workflow path and the input file resolve relative to the
working directory selected by `--cd`. Put the entry file directly inside
`.anureo/compose/`. It can [import workflows](../../packages/compose/README.md#importing-workflows)
from that directory tree.

The command runs locally. Leave `harness` unset on agent steps to use the backend
selected by `--harness`. The command checks the workflow and its imports before
launching the backend. The default output is
a single JSON result. The workflow result is in the Compose run item's
`extensions.swarm.compose.workflow.result` field. Use `--output stream` for
JSONL events with step progress. `Ctrl+C` interrupts the run and exits with code
`130`. Each invocation starts a fresh workflow run.

For a workflow with `llm` steps, pass `--llm-chat-base-url <url>` to use an
OpenAI-compatible Chat Completions endpoint that supports structured JSON
Schema output. The CLI receives tokens as a stream and validates the assembled
JSON before the next step runs. Specify the model in each LLM step. A step's `baseUrl`, when
present, must match the CLI option. If the step uses `apiKeyRef: "modelgate"`,
set `ANUREO_LLM_API_KEY_MODELGATE` in the process environment. The key variable
uses the uppercased reference, which can contain letters, digits, and underscores.

### Fixed Swarm bees

Store reusable bee profiles as UTF-8 YAML files (`<id>.yaml`) in `~/.anureo/bees/` or `<project>/.anureo/bees/`. Swarm starts at the CLI working directory (`--cd`, if supplied) and uses the nearest ancestor marked by a `.git` directory or file. In a plain directory it uses the working directory itself.

When asked to create a reusable profile, the main assistant saves general methods reusable across projects in the user directory, and repository-specific architecture, conventions, commands or domain rules in the project directory. It honors an explicit destination, keeps project details out of user profiles, and prefers project scope when cross-project reuse is uncertain. The CLI supplies both absolute storage directories even before they exist. The main assistant performs authorized file writes itself; `bee_create` only creates an instance from a loaded profile. New or changed files are loaded by the next CLI invocation.

Save this example as `.anureo/bees/tester.yaml`:

```yaml
name: Test engineer
description: Reviews regression tests and edge cases
instructions: List missing assertions and suggest reproducible test cases.
```

The filename provides the profile ID. Both origins remain available when IDs match. Without an explicit scope, the project profile takes precedence over the entire user profile; fields are not merged. Set `model` to a model on the selected backend and optionally `effort` to a supported effort ID, or omit them for backend defaults. Fixed bees cannot override these settings at creation. Swarm can select profiles automatically or accept an explicit assignment at the start of the prompt:

```bash
anureo --harness swarm:codex --sandbox read-only "@tester Review the current diff for missing regression tests."
anureo --harness swarm:codex --sandbox read-only "@user/tester Review using my reusable profile."
anureo --harness swarm:codex --sandbox read-only "@project/tester Review using the project profile."
```

Explicit `@user/<id>` and `@project/<id>` selections fail if that origin is absent; they never fall back. `@<id>` prefers the project profile, then the user profile. `--verbose` prints all discovered profiles with scoped names and paths to stderr. Assignment events include the resolved `profileId`, `profileScope`, `profileSource` and `sourceFile` under `extensions.swarm`.

Swarm also saves a fixed Bee when a temporary Bee finishes its assignments on a backend that supports completed-turn fork and resume. Use the same working directory, backend, and sandbox for another invocation, then start the prompt with the generated `@project/bee-…` ID to continue on the fork. Generated profiles and their native session bindings live under `~/.anureo/fixed-bee-sessions/`.

### Swarm model selection

Swarm automatically discovers models for Codex, Claude, and Pi using the selected executable/configuration and working directory, then includes the normalized directory in main instructions. Discovery connections are released by their owner. Unsupported discovery (including ACP and Hermes) or a failed query leaves the catalog unavailable and preserves backend-default execution; `--verbose` reports query failures on stderr. Hidden models are omitted from the main catalog display. The main assistant may choose an exact model with `bee_create({ role, name, model })`; fixed bees use their profile model. `--model` continues to select the main model. See [Swarm model selection](../../packages/adapter/swarm/README.md#model-selection) for catalog policies and lifecycle behavior.

Codex discovery preserves native descriptions, input modalities, supported effort IDs/descriptions, default effort and service tiers. Claude discovery retains supported effort levels when provided; Pi discovery preserves its native thinking-level IDs as effort options. These are picker metadata; catalog defaults do not override the backend's configured execution settings.

The main assistant can explicitly select effort with `bee_create({ role, name, model, effort: 'low', selectionReason })`. The CLI configures the mapping automatically for Codex/Claude (`config.effort`) and Pi (`config.thinkingLevel`), including when model discovery fails. ACP/Hermes have no configured effort mapping and reject explicit effort. Known model effort lists are checked before creation; otherwise the backend validates support. Omitted effort retains the backend default; `recommendedEffort` is advice and is not applied automatically. Temporary bees keep their effort for their lifetime, and fixed bees use the optional `effort` in their profile JSON. Main Session config is never inherited by members. Reports expose `requestedEffort` and `effortSource`; these record requests, not observed native settings. This adds no top-level CLI effort flag for the main assistant.

To add your own model selection advice, save UTF-8 JSON in `~/.anureo/model-guidance.json` for cross-project use or `<project>/.anureo/model-guidance.json` for project policy. Project-root discovery follows the same nearest-Git-ancestor rule as profiles. Files are read once at startup in Swarm mode. For example:

```json
{
  "version": 1,
  "backends": {
    "codex": {
      "gpt-6.1-sol": {
        "summary": "Preferred for this project's ordinary code reviews.",
        "relativeCost": "unknown",
        "preferredTasks": ["Code review", "Routine debugging"],
        "limitations": ["No project benchmark yet; verify findings"],
        "source": "Project maintainer recommendation",
        "reviewedAt": "2026-11-17"
      }
    }
  }
}
```

The [common-model example](examples/model-guidance.json) includes application recommendations for three Codex models based on native picker descriptions. Review it before copying it into either location; it is not loaded automatically and contains no measured results or price rankings. Native descriptions are available without a guidance file.

Entries match the selected CLI backend name (`codex`, `claude`, `pi`, `hermes`, or `acp`) and exact model ID. The executable's discovered catalog remains authoritative for listing availability; a guidance entry never adds a missing model or replaces native capabilities. Each project entry replaces the entire matching user entry, including its provenance; unrelated entries remain. Set an entry to `null` to remove inherited advice. Advice on unknown model IDs is retained only in configuration and omitted from the live catalog. Known relative cost tiers (`low`, `medium`, `high`) require a `comparisonGroup` naming the billing environment; `unknown` needs no group. See the linked Swarm guide for all guidance fields and limits.

Missing files are allowed. Malformed files, invalid advice or a recommendation for an effort absent from a discovered model fail startup with an error; guidance errors do not silently become discovery failures. Each file is limited to 2 MiB. When a backend has visible guidance, temporary `bee_create` requires `selectionReason`, including for default-model fallbacks. Creation, task reports and member events retain that reason and a content revision for the explicitly chosen model's guidance, when present. They record requested settings, not the actual provider model. The main assistant continues to choose models; the CLI adds no automatic router or price lookup.

### Profile review

```bash
anureo --harness swarm:codex --sandbox read-only --review-feedback "Include the rollback assertions." "@tester Review the migrations."
```

Use `--review-profile` for a review based on the completed assignment alone. Swarm forks the member's completed turn and appends a review request. The CLI writes the foreground answer to stdout and finishes pending reviews before exit. It reports the review outcome and the backend's `cacheRead` count, when available, on stderr.

Validated candidates are saved under the project root at `.anureo/evolution/<user|project>/<profile-id>/proposals/<id>.json`. Each includes the exact `sourceFile` and `profileSource`, baseline instructions hash, patch, proposed instructions, evidence and a check for a future task. Existing unscoped proposal files remain in their original locations. Edit the profile file with a candidate you decide to adopt.

### Controlling tool permissions

`--sandbox` is available with Codex and Claude backends, including `swarm:codex` and `swarm:claude`. Claude's `acceptEdits` auto-approves file edits and can still emit an `interaction/requested` event for a command.

| CLI value | Codex | Claude |
|---|---|---|
| `read-only` | `sandbox=read-only` | `permission-mode=plan` |
| `workspace` | `sandbox=workspace-write` | `permission-mode=acceptEdits` |
| `full` | `danger-full-access`, approval never | `permission-mode=bypassPermissions` |

### Structured output

`--schema` passes a JSON Schema file to the turn's output schema. Codex's strict-mode requirement (`additionalProperties: false` at every object level) is enforced by the codex adapter, not re-validated by the CLI; an invalid schema surfaces as a failed turn. The final agent message text carries the schema-conforming JSON string.

### Stdout contract

**stdout is always pure JSONL — parse every line as JSON, skip nothing.** Harness stderr noise is absorbed by the adapters (codex stderr is folded into diagnostic codes) and republished as `notice` events. CLI diagnostics go to stderr, and only with `--verbose`.

`--output stream` (default) prints one AHP envelope per line:

```jsonl
{"sessionId":"5f0a…","streamId":"s1","seq":0,"timestamp":"2026-11-16T10:00:00.000Z","type":"session/state","payload":{"binding":{...},"capabilities":{...},"state":{...}}}
{"type":"turn/started","payload":{"turnId":"…","nativeTurnId":"…"}}
{"type":"item/started","payload":{"item":{"type":"agentMessage","id":"item_0","text":"…"}}}
{"type":"item/completed","payload":{"item":{"type":"toolCall","id":"item_1","kind":"command","title":"echo hi","status":"completed"}}}
{"type":"usage/updated","payload":{"provider":"openai","scope":"turn","source":"native","input":82922,"cachedRead":74240,"output":273}}
{"type":"turn/completed","payload":{"turnId":"…","status":"completed","usage":{...}}}
```

Every line carries the full `SourceEnvelope` (`sessionId`, `streamId`, `seq`, `timestamp`) alongside `type`/`payload`; it is shown once above and omitted afterwards for readability.

Every line's envelope carries `sessionId`; that value is what `--resume` takes. The first event type is harness-dependent (codex and claude open with `session/state`; hermes may start at `submission/status`), so read the session id from the envelope, not from a fixed position. A failed turn ends with a `turn/completed` whose `status` is `failed` and whose `error` is a `HarnessError`. Permission requests appear as `interaction/requested` events; the CLI registers no handlers, so the SDK denies them — this is the intended closed loop for single-shot runs.

`--output result` prints exactly one JSON object — the turn's `TurnResult` plus binding and status:

```json
{"binding":{...},"status":"completed","text":"ok","items":[...],"usage":{...}}
```

### Exit codes

| Code | Meaning |
|---|---|
| `0` | Turn completed (or interrupted cleanly) |
| `2` | Turn failed, or the CLI could not start (bad flags, harness missing, session not found) |

Identical in both output modes.

## Native output mapping

The events you see per harness, as a verification contract. The mapping lives in the adapters; this table is what the CLI output must satisfy. Only codex and claude have CLI-level tables here — hermes, pi and acp mappings are owned and exercised by their adapters' conformance tests.

| Codex native event | AHP output |
|---|---|
| `thread.started` | first-line `session/state` (thread id → nativeRef) |
| `turn.started` | `turn/started` |
| `item.started/completed` `agent_message` | `item/*` agentMessage item |
| `item.*` `command_execution` | `item/*` toolCall item (command kind) |
| `turn.completed` `usage` | `usage/updated` + `turn/completed` |
| `turn.failed` / `error` | `turn/completed` status=failed |

| Claude native message | AHP output |
|---|---|
| `system/init` | first-line `session/state` |
| assistant content `text` | `item/*` agentMessage item |
| assistant content `thinking` | `item/*` reasoning item |
| assistant `tool_use` + user `tool_result` | one `item/*` toolCall item |
| `stream_event` deltas | `item/delta` |
| `rate_limit_event` / `system:status` | `notice` |
| `result` | `turn/completed` (usage/modelUsage → Usage) |

## Code structure

- [`bin/anureo.ts`](bin/anureo.ts) — executable entry; delegates to `runCli`.
- [`src/cli.ts`](src/cli.ts) — argument parsing/validation and help text; owns no client lifecycle.
- [`src/run.ts`](src/run.ts) — client assembly (adapter selection, identity, sandbox mapping) and turn execution.
- [`src/workflow-file.ts`](src/workflow-file.ts) — workspace file validation, DSL diagnostics, and the workflow turn submission.
- [`src/models.ts`](src/models.ts) — backend-specific model ID normalization and discovery-failure handling for Swarm instructions.
- [`src/model-guidance.ts`](src/model-guidance.ts) — user/project model advice loading, whole-entry precedence and overlays onto discovered models.
- [`src/profiles.ts`](src/profiles.ts) — user and project profile discovery and precedence.
- [`src/profile-review.ts`](src/profile-review.ts) — atomic writes for project profile proposals.
- [`src/project.ts`](src/project.ts) — event → JSONL projection for stream mode and the single-object writer for result mode.

The CLI follows the workspace apps' conventions: injected `CliDependencies` (stdout/stderr/factories) for tests, `parseArgs` from `node:util`, exit codes 0/2.
