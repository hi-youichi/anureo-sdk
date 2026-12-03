# Migrate to Anureo Compose

Anureo Compose combines agent calls in TypeScript, with optional checkpoints
and replay of completed steps. Upgrade the Anureo packages in your application
to the same release, starting with `0.3.17`.

| Existing entry | Compose entry |
| --- | --- |
| `@anureo/workflow` | `@anureo/compose` |
| `agent`, `parallel`, `pipeline` | Same names from `@anureo/compose` |
| `workflow(options, body)` | `runDurable(options, body)` |
| `WorkflowOptions`, `WorkflowContext`, `WorkflowResult` | `DurableRunOptions`, `DurableRunContext`, `DurableRunResult` |
| `@anureo/adapter-swarm/workflow` | `@anureo/adapter-swarm/compose` |
| `export const workflow` registration | `export default` registration |
| `--workflow <id>` | `--compose <id>` |
| `--resume-workflow <id> <runId>` | `--resume-compose <id> <runId>` |
| `/workflow list`, `/workflow run`, `/workflow resume` | `/compose list`, `/compose run`, `/compose resume` |

The entries in the first column remain supported. When one application mixes
imports from both npm packages, upgrade `@anureo/workflow` to the **same
version** as `@anureo/compose`. The forwarding package then shares the
same run context, so legacy `agent()` calls enter the journal opened by
`runDurable()`.

Keep registrations in `.anureo/workflows/` and journals in
`.anureo/workflow-runs/`. CLI project registrations still take precedence over
user registrations with the same ID. If a module provides both exports, the
named `workflow` export still takes precedence.

To resume an existing run, use its registration ID and source run ID with
`--resume-compose`. Keep the registration ID and revision for a pure rename.
`runDurable` accepts the same options, including `resumeFrom`, and returns the
same result. Completed steps replay under the existing checkpoint rules.
A prior step with an unknown outcome still requires reconciliation.

Swarm advertises `compose_list`, `compose_run`, `compose_status`, and
member-only `compose_send`. `compose_run` takes `composeId`.
Existing clients can call their original `workflow_*` names and fields
through the compatibility aliases. In conversation, describe the task normally
so the main agent can select it and wait for its result.

For a new project, follow the
[registration and CLI guide](../../apps/cli/README.md#run-a-registered-compose-task)
and the [Compose package guide](../../packages/compose/README.md).
