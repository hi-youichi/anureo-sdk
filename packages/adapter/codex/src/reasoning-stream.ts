import type { ReasoningItem } from '@anureo/protocol'
import type { NativeRecord } from './native-values'

type Field = 'summary' | 'text'

/** Native summary and content indexes are independent, even on the same item. */
export class ReasoningStream {
  private readonly parts = { summary: new Map<number, string>(), text: new Map<number, string>() }

  constructor(private item: ReasoningItem) {}

  snapshot(item: ReasoningItem, raw: NativeRecord, completed: boolean): ReasoningItem {
    for (const field of ['summary', 'text'] as const) {
      const parts = raw[field === 'summary' ? 'summary' : 'content']
      if (!Array.isArray(parts) || (!completed && parts.length === 0)) continue
      this.parts[field].clear()
      parts.forEach((part, index) => {
        if (typeof part === 'string') this.parts[field].set(index, part)
      })
    }
    this.item = item
    return this.materialize()
  }

  append(field: Field, nativeIndex: unknown, chunk: string): { text: string } | { item: ReasoningItem } {
    const parts = this.parts[field]
    let lastIndex = -1
    for (const index of parts.keys()) lastIndex = Math.max(lastIndex, index)
    const index = typeof nativeIndex === 'number' && Number.isSafeInteger(nativeIndex) && nativeIndex >= 0
      ? nativeIndex : Math.max(0, lastIndex)
    parts.set(index, (parts.get(index) ?? '') + chunk)
    // Most chunks can use the standard delta. Replace the snapshot when an earlier part changes.
    if (index < lastIndex) return { item: this.materialize() }
    return { text: index > lastIndex && lastIndex >= 0 ? '\n' + chunk : chunk }
  }

  private materialize(): ReasoningItem {
    const join = (parts: Map<number, string>) => [...parts.keys()].sort((a, b) => a - b).map(index => parts.get(index)).join('\n')
    return { ...this.item, summary: join(this.parts.summary), text: join(this.parts.text) }
  }
}
