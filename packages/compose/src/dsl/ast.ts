export interface SourceSpan {
  readonly start: number
  readonly end: number
}

export interface Diagnostic {
  readonly code: string
  readonly message: string
  readonly span: SourceSpan
  readonly related?: readonly { readonly message: string; readonly span: SourceSpan }[]
  /** Module ID whose source the spans refer to. Absent when they refer to the compiled root source. */
  readonly module?: string
}

export class DslDiagnostic extends Error {
  constructor(readonly diagnostic: Diagnostic) {
    super(diagnostic.message)
  }
}

const keywords = new Set(['import', 'const', 'workflow', 'step', 'code', 'agent', 'llm', 'return', 'true', 'false', 'null'])

export function isIdentifier(name: string): boolean {
  return /^[A-Za-z_][A-Za-z_0-9]*$/.test(name) && !keywords.has(name)
}

export function report(code: string, message: string, span: SourceSpan, previous?: SourceSpan): never {
  throw new DslDiagnostic({ code, message, span: { start: span.start, end: span.end }, ...(previous && {
    related: [{ message: 'First declaration or binding.', span: { start: previous.start, end: previous.end } }],
  }) })
}
