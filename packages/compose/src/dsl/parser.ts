import { isIdentifier, report, type SourceSpan } from './ast'
import type { ActionKind, JsonValue } from './plan'

type TokenKind = 'name' | 'text' | 'string' | 'number' | 'symbol' | 'end'
type Token = SourceSpan & { text: string; kind: TokenKind }
type Name = SourceSpan & { text: string }
type Endpoint = { node: Name; port: Name }
type BindingValue = { name: Name } | { literal: JsonValue; span: SourceSpan }
type Binding = { port: Name; value: BindingValue; span: SourceSpan }
type Port = { name: Name; type: Name }
type Node = { name: Name; inputs: Port[]; outputs: Port[]; kind: 'agent' | 'llm'; prompt: string }
type StepKind = ActionKind | 'workflow'
type Step = { id: Name; kind: StepKind; action: Name; bindings: Binding[]; using?: Binding[]; span: SourceSpan }
type Import = { specifier: string; span: SourceSpan }
type Const = { name: Name; value: JsonValue; span: SourceSpan }
type Edge = { from: Endpoint; to: Endpoint; span: SourceSpan }

// Preserve UTF-16 offsets while skipping trivia. JSON quoting is checked when parsing a literal.
const tokenPattern = /\s+|\/\/[^\r\n]*|(?<name>[A-Za-z_][A-Za-z_0-9]*)|(?<text>"""[\s\S]*?""")|(?<string>"(?:[^"\\\u0000-\u001f]|\\[^\r\n])*")|(?<number>-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)|(?<symbol>->|[(){},.:=\[\]])/y

/**
 * Decode a `"""` block. Content is verbatim (no escapes) with line endings normalized to `\n`. When the
 * opening delimiter ends its line, that line break is dropped. When the closing delimiter sits alone on its
 * line, the break before it is dropped and its indentation is stripped from every line, as in Swift.
 */
function blockText(token: Token): string {
  const lines = token.text.slice(3, -3).split(/\r\n|\r|\n/)
  if (lines.length === 1) return lines[0]!
  if (lines[0]!.trim() === '') lines.shift()
  const closing = lines.at(-1)!
  if (closing.trim() !== '') return lines.join('\n')
  lines.pop()
  const indent = /^[ \t]*/.exec(closing)![0]
  return lines.map(line => {
    if (line.startsWith(indent)) return line.slice(indent.length)
    if (line.trim() === '') return ''
    return report('DSL_INVALID_LITERAL', 'Text block lines must be indented at least as far as the closing """.', token)
  }).join('\n')
}

function* tokenize(source: string): Generator<Token, Token> {
  const pattern = new RegExp(tokenPattern)
  let start = 0
  while (start < source.length) {
    pattern.lastIndex = start
    const match = pattern.exec(source)
    if (!match) report('DSL_INVALID_TOKEN', 'Unexpected character or unterminated string.', { start, end: start + 1 })
    const end = pattern.lastIndex
    const kind = Object.keys(match.groups!).find(key => match.groups![key] !== undefined) as TokenKind | undefined
    if (kind) yield { kind, text: match[0], start, end }
    start = end
  }
  return { kind: 'end', text: '', start, end: start }
}

const span = (first: SourceSpan, last: SourceSpan): SourceSpan => ({ start: first.start, end: last.end })
const literalNames = new Set(['true', 'false', 'null'])

