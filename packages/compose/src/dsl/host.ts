import type { JsonObject } from '@anureo/protocol'
import { HarnessSdkError } from '@anureo/sdk'
import { z } from 'zod'
import { executeAgent, prepareAgentCall, type AgentOptions } from '../agent-execution'
import { prepareOutputSchema } from '../output-schema'
import { canonicalJson, freezeJson, jsonCopy } from '../persistence/json'
import { isIdentifier } from './ast'
import { registeredName, type ActionId, type ActionSpec, type DslCatalog, type InputPort, type OutputPort, type PortValues, type TypeId } from './plan'

export interface StepContext {
  readonly runId: string
  readonly nodeId: string
  readonly signal: AbortSignal
}

export type ActionBinding =
  | (ActionSpec & { kind: 'code'; invoke(input: PortValues, context: StepContext): unknown })
  | (ActionSpec & {
      kind: 'agent'
      prompt(input: PortValues): string
      /** `input` holds the validated input ports, so the host can choose the client or backend per step. */
      options(context: StepContext, input: PortValues): Omit<AgentOptions, 'schema'>
    })

export interface DslRegistry {
  readonly types: readonly { readonly id: TypeId; readonly schema: z.ZodType }[]
  readonly actions: readonly ActionBinding[]
}

export interface WorkflowHost {
  readonly catalog: DslCatalog
}

export interface RegisteredAction {
  readonly spec: ActionSpec
  readonly invoke: (input: PortValues, context: StepContext) => unknown
}

export interface HostBindings {
  readonly actions: ReadonlyMap<ActionId, RegisteredAction>
  readonly types: ReadonlyMap<TypeId, z.ZodType>
}

const hosts = new WeakMap<WorkflowHost, HostBindings>()
export const hostBindings = (host: WorkflowHost): HostBindings | undefined => hosts.get(host)

function invalidRegistry(message: string): never {
  throw new HarnessSdkError('DSL_INVALID_REGISTRY', message)
}

function claimName(id: string, names: Set<string>) {
  const name = registeredName(id)
  if (!name || names.has(name)) invalidRegistry(`Expected a unique versioned registration ID, received '${id}'.`)
  names.add(name)
}

/** Register portable JSON contracts and the host-only handlers that implement them. */
export function createDslHost(registry: DslRegistry): WorkflowHost {
  const types = new Map<TypeId, z.ZodType>()
  const typeNames = new Set<string>()
  const descriptions = registry.types.map(({ id, schema }) => {
    claimName(id, typeNames)
    try {
      // Reuse Compose's portability checks, including its constraints on nested fields.
      prepareOutputSchema(z.strictObject({ value: schema }))
      const description = jsonCopy(structuredClone(z.toJSONSchema(schema, { target: 'draft-7', io: 'output' }))) as JsonObject
      types.set(id, schema)
      return { id, schema: description }
    } catch { return invalidRegistry(`Unsupported schema for '${id}'.`) }
  })

  const actions = new Map<ActionId, RegisteredAction>()
  const actionNames = new Set<string>()
  for (const action of registry.actions) {
    const { id, kind } = action
    claimName(id, actionNames)
    let spec: ActionSpec
    try { spec = freezeJson(jsonCopy({ id, kind, inputs: action.inputs, outputs: action.outputs })) }
    catch { return invalidRegistry(`Ports for '${id}' must contain only JSON data.`) }
    checkPorts(spec.inputs, types, id)
    checkPorts(spec.outputs, types, id)
    for (const port of spec.inputs) {
      if (typeof port.required !== 'boolean' || (port.required && Object.hasOwn(port, 'default'))) {
        invalidRegistry(`Invalid requirement or default for '${id}.${port.id}'.`)
      }
      if (!port.required && Object.hasOwn(port, 'default')) {
        checkValue(port.default, types.get(port.type)!, 'DSL_INVALID_REGISTRY', port.id)
      }
    }

    if (action.kind === 'code') {
      const { invoke } = action
      if (typeof invoke !== 'function') invalidRegistry(`Expected a function for '${id}'.`)
      actions.set(id, { spec, invoke })
      continue
    }
    if (action.kind !== 'agent' || typeof action.prompt !== 'function' || typeof action.options !== 'function') {
      invalidRegistry(`Invalid agent binding for '${id}'.`)
    }
    const schema = z.strictObject(Object.fromEntries(spec.outputs.map(port => [port.id, types.get(port.type)!])))
    try { prepareOutputSchema(schema) }
    catch { return invalidRegistry(`Unsupported agent output contract for '${id}'.`) }
    const { prompt, options } = action
    actions.set(id, {
      spec,
      async invoke(input, context) {
        const text = prompt(input)
        const prepared = prepareAgentCall({ ...options(context, input), schema })
        context.signal.throwIfAborted()
        const outcome = await executeAgent(text, prepared)
        if (outcome.status === 'dropped') throw new HarnessSdkError(outcome.error.code)
        return outcome.value
      },
    })
  }

  const catalog: DslCatalog = freezeJson(jsonCopy({
    types: descriptions, actions: [...actions.values()].map(action => action.spec),
  }))
  const host = Object.freeze({ catalog })
  hosts.set(host, { actions, types })
  return host
}

function checkPorts(ports: readonly OutputPort[], types: ReadonlyMap<TypeId, z.ZodType>, action: ActionId) {
  const names = new Set<string>()
  for (const port of ports) {
    if (!isIdentifier(port.id) || names.has(port.id)) invalidRegistry(`Invalid or duplicate port on '${action}'.`)
    if (!types.has(port.type)) invalidRegistry(`Unknown type '${port.type}' on '${action}.${port.id}'.`)
    names.add(port.id)
  }
}

function checkValue(value: unknown, schema: z.ZodType, code: string, port: string): void {
  let valid = false
  try {
    const input = canonicalJson(value)
    const result = schema.safeParse(value)
    valid = result.success && canonicalJson(result.data) === input
  } catch { /* Runtime validators report only the contract and port. */ }
  if (!valid) throw new HarnessSdkError(code, `Value for '${port}' does not match its contract.`)
}

export function validatePorts(
  value: unknown,
  ports: readonly (InputPort | OutputPort)[],
  types: HostBindings['types'],
  code: string,
): PortValues {
  let copy: unknown
  try { copy = jsonCopy(value) }
  catch { throw new HarnessSdkError(code, 'Expected JSON data at the port boundary.') }
  if (!copy || typeof copy !== 'object' || Array.isArray(copy)) {
    throw new HarnessSdkError(code, 'Expected an object keyed by port name.')
  }
  const values = copy as Record<string, PortValues[string]>
  const expected = new Set(ports.map(port => port.id))
  for (const key of Object.keys(values)) {
    if (!expected.has(key)) throw new HarnessSdkError(code, `Unknown port '${key}'.`)
  }
  const entries: [string, PortValues[string]][] = []
  for (const port of ports) {
    if (Object.hasOwn(values, port.id)) {
      const item = values[port.id]!
      checkValue(item, types.get(port.type)!, code, port.id)
      entries.push([port.id, item])
    } else if ('required' in port && !port.required) {
      if (Object.hasOwn(port, 'default')) entries.push([port.id, jsonCopy(port.default!)])
    } else {
      throw new HarnessSdkError(code, `Missing value for '${port.id}'.`)
    }
  }
  return freezeJson(Object.fromEntries(entries))
}
