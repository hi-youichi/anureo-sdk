// Scripted client setup shared by workflow tests; each suite retains its own disposal registry.
import { randomUUID } from 'node:crypto'
import { createClient, type Client } from '@anureo/sdk'
import { createScriptedAdapter, type FakeAdapterOptions } from '@anureo/conformance'
import type { HarnessError } from '@anureo/protocol'

/**
 * Give the agent and workflow suites a factory for initialized scripted clients. Register each
 * initialized client in the caller's registry. Both suites dispose those clients in afterEach.
 * Initialization failures reject before registration.
 */
export function createFixture(clients: Client[]) {
  /**
   * Forward optional hook and capability overrides to the scripted adapter. Return the initialized
   * client and adapter for dispatch assertions. Give each fixture a distinct runtime identity so
   * journal replay can distinguish clients, unless the caller pins the identity for revised-policy
   * probes that must hash to the same journal key.
   */
  return async function fixture(options?: FakeAdapterOptions, identity?: { adapterId: string; runtimeConfigId: string }) {
    const adapter = createScriptedAdapter(options)
    const client = await createClient({ adapter, identity: identity ?? { adapterId: 'scripted', runtimeConfigId: randomUUID() } })
    clients.push(client)
    return { client, adapter }
  }
}

/** Supply a scripted input/submit handler that emits terminal failure before returning acceptance.
 * Returning undefined for other calls lets the scripted adapter apply its default behavior. */
export function failingExecute(error: HarnessError): NonNullable<FakeAdapterOptions['execute']> {
  return async (call, sink) => {
    if (call.method !== 'input/submit' || !('submissionId' in call.params)) return undefined
    const turnId = randomUUID()
    await sink.emit({ type: 'turn/started', payload: { turnId } })
    await sink.emit({ type: 'turn/completed', payload: { turnId, status: 'failed', error } }, { turnId })
    return { submissionId: call.params.submissionId,
      accepted: true, disposition: 'started', turnId }
  }
}
