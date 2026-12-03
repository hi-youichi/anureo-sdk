# @anureo/workflow

This package preserves the original Workflow imports for Anureo Compose. It
re-exports the same implementation from the matching version of
[`@anureo/compose`](../compose/README.md).

```ts
import { agent, workflow } from '@anureo/workflow'
```

`workflow` is an alias for `runDurable`. The original `WorkflowOptions`,
`WorkflowContext`, and `WorkflowResult` type names remain available. See the
[migration guide](../../docs/workflow/migrate-to-compose.md) for package
versions, CLI aliases, and journal compatibility.

## Code structure

The [package entry](src/index.ts) re-exports the Compose entry point and
defines the compatibility aliases.