export function parse(source: string) {
  const tokens = tokenize(source)
  let token = tokens.next().value
  let following: Token | undefined
  let lastEnd = 0
  const at = (text: string) => token.text === text
  const take = () => {
    const previous = token
    lastEnd = previous.end
    if (previous.kind !== 'end') token = following ?? tokens.next().value
    following = undefined
    return previous
  }
  const expect = (text: string) => {
    if (!at(text)) report('DSL_EXPECTED_TOKEN', `Expected '${text}'.`, token)
    return take()
  }
  const name = (): Name => {
    if (token.kind !== 'name' || !isIdentifier(token.text)) {
      report('DSL_EXPECTED_NAME', 'Expected a name.', token)
    }
    return take()
  }
  const endpoint = (): Endpoint => {
    const node = name()
    expect('.')
    return { node, port: name() }
  }
  function list<T>(end: string, parseItem: () => T): T[] {
    if (at(end)) return []
    const items = [parseItem()]
    while (at(',')) {
      take()
      items.push(parseItem())
    }
    return items
  }
  const jsonString = (value: Token): string => {
    if (value.kind !== 'string') report('DSL_EXPECTED_STRING', 'Expected a JSON string.', value)
    try { return JSON.parse(value.text) as string }
    catch { return report('DSL_INVALID_LITERAL', 'Invalid escape in JSON string.', value) }
  }
  function literal(depth = 0): JsonValue {
    if (depth === 100) report('DSL_INVALID_LITERAL', 'JSON literal nesting exceeds 100 levels.', token)
    const value = take()
    if (value.kind === 'string') return jsonString(value)
    if (value.kind === 'text') return blockText(value)
    if (value.kind === 'number') {
      const number = Number(value.text)
      if (!Number.isFinite(number)) report('DSL_INVALID_LITERAL', 'Expected a finite JSON number.', value)
      return number
    }
    if (value.text === 'true') return true
    if (value.text === 'false') return false
    if (value.text === 'null') return null
    if (value.text === '[') {
      const items = list(']', () => literal(depth + 1))
      expect(']')
      return items
    }
    if (value.text === '{') {
      const fields = new Set<string>()
      const entries = list('}', () => {
        const keyToken = take()
        const key = jsonString(keyToken)
        if (fields.has(key)) report('DSL_INVALID_LITERAL', 'Duplicate JSON object key.', keyToken)
        fields.add(key)
        expect(':')
        return [key, literal(depth + 1)] as const
      })
      expect('}')
      return Object.fromEntries(entries)
    }
    return report('DSL_INVALID_LITERAL', 'Expected a JSON value.', value)
  }
  const binding = (): Binding => {
    const port = name()
    expect(':')
    const start = token.start
    if (token.kind === 'name' && !literalNames.has(token.text)) {
      const parameter = name()
      return { port, value: { name: parameter }, span: span(port, parameter) }
    }
    const value = literal()
    return { port, value: { literal: value, span: { start, end: lastEnd } }, span: { start: port.start, end: lastEnd } }
  }

  const ports = (): Port[] => {
    expect('(')
    const entries = list(')', () => {
      const id = name()
      expect(':')
      return { name: id, type: name() }
    })
    expect(')')
    return entries
  }

  const imports: Import[] = []
  while (at('import')) {
    const first = take()
    const specifier = token
    imports.push({ specifier: jsonString(specifier), span: span(first, specifier) })
    take()
  }
  const consts: Const[] = []
  while (at('const')) {
    const first = take()
    const constName = name()
    expect('=')
    const value = literal()
    consts.push({ name: constName, value, span: span(first, { start: first.start, end: lastEnd }) })
  }
  const nodes: Node[] = []
  while (at('node')) {
    take()
    const nodeName = name()
    const inputs = ports()
    expect('->')
    const outputs = ports()
    expect('=')
    const kind = token.text
    if (kind !== 'agent' && kind !== 'llm') report('DSL_EXPECTED_ACTION', "Expected 'agent' or 'llm'.", token)
    take()
    expect('{')
    expect('prompt')
    expect(':')
    const prompt = take()
    const text = prompt.kind === 'text' ? blockText(prompt) : jsonString(prompt)
    if (!text.trim()) report('DSL_EMPTY_PROMPT', `A ${kind} node requires a nonempty prompt.`, prompt)
    expect('}')
    nodes.push({ name: nodeName, inputs, outputs, kind, prompt: text })
  }
  expect('workflow')
  const id = name()
  const inputs = ports()
  expect(':')
  const output = name()
  expect('{')
  const steps: Step[] = []
  const edges: Edge[] = []
  while (!at('return')) {
    if (!at('step')) {
      const from = endpoint()
      expect('->')
      const to = endpoint()
      edges.push({ from, to, span: span(from.node, to.port) })
      continue
    }
    const first = take()
    const stepId = name()
    expect('=')
    const kind = token.text
    if (kind !== 'code' && kind !== 'agent' && kind !== 'llm' && kind !== 'workflow') {
      report('DSL_EXPECTED_ACTION', "Expected 'code', 'agent', 'llm' or 'workflow'.", token)
    }
    take()
    const action = name()
    let bindings: Binding[] = []
    let end = action
    if (at('(')) {
      take()
      bindings = list(')', binding)
      end = expect(')')
    }
    let using: Binding[] | undefined
    // `using` remains legal as an identifier, including on an edge after a step.
    if (at('using') && (following ??= tokens.next().value).text === '{') {
      if (kind !== 'agent' && kind !== 'llm') report('DSL_INVALID_USING', "Only 'agent' and 'llm' steps can use execution options.", token)
      take()
      expect('{')
      using = []
      while (!at('}')) {
        using.push(binding())
        if (at(',')) take()
      }
      end = expect('}')
    }
    steps.push({ id: stepId, action, kind, bindings, using, span: span(first, end) })
  }
  expect('return')
  const result = endpoint()
  expect('}')
  if (token.kind !== 'end') report('DSL_EXPECTED_EOF', 'Expected the end of the workflow file.', token)
  return { imports, consts, nodes, id, inputs, output, steps, edges, result }
}
