import { randomUUID } from 'node:crypto'
import { HarnessSdkError, sdkError } from '@anureo/sdk'
import { canonicalJson } from '../persistence/json'
import { compiledGraph, type CompiledGraph } from './compile'
import { hostBindings, validatePorts, type HostBindings, type RegisteredAction, type WorkflowHost } from './host'
import type { CompiledWorkflow, JsonValue, PortValues } from './plan'

export type RunStatus = 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unknown'
export type NodeStatus = RunStatus | 'pending' | 'skipped'

export interface NodeState {
  readonly status: NodeStatus
  readonly code?: string
}

export type RunEvent = Readonly<{ runId: string; seq: number }> & (
  | Readonly<{ kind: 'node'; nodeId: string; state: NodeState }>
  | Readonly<{ kind: 'run'; status: RunStatus }>
)

export interface RunSnapshot {
  readonly seq: number
  readonly status: RunStatus
  readonly nodes: Readonly<Record<string, NodeState>>
}

export type RunResult =
  | { readonly status: 'succeeded'; readonly value: JsonValue }
  | { readonly status: 'failed' | 'cancelled' | 'unknown' }

export interface WorkflowRun {
  readonly runId: string
  /** Settles after all started handlers have returned and the final state has been published. */
  readonly result: Promise<RunResult>
  snapshot(): RunSnapshot
  /** Subscribe to future events. Buffer events until a snapshot is applied, then use its sequence. */
  subscribe(listener: (event: RunEvent) => void): () => void
  /** Stop new dispatches and signal running code handlers. Running agents await settlement. */
  cancel(): void
  readNodeOutputs(nodeId: string): PortValues | undefined
}

type NodeOutcome = { status: 'succeeded'; outputs: PortValues }
  | { status: 'failed' | 'unknown'; code: string }
  | { status: 'cancelled' }

/** Validate the host and inputs synchronously, then schedule a fresh in-memory DAG run. */
export function runWorkflow(
  workflow: CompiledWorkflow,
  input: unknown,
  host: WorkflowHost,
  { maxConcurrency }: { maxConcurrency: number },
): WorkflowRun {
  const graph = compiledGraph(workflow)
  const bindings = hostBindings(host)
  if (!graph || !bindings) throw new HarnessSdkError('DSL_INVALID_RUN', 'Expected a compiled workflow and a registered host.')
  if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1) {
    throw new HarnessSdkError('DSL_INVALID_RUN', 'maxConcurrency must be a positive integer.')
  }
  const { plan } = workflow
  const hostTypes = new Map(host.catalog.types.map(type => [type.id, type.schema]))
  for (const type of plan.types) {
    const schema = hostTypes.get(type.id)
    if (schema === undefined || canonicalJson(schema) !== canonicalJson(type.schema)) {
      throw new HarnessSdkError('DSL_CATALOG_MISMATCH', `Type '${type.id}' differs from the compiled plan.`)
    }
  }
  const actions = new Map(plan.nodes.map(node => {
    const action = bindings.actions.get(node.action)
    const expected = { id: node.action, kind: node.kind, inputs: node.inputs, outputs: node.outputs }
    if (!action || canonicalJson(action.spec) !== canonicalJson(expected)) {
      throw new HarnessSdkError('DSL_CATALOG_MISMATCH', `Action '${node.action}' differs from the compiled plan.`)
    }
    return [node.id, action] as const
  }))
  const parameters = validatePorts(input, plan.inputs, bindings.types, 'DSL_INVALID_INPUT')
  return startRun(workflow, graph, bindings, actions, parameters, maxConcurrency)
}

