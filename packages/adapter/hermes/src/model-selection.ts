const prefix = 'hermes-model:'

/** Create a model selection ID that addresses exactly one Hermes provider. */
export function hermesProviderModelId(provider: string, model: string): string | undefined {
  if (!provider || !model || /\s|["'\\\x00]/.test(provider) || /\s|["'\\\x00]/.test(model)
    || provider.startsWith('-') || model.startsWith('-') || model === 'reset') return undefined
  try {
    const id = `${prefix}${encodeURIComponent(provider)}:${encodeURIComponent(model)}`
    return id.length <= 4096 ? id : undefined
  } catch {
    return undefined
  }
}

export function readHermesProviderModelId(id: string): { provider: string; model: string } | undefined {
  if (id.length > 4096 || !id.startsWith(prefix)) return undefined
  const [encodedProvider, encodedModel, extra] = id.slice(prefix.length).split(':')
  if (!encodedProvider || !encodedModel || extra !== undefined) return undefined
  try {
    const provider = decodeURIComponent(encodedProvider)
    const model = decodeURIComponent(encodedModel)
    if (hermesProviderModelId(provider, model) === id) return { provider, model }
  } catch {
    return undefined
  }
}

export function isHermesProviderModelId(id: string): boolean {
  return id.startsWith(prefix)
}
