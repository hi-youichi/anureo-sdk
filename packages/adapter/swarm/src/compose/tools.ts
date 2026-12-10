// MCP tool surface for Compose runs. Legacy calls translate at the dispatch boundary.
import { HarnessSdkError } from '@anureo/sdk'
import { validateJsonSchema, type JsonSchema } from '@anureo/protocol'
import type { Tool } from '@modelcontextprotocol/sdk/types.js'

const string = { type: 'string', minLength: 1, maxLength: 16000 } as const
const slug = { type: 'string', pattern: '^[a-z][a-z0-9-]{0,39}$' } as const
const runId = { type: 'string', minLength: 1, maxLength: 128 } as const
const timeout = { type: 'integer', minimum: 0, maximum: 30000, description: 'Optional bounded wait for a terminal status; 0 or omitted returns the current snapshot.' } as const
const source = { type: 'string', minLength: 1, maxLength: 32768, description: 'The complete Workflow DSL program.' } as const

/** Main-agent Compose tools, served beside the bee_* tools on anureo-swarm. */
export const COMPOSE_TOOLS: Tool[] = [
  {
    name: 'compose_list',
    description: 'List registered Compose tasks, their descriptions and argument schemas. Use a listed id with compose_run.',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'compose_run',
    description: 'Start a registered Compose task when it fits the user request. Returns runId immediately. Wait for a terminal compose_status before giving the final answer. Use resumeFrom to reuse completed steps from a prior journal.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        composeId: slug,
        args: { type: 'object', description: 'JSON arguments validated against the registered task schema.' },
        resumeFrom: { type: 'string', minLength: 1, maxLength: 128, description: 'Prior runId whose completed steps should be reused from the journal.' },
      },
      required: ['composeId'],
    },
  },
  {
    name: 'compose_status',
    description: 'Read one run: status, step counts, taskIds and bounded result. Optional timeoutMs waits for a terminal status like bee_wait. Statuses: running, completed, incomplete, failed, interrupted.',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: { type: 'object', additionalProperties: false, properties: { runId, timeoutMs: timeout }, required: ['runId'] },
  },
]

const DSL_TOOLS: Tool[] = [
  {
    name: 'compose_dsl_catalog',
    description: 'List the available Workflow DSL actions, port types and the operationScope for starting a run in this turn.',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'compose_dsl_validate',
    description: 'Compile a workflow you designed and return its graph, inputs or source diagnostics.',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: { type: 'object', properties: { source }, required: ['source'], additionalProperties: false },
  },
  {
    name: 'compose_dsl_run',
    description: 'Start an authorized workflow from inline DSL. Use compose_status with the returned runId and wait for a terminal result.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['source', 'args', 'operationKey'],
      properties: {
        source,
        args: { type: 'object', description: 'Values for the workflow inputs, or {} for a workflow without inputs.' },
        operationKey: { type: 'string', minLength: 1, maxLength: 256, description: '<operationScope>:<nonce>. Retry with the same key and arguments.' },
      },
    },
  },
]

/** Advertise the capabilities provided by the host to the main agent. */
export function mainComposeTools(fileExecution: boolean, workflowAuthoring = false): readonly Tool[] {
  if (!fileExecution) return workflowAuthoring ? [...COMPOSE_TOOLS, ...DSL_TOOLS] : COMPOSE_TOOLS
  const run = COMPOSE_TOOLS[1]!
  return [COMPOSE_TOOLS[0]!, {
    ...run,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    description: 'Start a registered Compose by composeId or execute a Compose file by path. Call this directly after writing the file. Returns runId; wait for a terminal compose_status before giving the final answer. Use resumeFrom to resume a prior journal.',
    inputSchema: {
      ...run.inputSchema,
      required: [],
      properties: {
        ...run.inputSchema.properties,
        path: { type: 'string', minLength: 1, maxLength: 1024, description: 'Workspace-relative TypeScript or JavaScript file, e.g. .anureo/compose/review.ts.' },
      },
      oneOf: [{ required: ['composeId'] }, { required: ['path'] }],
    },
  }, COMPOSE_TOOLS[2]!, ...(workflowAuthoring ? DSL_TOOLS : [])]
}

/** Member Compose tools, served per bee on anureo-swarm-member. */
export const MEMBER_COMPOSE_TOOLS: Tool[] = [
  COMPOSE_TOOLS[0],
  {
    ...COMPOSE_TOOLS[1],
    description: 'Start a registered Compose task with JSON arguments and return its runId. Wait for a terminal compose_status before returning your assignment.',
  },
  COMPOSE_TOOLS[2],
  {
    name: 'compose_send',
    description: 'Send supplemental information to a step task of a run you started. currentTurn requires atomic steering; nextAssignment queues data for that bee\'s next assignment within the same run and is rejected when the run ends.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { taskId: { type: 'string', minLength: 1, maxLength: 16000 }, message: string, delivery: { type: 'string', enum: ['currentTurn', 'nextAssignment'] } },
      required: ['taskId', 'message', 'delivery'],
    },
  },
]
export const MEMBER_SERVER_NAME = 'anureo-swarm-member'

/** Validate tool arguments against the same immutable schema advertised to the model. */
export function parseComposeTool(name: string, input: unknown, tools: readonly Tool[]) {
  const legacy = name.startsWith('workflow_')
  const canonical = legacy ? name.replace('workflow_', 'compose_') : name
  const tool = tools.find(entry => entry.name === canonical)
  if (!tool) throw new HarnessSdkError('SWARM_INVALID_ARGUMENTS')
  let args = input ?? {}
  if (legacy && canonical === 'compose_run') {
    if (typeof args !== 'object' || Array.isArray(args) || !('workflowId' in args) || 'composeId' in args || 'path' in args) {
      throw new HarnessSdkError('SWARM_INVALID_ARGUMENTS')
    }
    const { workflowId, ...rest } = args
    args = { ...rest, composeId: workflowId }
  }
  if (!validateJsonSchema(tool.inputSchema as unknown as JsonSchema, args)) throw new HarnessSdkError('SWARM_INVALID_ARGUMENTS')
  return { name: canonical, legacy, args: args as Record<string, unknown> }
}
