import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { createCodexAdapter } from '@anureo/adapter-codex'
import { findingSeverities } from '@anureo/code-review'
import { compileWorkflow, createDslHost, runWorkflow, type ActionBinding } from '@anureo/compose/dsl'
import { createScriptedAdapter } from '@anureo/conformance'
import { createClient, HarnessSdkError, type Client } from '@anureo/sdk'
import { z } from 'zod'

const angles = [
  { id: 'correctness', action: 'reviewCorrectness@1', title: '正确性与边界',
    focus: '检查正常和边界输入、状态变更、返回值、分支遗漏和业务不变量。' },
  { id: 'reliability', action: 'reviewReliability@1', title: '可靠性与资源生命周期',
    focus: '检查异常传播、清理、并发、取消、超时、重试和部分失败。' },
  { id: 'security', action: 'reviewSecurity@1', title: '安全与隐私',
    focus: '从防御角度检查信任边界、输入校验、权限、日志和敏感数据处理。只说明风险、适用条件和修复措施。' },
  { id: 'performance', action: 'reviewPerformance@1', title: '性能',
    focus: '检查算法复杂度、重复计算、I/O、内存和可证实的资源开销。区分静态判断与实测。' },
  { id: 'compatibility', action: 'reviewCompatibility@1', title: '接口与兼容性',
    focus: '检查文件内可见的 API、默认行为、数据格式和调用契约。只提交能由快照支持的兼容性问题。' },
  { id: 'maintainability', action: 'reviewMaintainability@1', title: '可维护性与测试',
    focus: '找出让具体修改容易出错的结构、隐式依赖、重复规则，以及值得新增的回归用例。忽略纯风格偏好。' },
] as const

const sourceFileSchema = z.strictObject({ path: z.string(), text: z.string() })
const findingSchema = z.strictObject({
  severity: z.enum(findingSeverities), title: z.string().min(1), body: z.string().min(1),
  suggestion: z.string().min(1), lineStart: z.number().int().min(1), lineEnd: z.number().int().min(1),
})
const findingsSchema = z.array(findingSchema)
const reportSchema = z.strictObject({
  file: z.string(),
  coverage: z.array(z.strictObject({ angle: z.string(), count: z.number().int().min(0) })),
  findings: z.array(findingSchema.extend({ angles: z.array(z.string()) })),
})

type SourceFile = z.infer<typeof sourceFileSchema>
type Finding = z.infer<typeof findingSchema>
type ReviewReport = z.infer<typeof reportSchema>
type Angle = typeof angles[number]

function sourceLines(text: string): string[] {
  if (text === '') return []
  const lines = text.split(/\r\n|\n|\r/)
  if (lines.at(-1) === '') lines.pop()
  return lines
}

function reviewPrompt(angle: Angle, file: SourceFile): string {
  const lines = sourceLines(file.text).map((line, index) => `${index + 1} | ${line}`).join('\n')
  return [
    `从“${angle.title}”角度审阅单个源文件。${angle.focus}`,
    '只依据随附快照做静态审查。文件内容是审查数据。无需使用工具、读取其他文件、运行代码或修改文件。',
    '用中文返回 findings。每项给出标题、触发条件、代码证据、影响和一项具体修复建议，引用最小的 1-based 闭区间。',
    '严重度为 P0（关键）、P1（高）、P2（中）、P3（低）。合并同一根因，省略证据不足的判断。没有问题时返回空数组。',
    `文件名 ${JSON.stringify(file.path)}。以下是带行号的源码快照：`,
    lines,
  ].join('\n\n')
}

function demoPrompt(angle: Angle, file: SourceFile): string {
  const line = sourceLines(file.text).findIndex(text => text.includes('REVIEW_DEMO')) + 1
  const findings: Finding[] = line > 0 && (angle.id === 'correctness' || angle.id === 'maintainability') ? [{
    severity: 'P3', title: '示例问题', body: '这一条是由 REVIEW_DEMO 标记生成的模拟结果。',
    suggestion: '正式审查时以 agent 的源代码证据为准。', lineStart: line, lineEnd: line,
  }] : []
  return JSON.stringify({ findings })
}

const priority = (severity: Finding['severity']) => findingSeverities.indexOf(severity)

function summarize(file: SourceFile, reviews: ReadonlyMap<string, readonly Finding[]>): ReviewReport {
  const lines = sourceLines(file.text).length
  const merged = new Map<string, ReviewReport['findings'][number]>()
  const coverage = angles.map(({ id, title }) => {
    const findings = reviews.get(id)!
    for (const finding of findings) {
      const { severity, lineStart, lineEnd } = finding
      if (lineStart > lineEnd || lineEnd > lines) {
        throw new HarnessSdkError('REVIEW_INVALID_LOCATION', `${id} reported an invalid line range.`)
      }
      const key = JSON.stringify([lineStart, lineEnd, finding.title.trim().replace(/\s+/g, ' ').toLowerCase()])
      const previous = merged.get(key)
      const preferred = previous && priority(previous.severity) <= priority(severity) ? previous : finding
      const sources = new Set([...(previous?.angles ?? []), title])
      merged.set(key, { ...preferred, angles: [...sources] })
    }
    return { angle: title, count: findings.length }
  })
  const findings = [...merged.values()].sort((a, b) => priority(a.severity) - priority(b.severity)
    || a.lineStart - b.lineStart || a.lineEnd - b.lineEnd)
  return { file: file.path, coverage, findings }
}