function startRun(
  { plan }: CompiledWorkflow,
  graph: CompiledGraph,
  host: HostBindings,
  actions: ReadonlyMap<string, RegisteredAction>,
  parameters: PortValues,
  maxConcurrency: number,
): WorkflowRun {
  const runId = randomUUID()
  const abort = new AbortController()
  const pendingState: NodeState = Object.freeze({ status: 'pending' })
  const states = new Map(plan.nodes.map(node => [node.id, pendingState]))
  const outputs = new Map<string, PortValues>()
  const remaining = new Map(plan.nodes.map(node => [node.id, graph.predecessors.get(node.id)!.size]))
  const ready = plan.nodes.filter(node => remaining.get(node.id) === 0).map(node => node.id)
  const listeners = new Set<(event: RunEvent) => void>()
  const events: RunEvent[] = []
  let emitting = false
  let active = 0
  let terminal = 0
  let next = 0
  let seq = 0
  let status: RunStatus = 'running'
  let complete!: (result: RunResult) => void
  const result = new Promise<RunResult>(resolve => { complete = resolve })

  function transition(nodeId: string, state: NodeState): void {
    const snapshot = Object.freeze(state)
    states.set(nodeId, snapshot)
    if (state.status !== 'running') terminal++
    events.push(Object.freeze({ runId, seq: ++seq, kind: 'node', nodeId, state: snapshot }))
  }

  // Callbacks can cancel or unsubscribe. Deliver nested events after the current event.
  function publish(): void {
    if (emitting) return
    emitting = true
    for (const event of events) {
      for (const listener of [...listeners]) {
        if (!listeners.has(listener)) continue
        try { listener(event) }
        catch { /* Observers do not own execution. */ }
      }
    }
    events.length = 0
    emitting = false
  }

  function finalize(): void {
    if (status !== 'running' || terminal !== states.size || active !== 0) return
    const settled = new Set([...states.values()].map(state => state.status))
    status = settled.has('unknown') ? 'unknown'
      : settled.has('failed') ? 'failed'
      : settled.has('cancelled') ? 'cancelled' : 'succeeded'
    events.push(Object.freeze({ runId, seq: ++seq, kind: 'run', status }))
    complete(Object.freeze(status === 'succeeded'
      ? { status, value: outputs.get(plan.result.from.node)![plan.result.from.port]! }
      : { status }))
  }

  async function execute(nodeId: string): Promise<NodeOutcome> {
    try {
      abort.signal.throwIfAborted()
      const action = actions.get(nodeId)!
      const entries = [...graph.incoming.get(nodeId)!].map(([port, { source }]) => {
        if ('input' in source) return [port, parameters[source.input]!]
        if ('literal' in source) return [port, source.literal]
        return [port, outputs.get(source.node)![source.port]!]
      })
      const values = validatePorts(Object.fromEntries(entries), action.spec.inputs, host.types, 'DSL_INVALID_STEP_INPUT')
      abort.signal.throwIfAborted()
      const raw = await action.invoke(values, { runId, nodeId, signal: abort.signal })
      return { status: 'succeeded', outputs: validatePorts(raw, action.spec.outputs, host.types, 'DSL_INVALID_STEP_OUTPUT') }
    } catch (cause) {
      if (abort.signal.aborted && cause === abort.signal.reason) return { status: 'cancelled' }
      let failure: HarnessSdkError
      try { failure = sdkError(cause, 'DSL_STEP_FAILED') }
      catch { failure = new HarnessSdkError('DSL_STEP_FAILED') }
      return { status: failure.outcomeUnknown ? 'unknown' : 'failed', code: failure.code }
    }
  }

  function settle(nodeId: string, outcome: NodeOutcome): void {
    if (outcome.status === 'succeeded') {
      outputs.set(nodeId, outcome.outputs)
      transition(nodeId, { status: 'succeeded' })
      for (const successor of graph.successors.get(nodeId)!) {
        const count = remaining.get(successor)! - 1
        remaining.set(successor, count)
        if (count === 0) ready.push(successor)
      }
    } else {
      transition(nodeId, { status: outcome.status, ...('code' in outcome && { code: outcome.code }) })
      const blocked = [...graph.successors.get(nodeId)!]
      for (const successor of blocked) {
        if (states.get(successor)!.status !== 'pending') continue
        transition(successor, { status: 'skipped', code: 'DSL_UPSTREAM_FAILED' })
        for (const descendant of graph.successors.get(successor)!) blocked.push(descendant)
      }
    }
    active--
    finalize()
    publish()
    pump()
  }

  function pump(): void {
    while (!abort.signal.aborted && next < ready.length && active < maxConcurrency) {
      const nodeId = ready[next++]!
      if (states.get(nodeId)!.status !== 'pending') continue
      active++
      transition(nodeId, { status: 'running' })
      publish()
      void execute(nodeId).then(outcome => settle(nodeId, outcome))
    }
    finalize()
    publish()
  }

  queueMicrotask(pump)
  return Object.freeze({
    runId, result,
    snapshot: () => Object.freeze({ seq, status, nodes: Object.freeze(Object.fromEntries(states)) }),
    readNodeOutputs: (nodeId: string) => outputs.get(nodeId),
    subscribe(listener: (event: RunEvent) => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    cancel() {
      if (status !== 'running' || abort.signal.aborted) return
      for (const [nodeId, state] of states) {
        if (state.status === 'pending') transition(nodeId, { status: 'cancelled' })
      }
      abort.abort()
      finalize()
      publish()
    },
  })
}
