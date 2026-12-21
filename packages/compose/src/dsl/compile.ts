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
type Ports = Pick<ActionSpec, 'inputs' | 'outputs'>
type LocalDefinition = { action: ActionSpec; definition: NonNullable<Node['definition']>; span: SourceSpan }
type Entry = { ast: Parsed['steps'][number]; ports: Ports; action?: ActionSpec; child?: CompiledWorkflow; definition?: Node['definition']; using?: Node['using'] }
type Node = WorkflowPlan['nodes'][number]
type Edge = WorkflowPlan['edges'][number]
type PlanBinding = WorkflowPlan['bindings'][number]

/** Output port that carries the value of an imported workflow's `return`. */
const importedResultPort = 'result'
/** Bound on the flat node count while inlining imports, so repeated calls cannot multiply without limit. */
const maxInlinedNodes = 4096

/** A resolved import: `id` names the module for cycle detection and diagnostics. */
export interface ImportedSource {
  readonly id: string
  readonly source: string
}

export interface CompileOptions {
  /** Module ID of `source`. Lets the compiler report an import that leads back to it as a cycle. */
  readonly id?: string
  /**
   * Resolve an import specifier relative to the importing module (`undefined` for the root source)
   * and return its text synchronously. Return `undefined` when it cannot be found. The compiler
   * never reads files, so the host decides which specifiers are allowed and how they are loaded.
   */
  readonly resolveImport?: (specifier: string, importer: string | undefined) => ImportedSource | undefined
}

interface Modules {
  readonly options: CompileOptions
  readonly cache: Map<string, CompiledWorkflow>
}

export interface CompiledGraph {
  readonly incoming: ReadonlyMap<string, ReadonlyMap<string, Binding>>
  readonly successors: ReadonlyMap<string, ReadonlySet<string>>
  readonly predecessors: ReadonlyMap<string, ReadonlySet<string>>
}

const graphs = new WeakMap<CompiledWorkflow, CompiledGraph>()
export const compiledGraph = (workflow: CompiledWorkflow): CompiledGraph | undefined => graphs.get(workflow)

/**
 * Parse and validate without invoking a code function, opening a Client, or running an agent.
 * Imported workflows are expanded into the plan as nodes named `<step>.<node>`.
 */
export function compileWorkflow(source: string, catalog: DslCatalog, options: CompileOptions = {}): CompileResult {
  try {
    return { ok: true, workflow: compileModule(source, catalog, { options, cache: new Map() }, options.id, options.id === undefined ? [] : [options.id]) }
  } catch (cause) {
    if (cause instanceof DslDiagnostic) return { ok: false, diagnostics: [cause.diagnostic] }
    throw cause
  }
}

/**
 * List the import specifiers a source declares, in order, without resolving them. Hosts use this to
 * load imported files before calling the synchronous compiler. Returns `undefined` when the source
 * does not parse. `compileWorkflow` reports that diagnostic.
 */