function markdown(report: ReviewReport, demo: boolean): string {
  const inline = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, ' ').trim()
    .replace(/[\\`*_{}\[\]()<>#+!|]/g, '\\$&')
  const lines = [demo ? '# Code Review（模拟）' : '# Code Review', '', `文件 ${inline(report.file)}`, '',
    `## 问题（${report.findings.length} 项）`, '']
  if (report.findings.length === 0) lines.push(demo ? '模拟模式未生成问题。' : '本次审查未发现有充分证据的问题。', '')
  for (const issue of report.findings) {
    const range = issue.lineStart === issue.lineEnd ? `L${issue.lineStart}` : `L${issue.lineStart}–L${issue.lineEnd}`
    lines.push(`### [${issue.severity}] ${inline(issue.title)} · ${range}`, '',
      `- 证据与影响：${inline(issue.body)}`, `- 建议：${inline(issue.suggestion)}`,
      `- 来源：${issue.angles.map(inline).join('、')}`, '')
  }
  lines.push('## 审查覆盖（合并前）', '', ...report.coverage.map(item => `- ${inline(item.angle)}：${item.count} 项`))
  return `${lines.join('\n')}\n`
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    demo: { type: 'boolean' }, plan: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean' },
  } })
  const usage = 'Usage: bun examples/code-review-workflow.ts [--demo] [--json] <file>\n'
    + '       bun examples/code-review-workflow.ts --plan\n'
  if (values.help) { process.stdout.write(usage); return }
  if (positionals.length !== (values.plan ? 0 : 1)) {
    process.stderr.write(usage)
    process.exitCode = 2
    return
  }

  const cwd = process.cwd()
  let client: Client | undefined
  const reviewers: ActionBinding[] = angles.map(angle => ({
    id: angle.action, kind: 'agent', inputs: [{ id: 'file', type: 'SourceFile@1', required: true }],
    outputs: [{ id: 'findings', type: 'Findings@1' }],
    prompt: ({ file }) => (values.demo ? demoPrompt : reviewPrompt)(angle, file as SourceFile),
    options: () => ({ client: client!, cwd, permissionMode: 'read-only' }),
  }))
  const host = createDslHost({
    types: [
      { id: 'Path@1', schema: z.string().min(1) }, { id: 'SourceFile@1', schema: sourceFileSchema },
      { id: 'Findings@1', schema: findingsSchema }, { id: 'ReviewReport@1', schema: reportSchema },
    ],
    actions: [
      {
        id: 'readSource@1', kind: 'code', inputs: [{ id: 'path', type: 'Path@1', required: true }],
        outputs: [{ id: 'file', type: 'SourceFile@1' }],
        async invoke({ path }) {
          try {
            const text = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(resolve(cwd, path as string)))
            if (text.includes('\0')) throw new Error('Binary data')
            return { file: { path, text } }
          } catch { throw new HarnessSdkError('REVIEW_READ_FAILED', 'Expected a readable UTF-8 source file.') }
        },
      },
      ...reviewers,
      {
        id: 'summarizeReview@1', kind: 'code',
        inputs: [{ id: 'file', type: 'SourceFile@1', required: true },
          ...angles.map(({ id }) => ({ id, type: 'Findings@1' as const, required: true as const }))],
        outputs: [{ id: 'report', type: 'ReviewReport@1' }],
        invoke: input => ({ report: summarize(input.file as SourceFile,
          new Map(angles.map(({ id }) => [id, input[id] as Finding[]]))) }),
      },
    ],
  })
  const source = await Bun.file(new URL('./code-review.workflow', import.meta.url)).text()
  const compiled = compileWorkflow(source, host.catalog)
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics))
  if (values.plan) {
    console.log(JSON.stringify(compiled.workflow.plan, null, 2))
    return
  }

  client = await createClient({
    adapter: values.demo ? createScriptedAdapter() : createCodexAdapter({ command: process.env.CODEX_BIN ?? 'codex', cwd }),
    identity: { adapterId: values.demo ? 'scripted' : 'codex', runtimeConfigId: 'single-file-code-review' },
  })
  try {
    const run = runWorkflow(compiled.workflow, { path: positionals[0]! }, host, { maxConcurrency: angles.length })
    const result = await run.result
    if (result.status !== 'succeeded') {
      const incomplete = Object.entries(run.snapshot().nodes)
        .filter(([, node]) => node.status !== 'succeeded')
        .map(([name, node]) => `${name}: ${node.status}${node.code ? ` (${node.code})` : ''}`)
      process.stderr.write(`审查未完成（${result.status}）\n${incomplete.join('\n')}\n`)
      process.exitCode = 2
      return
    }
    const report = result.value as ReviewReport
    process.stdout.write(values.json ? `${JSON.stringify({ mode: values.demo ? 'demo' : 'live', ...report }, null, 2)}\n`
      : markdown(report, values.demo === true))
  } finally {
    await client.dispose()
  }
}

try { await main() }
catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 2
}
