import { createClient, HarnessSdkError, sdkError, type Client, type HarnessAdapter, type Session, type SessionEventSink } from '@anureo/sdk'
import { createSwarmAdapter, type SwarmModelCatalog, type SwarmComposeOptions, type SwarmBeePromotionOptions, type BeeProfileRegistration } from '@anureo/adapter-swarm'
import { attachInteractionCapture, clientInteractionCapture, type InteractionCapture } from './interaction-capture'

type SessionOptions = Parameters<Client['sessions']['create']>[0]
export type ResolveWorkflowRuntime = (id: string) => {
  identity: Client['identity']
  acquire(params: SessionOptions, signal?: AbortSignal): Promise<{ owner: Client; params: SessionOptions; release(): void }>
}

/** A Host session owns the composed client and every isolated backend client. */
export async function createOwnedSwarmClient(backend: Client, modelCatalog?: SwarmModelCatalog, compose?: SwarmComposeOptions, createBackend?: () => Client | Promise<Client>, beePromotion?: SwarmBeePromotionOptions, profileEntries?: readonly BeeProfileRegistration[], resolveWorkflowRuntime?: ResolveWorkflowRuntime): Promise<Client> {
  let swarm: HarnessAdapter | undefined
  let closing: Promise<void> | undefined
  let sink: SessionEventSink | undefined
  let activeTurnId: string | undefined
  const capture = clientInteractionCapture(backend)
  const owned = new Map<Client, (() => void) | undefined>([[backend, undefined]])
  const releasing = new WeakMap<Client, Promise<void>>()
  const releaseOwner = (owner: Client) => {
    const pending = releasing.get(owner) ?? owner.dispose().then(() => {
      owned.get(owner)?.()
      owned.delete(owner)
    })
    releasing.set(owner, pending)
    return pending
  }
  let mainAllocated = false
  const routes = new Map<string, { capture: InteractionCapture; nativeId: string }>()
  const routedCapture: InteractionCapture = {
    requests: { get: id => {
      const route = routes.get(id), request = route?.capture.requests.get(route.nativeId)
      return request ? { ...request, interactionId: id } : undefined
    } },
    pending: {
      get: id => { const route = routes.get(id); return route?.capture.pending.get(route.nativeId) },
      delete: id => { const route = routes.get(id); return route?.capture.pending.delete(route.nativeId) ?? false },
    },
  }
  const observation = new AbortController()
  const observers = new Set<Promise<void>>()
  const observe = (session: Session, owner: Client) => {
    const memberCapture = clientInteractionCapture(owner)
    if (!memberCapture && owner === backend) return session
    const events = session.events({ signal: observation.signal })
    const forwarded = new Set<string>()
    const close = session.close.bind(session)
    let closingSession: ReturnType<Session['close']> | undefined
    session.close = (...args) => closingSession ??= close(...args)
    const reading = (async () => {
      for await (const event of events) {
        if (!sink || !memberCapture) continue
        if (event.type === 'interaction/requested' && activeTurnId) {
          forwarded.add(event.payload.interactionId)
          const interactionId = JSON.stringify([session.id, event.payload.interactionId])
          routes.set(interactionId, { capture: memberCapture, nativeId: event.payload.interactionId })
          // Interaction payloads refer to the outer turn; the capture retains native/private data.
          await sink.emit({ type: event.type, payload: { ...event.payload, interactionId, turnId: activeTurnId, itemId: undefined } }, { turnId: activeTurnId })
        } else if (event.type === 'interaction/resolved' && forwarded.delete(event.payload.interactionId)) {
          const interactionId = JSON.stringify([session.id, event.payload.interactionId])
          await sink.emit({ type: event.type, payload: { ...event.payload, interactionId } }, { turnId: activeTurnId })
          routes.delete(interactionId)
        }
      }
    })().catch(cause => {
      const code = sdkError(cause).code
      if (code === 'OBSERVATION_CLOSED' || (closingSession && code === 'STREAM_CLOSED')) return
      // Failure may dispose the adapter, which drains this reader; never await that cycle here.
      if (!closing && !observation.signal.aborted) void sink?.fail(cause).catch(() => {})
    }).finally(async () => {
      for (const id of forwarded) routes.delete(JSON.stringify([session.id, id]))
      if (owner !== backend) {
        // Closing the observation can precede the native close receipt.
        await closingSession?.catch(() => {})
        try { await releaseOwner(owner) }
        catch (cause) { if (!closing) void sink?.fail(cause).catch(() => {}) }
      }
    })
    observers.add(reading)
    void reading.finally(() => observers.delete(reading)).catch(() => {})
    return session
  }
  // Observe public session streams while leaving SDK execution and interaction settlement intact.
  const openOwned = async (owner: Client, open: () => Promise<Session>, release?: () => void) => {
    owned.set(owner, release)
    try {
      if (closing) throw new HarnessSdkError('SESSION_CLOSED')
      return observe(await open(), owner)
    }
    catch (cause) {
      if (owner !== backend) {
        try { await releaseOwner(owner) }
        catch (cleanup) { throw new AggregateError([cause, cleanup], 'Swarm member initialization failed') }
      }
      throw cause
    }
  }
  const openObserved = async (open: (owner: Client) => Promise<Session>) => {
    // Native interaction IDs are unique only within one adapter/client instance.
    const owner = !capture || !mainAllocated ? backend : await createBackend!()
    mainAllocated = true
    return openOwned(owner, () => open(owner))
  }
  const sessions: Client['sessions'] = {
    ...backend.sessions, create: (...args) => openObserved(owner => owner.sessions.create(...args)),
  }
  const openSession: Client['openSession'] = (...args) => openObserved(owner => owner.openSession(...args))
  const borrowed = new Proxy(backend, { get: (target, key, receiver) => {
    if (key === 'sessions') return sessions
    if (key === 'openSession') return openSession
    return Reflect.get(target, key, receiver)
  } })
  const workflowBackend = resolveWorkflowRuntime && ((id: string): Client => {
    if (id === backend.identity.runtimeConfigId) return borrowed
    const runtime = resolveWorkflowRuntime(id)
    const create: Client['sessions']['create'] = async (options, wait) => {
      if (closing) throw new HarnessSdkError('SESSION_CLOSED')
      const { owner, params, release } = await runtime.acquire(options, wait?.signal)
      return openOwned(owner, () => owner.sessions.create(params, wait), release)
    }
    // The DSL route only opens fresh member sessions. Other operations stay on the owning Swarm client.
    return { identity: runtime.identity, sessions: { create } } as Client
  })
  const dispose = () => closing ??= (async () => {
    const errors: unknown[] = []
    try { await swarm?.dispose() } catch (cause) { errors.push(cause) }
    for (const owner of owned.keys()) try { await releaseOwner(owner) } catch (cause) { errors.push(cause) }
    observation.abort()
    await Promise.allSettled(observers)
    if (errors.length) throw new AggregateError(errors, 'Swarm client cleanup failed')
  })()
  try {
    if (capture && !createBackend) throw new Error('Captured Swarm sessions require an isolated backend factory')
    swarm = createSwarmAdapter({ backend: borrowed, modelCatalog, compose: compose && workflowBackend ? { ...compose, workflowBackend } : compose, beePromotion, ...(profileEntries ? { profileEntries } : {}) })
    const client = await createClient({
      adapter: { ...swarm, dispose, openSession: async (params, target) => {
        sink = target
        const emit: SessionEventSink['emit'] = async (event, scope) => {
          if (event.type === 'turn/started') activeTurnId = event.payload.turnId
          await target.emit(event, scope)
          if (event.type === 'turn/completed') activeTurnId = undefined
        }
        const routed = new Proxy(target, { get: (original, key) => {
          if (key === 'emit') return emit
          const value = Reflect.get(original, key, original)
          return typeof value === 'function' ? value.bind(original) : value
        } })
        return swarm!.openSession(params, routed)
      } },
      // The Host keeps the selected runtime identity; executionMode records composition.
      identity: backend.identity,
    })
    return capture || workflowBackend ? await attachInteractionCapture(client, routedCapture) : client
  } catch (cause) {
    try { await dispose() } catch (cleanup) { throw new AggregateError([cause, cleanup], 'Swarm initialization failed') }
    throw cause
  }
}
