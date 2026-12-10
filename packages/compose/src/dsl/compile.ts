import Ajv from 'ajv'
import { freezeJson, jsonCopy } from '../persistence/json'
import { DslDiagnostic, report, type SourceSpan } from './ast'
import { parse } from './parser'
import {
  registeredName, type ActionSpec, type CompileResult, type CompiledWorkflow, type DslCatalog,
  type InputPort, type JsonValue, type PortRef, type TypeId, type WorkflowPlan,
} from './plan'

type Parsed = ReturnType<typeof parse>
type Source = PortRef | { input: string } | { literal: JsonValue }
type Binding = { source: Source; span: SourceSpan }

export interface CompiledGraph {
  readonly incoming: ReadonlyMap<string, ReadonlyMap<string, Binding>>
  readonly successors: ReadonlyMap<string, ReadonlySet<string>>
  readonly predecessors: ReadonlyMap<string, ReadonlySet<string>>
}

const graphs = new WeakMap<CompiledWorkflow, CompiledGraph>()
export const compiledGraph = (workflow: CompiledWorkflow): CompiledGraph | undefined => graphs.get(workflow)

/** Parse and validate without invoking a code function, opening a Client, or running an agent. */
export function compileWorkflow(source: string, catalog: DslCatalog): CompileResult {
  try {
    return { ok: true, workflow: compile(parse(source), catalog) }
  } catch (cause) {
    if (cause instanceof DslDiagnostic) return { ok: false, diagnostics: [cause.diagnostic] }
    throw cause
  }
}

function byRegisteredName<T extends { id: string }>(entries: readonly T[], span: SourceSpan): Map<string, T> {
  const indexed = new Map<string, T>()
  for (const entry of entries) {
    const name = registeredName(entry.id)
    if (!name || indexed.has(name)) report('DSL_INVALID_CATALOG', 'Catalog names must be unique and versioned.', span)
    indexed.set(name, entry)
  }
  return indexed
}