export function listImports(source: string): readonly string[] | undefined {
  try { return parse(source).imports.map(({ specifier }) => specifier) }
  catch (cause) {
    if (cause instanceof DslDiagnostic) return undefined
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

function compileModule(source: string, catalog: DslCatalog, modules: Modules, id: string | undefined, chain: readonly string[]): CompiledWorkflow {
  const ast = parse(source)
  const workflows = new Map<string, { workflow: CompiledWorkflow; span: SourceSpan }>()
  for (const { specifier, span } of ast.imports) {
    const resolve = modules.options.resolveImport
    if (!resolve) report('DSL_IMPORT_UNAVAILABLE', 'Imports are not available here.', span)
    let found: ImportedSource | undefined
    try { found = resolve(specifier, id) }
    catch { report('DSL_IMPORT_FAILED', `Cannot load import '${specifier}'.`, span) }
    if (!found) report('DSL_IMPORT_NOT_FOUND', `Cannot find import '${specifier}'.`, span)
    if (chain.includes(found.id)) report('DSL_IMPORT_CYCLE', `Import '${specifier}' closes a cycle.`, span)
    let workflow = modules.cache.get(found.id)
    if (!workflow) {
      try { workflow = compileModule(found.source, catalog, modules, found.id, [...chain, found.id]) }
      catch (cause) {
        if (!(cause instanceof DslDiagnostic)) throw cause
        throw new DslDiagnostic({ ...cause.diagnostic, module: cause.diagnostic.module ?? found.id })
      }
      modules.cache.set(found.id, workflow)
    }
    const name = workflow.plan.id
    const first = workflows.get(name)
    if (first) report('DSL_DUPLICATE_IMPORT', `Workflow '${name}' is imported more than once.`, span, first.span)
    if (name === ast.id.text) report('DSL_DUPLICATE_IMPORT', `Imported workflow '${name}' has the same name as this workflow.`, span, ast.id)
    workflows.set(name, { workflow, span })
  }
  return compile(ast, catalog, new Map([...workflows].map(([name, { workflow }]) => [name, workflow])))
}

function compile(ast: Parsed, catalog: DslCatalog, imported: ReadonlyMap<string, CompiledWorkflow>): CompiledWorkflow {
  const types = byRegisteredName(catalog.types, ast.id)
  const actions = byRegisteredName(catalog.actions, ast.id)
  const usedTypes = new Map<TypeId, DslCatalog['types'][number]>()
  const inputSpans = new Map<string, SourceSpan>()
  const inputs = new Map<string, InputPort>()
  const steps = new Map<string, Entry>()
  const incoming = new Map<string, Map<string, Binding>>()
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
  const constants = new Map<string, Parsed['consts'][number]>()
  for (const constant of ast.consts) {
    const first = constants.get(constant.name.text)?.name ?? inputSpans.get(constant.name.text)
    if (first) report('DSL_DUPLICATE_CONST', `'${constant.name.text}' is already declared as an input or constant.`, constant.name, first)
    constants.set(constant.name.text, constant)
  }

  const localNodes = new Map<string, LocalDefinition>()
  function declaredPorts(ports: Parsed['nodes'][number]['inputs']) {
    const names = new Map<string, SourceSpan>()
    return ports.map(({ name, type }) => {
      const first = names.get(name.text)
      if (first) report('DSL_DUPLICATE_PORT', `Duplicate port '${name.text}'.`, name, first)
      names.set(name.text, name)
      return { id: name.text, type: typeNamed(type) }
    })
  }
  for (const node of ast.nodes) {
    const first = localNodes.get(node.name.text)
    if (first || actions.has(node.name.text)) {
      report('DSL_DUPLICATE_ACTION', `Action '${node.name.text}' is already defined.`, node.name, first?.span)
    }
    if (!node.outputs.length) report('DSL_REQUIRED_OUTPUT', 'A workflow-defined model node requires at least one output.', node.name)
    const action: ActionSpec = {
      id: `${node.name.text}@1`, kind: node.kind,
      inputs: declaredPorts(node.inputs).map(port => ({ ...port, required: true })), outputs: declaredPorts(node.outputs),
    }
    localNodes.set(node.name.text, { action, definition: { prompt: node.prompt }, span: node.name })
  }

  for (const step of ast.steps) {
    const first = steps.get(step.id.text)
    if (first) report('DSL_DUPLICATE_STEP', `Duplicate step '${step.id.text}'.`, step.id, first.ast.id)
    let entry: Entry
    if (step.kind === 'workflow') {
      const child = imported.get(step.action.text)
      if (!child) report('DSL_UNKNOWN_WORKFLOW', `Unknown workflow '${step.action.text}'. Import it first.`, step.action)
      const ports = { inputs: child.plan.inputs, outputs: [{ id: importedResultPort, type: child.plan.result.type }] }
      entry = { ast: step, ports, child }
    } else {
      const local = localNodes.get(step.action.text)
      const action = local?.action ?? actions.get(step.action.text)
      if (!action || action.kind !== step.kind) {
        report('DSL_UNKNOWN_ACTION', `Unknown ${step.kind} action '${step.action.text}'.`, step.action)
      }
      entry = { ast: step, ports: action, action, definition: local?.definition }
    }
    for (const port of [...entry.ports.inputs, ...entry.ports.outputs]) {
      const type = types.get(registeredName(port.type) ?? '')
      if (type?.id !== port.type) report('DSL_INVALID_CATALOG', `Unknown port type '${port.type}'.`, step.action)
      usedTypes.set(type.id, type)
    }
    steps.set(step.id.text, entry)
    incoming.set(step.id.text, new Map())
  }

  function endpoint(ref: Parsed['result'], direction: 'inputs' | 'outputs') {
    const step = steps.get(ref.node.text)
    if (!step) report('DSL_UNKNOWN_STEP', `Unknown step '${ref.node.text}'.`, ref.node)
    const port = step.ports[direction].find(candidate => candidate.id === ref.port.text)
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

  const bindings: PlanBinding[] = []
  function addBinding(binding: Parsed['steps'][number]['bindings'][number], to: { ref: PortRef; type: TypeId }) {
    // A name is a constant when declared, otherwise a workflow input. Constants behave as inline literals.
    const value = binding.value
    const constant = 'name' in value ? constants.get(value.name.text) : undefined
    const literal = constant
      ? { value: constant.value, span: (value as { name: SourceSpan }).name }
      : 'literal' in value ? { value: value.literal, span: value.span } : undefined
    let from: PlanBinding['from']
    if (!literal) {
      const { name } = value as Extract<typeof value, { name: unknown }>
      const parameter = inputs.get(name.text)
      if (!parameter) report('DSL_UNKNOWN_INPUT', `Unknown input or constant '${name.text}'.`, name)
      checkType(parameter.type, to.type, name)
      from = { input: name.text }
    } else {
      const type = usedTypes.get(to.type)!
      let validate
      try { validate = ajv.compile(type.schema) }
      catch { report('DSL_INVALID_CATALOG', `Invalid schema for '${type.id}'.`, binding.port) }
      if ('$async' in validate || !validate(literal.value)) {
        report('DSL_INVALID_LITERAL_TYPE', `Literal does not match '${type.id}'.`, literal.span)
      }
      from = { literal: literal.value }
    }
    bind(to.ref, from, binding.span)
    bindings.push({ to: to.ref, from, span: binding.span })
  }

  for (const entry of steps.values()) {
    const step = entry.ast
    for (const binding of step.bindings) {
      addBinding(binding, endpoint({ node: step.id, port: binding.port }, 'inputs'))
    }
    if (step.using?.length) {
      entry.using = step.using.map(binding => {
        const { text: id } = binding.port
        if (id !== 'harness' && id !== 'model' && id !== 'baseUrl' && id !== 'apiKeyRef' && id !== 'approvalMode') {
          report('DSL_UNKNOWN_EXECUTION_OPTION', `Unknown execution option '${id}'.`, binding.port)
        }
        if (step.kind === 'llm' && id !== 'model' && id !== 'baseUrl' && id !== 'apiKeyRef') {
          report('DSL_INVALID_EXECUTION_OPTION', `LLM steps accept 'model', 'baseUrl' and 'apiKeyRef' in using; received '${id}'.`, binding.port)
        }
        if (step.kind === 'agent' && id !== 'harness' && id !== 'model' && id !== 'approvalMode') {
          report('DSL_INVALID_EXECUTION_OPTION', `Agent steps do not accept '${id}' in using.`, binding.port)
        }
        const optionTypes = { harness: 'Harness', model: 'Model', baseUrl: 'ApiBaseUrl', apiKeyRef: 'ApiKeyRef', approvalMode: 'ApprovalMode' } as const
        const type = typeNamed({ ...binding.port, text: optionTypes[id] })
        addBinding(binding, { ref: { node: step.id.text, port: `using.${id}` }, type })
        return { id, type, required: true }
      })
    }
  }

  const edges: Edge[] = []
  for (const edge of ast.edges) {
    const from = endpoint(edge.from, 'outputs')
    const to = endpoint(edge.to, 'inputs')
    checkType(from.type, to.type, edge.to.port)
    bind(to.ref, from.ref, edge.span)
    edges.push({ from: from.ref, to: to.ref, span: edge.span })
  }

  for (const [id, step] of steps) {
    for (const port of step.ports.inputs) {
      if (port.required && !incoming.get(id)!.has(port.id)) {
        report('DSL_REQUIRED_INPUT', `Missing binding for '${id}.${port.id}'.`, step.ast.id)
      }
    }
  }
  const result = endpoint(ast.result, 'outputs')
  checkType(result.type, returnType, ast.result.port)

  // Replace each imported-workflow call with its nodes. Parents see a call as one step with the
  // call's inputs and a `result` output. The plan and the runner see only code and agent nodes.
  const flat = inline(ast, steps, incoming, bindings, edges, result.ref)
  for (const { child } of steps.values()) {
    for (const type of child?.plan.types ?? []) usedTypes.set(type.id, types.get(registeredName(type.id)!)!)
  }
  checkCycles(flat.nodes, flat.edges)

  const flatIncoming = new Map<string, Map<string, Binding>>(flat.nodes.map(node => [node.id, new Map()]))
  const successors = new Map<string, Set<string>>(flat.nodes.map(node => [node.id, new Set()]))
  const predecessors = new Map<string, Set<string>>(flat.nodes.map(node => [node.id, new Set()]))
  for (const { from, to, span } of flat.bindings) flatIncoming.get(to.node)!.set(to.port, { source: from, span })
  for (const { from, to, span } of flat.edges) {
    flatIncoming.get(to.node)!.set(to.port, { source: from, span })
    successors.get(from.node)!.add(to.node)
    predecessors.get(to.node)!.add(from.node)
  }

  let plan: WorkflowPlan
  try {
    plan = freezeJson(jsonCopy({
      version: 1, id: ast.id.text, inputs: [...inputs.values()], types: [...usedTypes.values()],
      nodes: flat.nodes, edges: flat.edges, bindings: flat.bindings, result: { from: flat.result, type: returnType },
    }))
  } catch { return report('DSL_INVALID_CATALOG', 'Catalog must contain only JSON data.', ast.id) }
  const workflow = Object.freeze({ plan }) as CompiledWorkflow
  graphs.set(workflow, { incoming: flatIncoming, successors, predecessors })
  return workflow
}

function inline(
  ast: Parsed,
  steps: ReadonlyMap<string, Entry>,
  incoming: ReadonlyMap<string, ReadonlyMap<string, Binding>>,
  bindings: readonly PlanBinding[],
  edges: readonly Edge[],
  result: PortRef,
) {
  const prefixed = (call: string, ref: PortRef): PortRef => ({ node: `${call}.${ref.node}`, port: ref.port })
  // Where a connection from a step's output starts once calls are expanded.
  const source = (ref: PortRef): PortRef => {
    const child = steps.get(ref.node)!.child
    return child ? prefixed(ref.node, child.plan.result.from) : ref
  }
  const nodes: Node[] = []
  const flatBindings: PlanBinding[] = []
  const flatEdges: Edge[] = []

  for (const [id, { ast: step, action, ports, child, definition, using }] of steps) {
    if (!child) {
      nodes.push({ id, kind: action!.kind, action: action!.id, inputs: ports.inputs, outputs: ports.outputs, span: step.span,
        ...(definition && { definition }), ...(using && { using }),
      })
      continue
    }
    // Inner nodes point at the call: the imported source is not part of this document.
    const call = step.span
    for (const node of child.plan.nodes) nodes.push({ ...node, id: `${id}.${node.id}`, span: call })
    if (nodes.length > maxInlinedNodes) report('DSL_PLAN_TOO_LARGE', 'Imported workflows expand to too many nodes.', step.id)
    for (const edge of child.plan.edges) {
      flatEdges.push({ from: prefixed(id, edge.from), to: prefixed(id, edge.to), span: call })
    }
    for (const binding of child.plan.bindings) {
      const to = prefixed(id, binding.to)
      if ('literal' in binding.from) {
        flatBindings.push({ from: binding.from, to, span: call })
        continue
      }
      // The call site supplies the imported workflow's parameter by input, literal, or connection.
      const supplied = incoming.get(id)!.get(binding.from.input)!
      if ('node' in supplied.source) flatEdges.push({ from: source(supplied.source), to, span: supplied.span })
      else flatBindings.push({ from: supplied.source, to, span: supplied.span })
    }
  }
  const called = (ref: PortRef) => steps.get(ref.node)!.child !== undefined
  for (const binding of bindings) if (!called(binding.to)) flatBindings.push(binding)
  for (const edge of edges) if (!called(edge.to)) flatEdges.push({ ...edge, from: source(edge.from) })
  return { nodes, bindings: flatBindings, edges: flatEdges, result: source(result) }
}

function checkCycles(nodes: readonly Node[], flatEdges: readonly Edge[]): void {
  const edges = new Map<string, Edge[]>(nodes.map(node => [node.id, []]))
  for (const edge of flatEdges) edges.get(edge.from.node)!.push(edge)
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