function compile(ast: Parsed, catalog: DslCatalog): CompiledWorkflow {
  const types = byRegisteredName(catalog.types, ast.id)
  const actions = byRegisteredName(catalog.actions, ast.id)
  const usedTypes = new Map<TypeId, DslCatalog['types'][number]>()
  const inputSpans = new Map<string, SourceSpan>()
  const inputs = new Map<string, InputPort>()
  const steps = new Map<string, { ast: Parsed['steps'][number]; spec: ActionSpec }>()
  const incoming = new Map<string, Map<string, Binding>>()
  const successors = new Map<string, Set<string>>()
  const predecessors = new Map<string, Set<string>>()
  const edgesByNode = new Map<string, WorkflowPlan['edges'][number][]>()
  const ajv = new Ajv({ addUsedSchema: false, validateFormats: false, strict: false, logger: false })

  function typeNamed(name: Parsed['output']) {
    const type = types.get(name.text)
    if (!type) report('DSL_UNKNOWN_TYPE', `Unknown type '${name.text}'.`, name)
    usedTypes.set(type.id, type)
    return type.id
  }

  for (const { name, type } of ast.inputs) {
    const first = inputSpans.get(name.text)
    if (first) report('DSL_DUPLICATE_INPUT', `Duplicate input '${name.text}'.`, name, first)
    inputSpans.set(name.text, name)
    inputs.set(name.text, { id: name.text, type: typeNamed(type), required: true })
  }
  const returnType = typeNamed(ast.output)

  for (const step of ast.steps) {
    const first = steps.get(step.id.text)
    if (first) report('DSL_DUPLICATE_STEP', `Duplicate step '${step.id.text}'.`, step.id, first.ast.id)
    const spec = actions.get(step.action.text)
    if (!spec || spec.kind !== step.kind) {
      report('DSL_UNKNOWN_ACTION', `Unknown ${step.kind} action '${step.action.text}'.`, step.action)
    }
    for (const port of [...spec.inputs, ...spec.outputs]) {
      const type = types.get(registeredName(port.type) ?? '')
      if (type?.id !== port.type) report('DSL_INVALID_CATALOG', `Unknown port type '${port.type}'.`, step.action)
      usedTypes.set(type.id, type)
    }
    steps.set(step.id.text, { ast: step, spec })
    incoming.set(step.id.text, new Map())
    successors.set(step.id.text, new Set())
    predecessors.set(step.id.text, new Set())
    edgesByNode.set(step.id.text, [])
  }

  function endpoint(ref: Parsed['result'], direction: 'inputs' | 'outputs') {
    const step = steps.get(ref.node.text)
    if (!step) report('DSL_UNKNOWN_STEP', `Unknown step '${ref.node.text}'.`, ref.node)
    const port = step.spec[direction].find(candidate => candidate.id === ref.port.text)
    if (!port) report('DSL_UNKNOWN_PORT', `Unknown port '${ref.node.text}.${ref.port.text}'.`, ref.port)
    return { ref: { node: ref.node.text, port: port.id }, type: port.type }
  }

  function bind(to: PortRef, source: Source, span: SourceSpan) {
    const ports = incoming.get(to.node)!
    const existing = ports.get(to.port)
    if (existing) {
      const [first, duplicate] = existing.span.start < span.start ? [existing.span, span] : [span, existing.span]
      report('DSL_DUPLICATE_BINDING', `Input '${to.node}.${to.port}' has multiple bindings.`, duplicate, first)
    }
    ports.set(to.port, { source, span })
  }

  function checkType(actual: TypeId, expected: TypeId, span: SourceSpan) {
    if (actual !== expected) report('DSL_TYPE_MISMATCH', `Expected '${expected}', received '${actual}'.`, span)
  }

  const bindings: WorkflowPlan['bindings'][number][] = []
  for (const step of ast.steps) {
    for (const binding of step.bindings) {
      const to = endpoint({ node: step.id, port: binding.port }, 'inputs')
      let from: WorkflowPlan['bindings'][number]['from']
      if ('name' in binding.value) {
        const name = binding.value.name
        const parameter = inputs.get(name.text)
        if (!parameter) report('DSL_UNKNOWN_INPUT', `Unknown input '${name.text}'.`, name)
        checkType(parameter.type, to.type, name)
        from = { input: name.text }
      } else {
        const type = usedTypes.get(to.type)!
        let validate
        try { validate = ajv.compile(type.schema) }
        catch { report('DSL_INVALID_CATALOG', `Invalid schema for '${type.id}'.`, binding.port) }
        if ('$async' in validate || !validate(binding.value.literal)) {
          report('DSL_INVALID_LITERAL_TYPE', `Literal does not match '${type.id}'.`, binding.value.span)
        }
        from = { literal: binding.value.literal }
      }
      bind(to.ref, from, binding.span)
      bindings.push({ to: to.ref, from, span: binding.span })
    }
  }

  const edges: WorkflowPlan['edges'][number][] = []
  for (const edge of ast.edges) {
    const from = endpoint(edge.from, 'outputs')
    const to = endpoint(edge.to, 'inputs')
    checkType(from.type, to.type, edge.to.port)
    bind(to.ref, from.ref, edge.span)
    successors.get(from.ref.node)!.add(to.ref.node)
    predecessors.get(to.ref.node)!.add(from.ref.node)
    const record = { from: from.ref, to: to.ref, span: edge.span }
    edges.push(record)
    edgesByNode.get(from.ref.node)!.push(record)
  }

  for (const [id, step] of steps) {
    for (const port of step.spec.inputs) {
      if (port.required && !incoming.get(id)!.has(port.id)) {
        report('DSL_REQUIRED_INPUT', `Missing binding for '${id}.${port.id}'.`, step.ast.id)
      }
    }
  }
  const result = endpoint(ast.result, 'outputs')
  checkType(result.type, returnType, ast.result.port)
  checkCycles(edgesByNode)

  let plan: WorkflowPlan
  try {
    plan = freezeJson(jsonCopy({
      version: 1, id: ast.id.text, inputs: [...inputs.values()], types: [...usedTypes.values()],
      nodes: [...steps].map(([id, { ast, spec }]) => ({
        id, kind: spec.kind, action: spec.id, inputs: spec.inputs, outputs: spec.outputs, span: ast.span,
      })),
      edges, bindings, result: { from: result.ref, type: returnType },
    }))
  } catch { return report('DSL_INVALID_CATALOG', 'Catalog must contain only JSON data.', ast.id) }
  const workflow = Object.freeze({ plan }) as CompiledWorkflow
  graphs.set(workflow, { incoming, successors, predecessors })
  return workflow
}

function checkCycles(edges: Map<string, WorkflowPlan['edges'][number][]>): void {
  const visiting = new Set<string>()
  const visited = new Set<string>()
  for (const id of edges.keys()) {
    if (visited.has(id)) continue
    const stack = [{ id, edges: edges.get(id)!.values() }]
    visiting.add(id)
    while (stack.length) {
      const frame = stack.at(-1)!
      const next = frame.edges.next()
      if (next.done) {
        visiting.delete(frame.id)
        visited.add(frame.id)
        stack.pop()
        continue
      }
      const edge = next.value
      const target = edge.to.node
      if (visiting.has(target)) report('DSL_CYCLE', `Connection to '${target}' closes a cycle.`, edge.span)
      if (visited.has(target)) continue
      visiting.add(target)
      stack.push({ id: target, edges: edges.get(target)!.values() })
    }
  }
}
