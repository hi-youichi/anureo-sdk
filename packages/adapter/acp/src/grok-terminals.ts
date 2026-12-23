import { randomUUID } from 'node:crypto';
import { HarnessSdkError, waitForRequest } from '@anureo/sdk';
import { record } from './mapping';

export const GROK_TERMINALS_EXTENSION = { name: 'x-anureo/grok-terminals', version: '1' } as const;

export type GrokTerminalStart = {
  command: string;
  args?: string[];
  label?: string;
  outputByteLimit?: number;
};

export type GrokTerminalExit = { exitCode: number | null; signal?: string };
export type GrokTerminal = {
  id: string;
  label: string;
  status: 'running' | 'exited' | 'unavailable';
  backgrounded: boolean;
  outputOffset?: number;
  exit?: GrokTerminalExit;
};
export type GrokTerminalOutput = {
  output: string;
  truncated: boolean;
  terminal: GrokTerminal;
};
export type GrokTerminalAction = 'background' | 'stop' | 'release';
export type GrokTerminalActionResult = { status: 'backgrounded' | 'stop-requested' | 'already-exited' | 'released' };
export type GrokForegroundShell = { toolCallId: string; label: string };
export type GrokShellBackgroundResult = { status: 'background-requested' | 'backgrounded'; taskId?: string };

type Owner = { nativeId: string; cwd: string; acceptsPeerTraffic: boolean };
type Call = (method: string, params: unknown) => Promise<unknown>;
type Create = (params: unknown, onLateReply: (reply: unknown) => Promise<void>) => Promise<unknown>;
type OwnedTerminal = {
  owner: Owner;
  nativeId: string;
  info: GrokTerminal;
  waiting?: Promise<GrokTerminalExit | undefined>;
};
type ForegroundShell = GrokForegroundShell & { turnId: string };

function badReply(write = false): HarnessSdkError {
  return new HarnessSdkError('PROTOCOL_ERROR', 'Invalid Grok terminal response', false, write);
}

function payload(value: unknown, write = false): Record<string, unknown> {
  const envelope = record(value);
  if (envelope.error === 'terminal not found') throw new HarnessSdkError('GROK_TERMINAL_NOT_FOUND');
  if (typeof envelope.error === 'string') throw new HarnessSdkError('GROK_TERMINAL_FAILED');
  const body = envelope.result ?? value;
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badReply(write);
  return record(body);
}

function terminalId(value: unknown): string {
  const { terminalId } = payload(value, true);
  if (typeof terminalId !== 'string' || !terminalId) throw badReply(true);
  return terminalId;
}

function exitStatus(value: unknown): GrokTerminalExit {
  const body = record(value);
  const { exitCode, signal } = body;
  if (exitCode !== null && (typeof exitCode !== 'number' || !Number.isSafeInteger(exitCode))) throw badReply();
  return { exitCode, ...(typeof signal === 'string' ? { signal } : {}) };
}

function markExited(entry: OwnedTerminal, exit: GrokTerminalExit): void {
  entry.info = { ...entry.info, status: 'exited', exit: entry.info.exit?.signal && !exit.signal ? entry.info.exit : exit };
}

/** Controls exclusively terminals acquired through this adapter. The native list itself can span multiple sessions. */
export class GrokTerminals {
  private readonly owned = new Map<string, OwnedTerminal>();
  private readonly shells = new WeakMap<Owner, Map<string, ForegroundShell>>();
  private readonly backgroundProof = new WeakMap<Owner, Map<string, string | undefined>>();

  constructor(private readonly call: Call, private readonly create: Create, private readonly session: (id: string) => Owner, private readonly withdraw: () => Promise<void>) {}

  observeShell(owner: Owner, turnId: string | undefined, update: Record<string, unknown>): void {
    if (!turnId || update.sessionUpdate !== 'tool_call_update' || typeof update.toolCallId !== 'string') return;
    let shells = this.shells.get(owner);
    if (update.status === 'completed' || update.status === 'failed' || update.status === 'cancelled') {
      shells?.delete(update.toolCallId);
      return;
    }
    const tool = record(record(update._meta)['x.ai/tool']);
    if (tool.name !== 'run_terminal_command' || tool.namespace !== 'grok_build') return;
    if (!shells) { shells = new Map(); this.shells.set(owner, shells); }
    for (const [id, shell] of shells) if (shell.turnId !== turnId) shells.delete(id);
    if (this.backgroundProof.get(owner)?.has(update.toolCallId)) return;
    const description = record(tool.input).description;
    const label = typeof description === 'string' && description.trim() ? description.trim().slice(0, 120) : 'Shell';
    shells.set(update.toolCallId, { toolCallId: update.toolCallId, turnId, label });
  }

  observeBackgroundedShell(owner: Owner, update: Record<string, unknown>): void {
    if (update.sessionUpdate !== 'task_backgrounded' || typeof update.task_id !== 'string') return;
    const id = typeof update.tool_call_id === 'string' ? update.tool_call_id : update.task_id;
    let proof = this.backgroundProof.get(owner);
    if (!this.shells.get(owner)?.delete(id) && !proof?.has(id)) return;
    if (!proof) { proof = new Map(); this.backgroundProof.set(owner, proof); }
    proof.set(id, update.task_id);
    if (proof.size > 64) proof.delete(proof.keys().next().value!);
  }

  listForegroundShells(sessionId: string, turnId: string | undefined): GrokForegroundShell[] {
    const owner = this.session(sessionId);
    return [...(this.shells.get(owner)?.values() ?? [])].filter(shell => shell.turnId === turnId)
      .map(({ toolCallId, label }) => ({ toolCallId, label }));
  }

  async backgroundForegroundShell(sessionId: string, turnId: string | undefined, toolCallId: string): Promise<GrokShellBackgroundResult> {
    const owner = this.session(sessionId);
    if (!turnId || this.shells.get(owner)?.get(toolCallId)?.turnId !== turnId) throw new HarnessSdkError('GROK_TERMINAL_NOT_FOUND');
    let proof = this.backgroundProof.get(owner);
    if (!proof) { proof = new Map(); this.backgroundProof.set(owner, proof); }
    if (proof.has(toolCallId)) throw new HarnessSdkError('SESSION_BUSY');
    proof.set(toolCallId, undefined);
    try {
      payload(await this.call('_x.ai/terminal/background', { sessionId: owner.nativeId, terminalId: toolCallId }), true);
      const deadline = Date.now() + 1_000;
      while (owner.acceptsPeerTraffic) {
        const taskId = proof.get(toolCallId);
        if (taskId) return { status: 'backgrounded', taskId };
        if (Date.now() >= deadline) break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      return { status: 'background-requested' };
    } finally {
      if (proof.get(toolCallId) === undefined) proof.delete(toolCallId);
    }
  }

  async start(sessionId: string, command: GrokTerminalStart): Promise<GrokTerminal> {
    const owner = this.session(sessionId);
    const outputByteLimit = command.outputByteLimit ?? 65_536;
    const label = (command.label?.trim() || command.command.split(/[\\/]/).at(-1) || 'Terminal').slice(0, 120);
    if (!command.command.trim() || !Number.isSafeInteger(outputByteLimit) || outputByteLimit < 1) throw new HarnessSdkError('INVALID_PARAMS');
    const response = await this.create({
      sessionId: owner.nativeId, cwd: owner.cwd, command: command.command, args: command.args ?? [], outputByteLimit,
    }, async reply => {
      const id = terminalId(reply);
      if ([...this.owned.values()].some(entry => entry.nativeId === id)) return;
      try { await this.cleanup(owner, id); }
      catch (error) {
        // A still-attached operator can resolve an acquired terminal if cleanup could not be confirmed.
        if (!owner.acceptsPeerTraffic) throw error;
        this.retain(owner, id, label);
      }
    });
    const nativeId = terminalId(response);
    if ([...this.owned.values()].some(entry => entry.nativeId === nativeId)) throw badReply(true);
    if (!owner.acceptsPeerTraffic) {
      await this.cleanup(owner, nativeId);
      throw new HarnessSdkError('SESSION_CLOSED');
    }
    return this.retain(owner, nativeId, label);
  }

  private retain(owner: Owner, nativeId: string, label: string): GrokTerminal {
    const id = randomUUID();
    const info: GrokTerminal = { id, label, status: 'running', backgrounded: false };
    this.owned.set(id, { owner, nativeId, info });
    return { ...info };
  }

  async list(sessionId: string): Promise<GrokTerminal[]> {
    const owner = this.session(sessionId);
    const before = [...this.owned.values()].filter(entry => entry.owner === owner);
    let rows: unknown;
    try {
      rows = payload(await this.call('_x.ai/terminal/list', { sessionId: owner.nativeId })).terminals;
    } catch (error) {
      if (error instanceof HarnessSdkError && error.details?.nativeCode === -32601) await this.withdraw();
      throw error;
    }
    if (!Array.isArray(rows)) throw badReply();
    const statuses = new Map(rows.map(value => { const data = record(value); return [data.terminalId, data] as const; }));
    if (!owner.acceptsPeerTraffic) throw new HarnessSdkError('SESSION_CLOSED');
    return before.filter(entry => this.owned.has(entry.info.id)).map(entry => {
      const row = statuses.get(entry.nativeId);
      if (typeof row?.outputOffset === 'number' && Number.isSafeInteger(row.outputOffset) && row.outputOffset >= 0) {
        entry.info = { ...entry.info, outputOffset: Math.max(row.outputOffset, entry.info.outputOffset ?? 0) };
      }
      if (row?.status === 'exited' && (row.exitCode === null || Number.isSafeInteger(row.exitCode))) {
        markExited(entry, exitStatus(row));
      } else if (row?.status === 'connected' && entry.info.status === 'unavailable') {
        entry.info = { ...entry.info, status: 'running' };
      } else if (!row && entry.info.status === 'running') {
        entry.info = { ...entry.info, status: 'unavailable' };
      }
      return structuredClone(entry.info);
    });
  }

  async output(sessionId: string, id: string): Promise<GrokTerminalOutput> {
    const entry = this.terminal(sessionId, id);
    const value = payload(await this.call('_x.ai/terminal/output', this.target(entry)));
    if (typeof value.output !== 'string' || typeof value.truncated !== 'boolean') throw badReply();
    if (value.exitStatus !== undefined && value.exitStatus !== null) markExited(entry, exitStatus(value.exitStatus));
    else if (entry.info.status === 'unavailable') entry.info = { ...entry.info, status: 'running' };
    return { output: value.output, truncated: value.truncated, terminal: structuredClone(entry.info) };
  }

  async wait(sessionId: string, id: string, timeoutMs = 5_000): Promise<GrokTerminal> {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new HarnessSdkError('INVALID_PARAMS');
    const entry = this.terminal(sessionId, id);
    const deadline = Date.now() + timeoutMs;
    if (!entry.info.exit && !entry.info.backgrounded) {
      const waiting = entry.waiting ??= this.call('_x.ai/terminal/wait_for_exit', this.target(entry)).then(result => {
        const exit = exitStatus(payload(result));
        markExited(entry, exit);
        return exit;
      }).finally(() => { entry.waiting = undefined; });
      try { await waitForRequest(() => waiting, {}, timeoutMs); }
      catch (error) {
        if (!(error instanceof HarnessSdkError) || (error.code !== 'REQUEST_TIMEOUT'
          && !(error.code === 'GROK_TERMINAL_NOT_FOUND' && entry.info.backgrounded))) throw error;
      }
    }
    // Backgrounding releases Grok's foreground waiter before the underlying process exits.
    while (!entry.info.exit && entry.info.backgrounded && Date.now() < deadline) {
      try { await waitForRequest(() => this.output(sessionId, id), {}, Math.max(1, deadline - Date.now())); }
      catch (error) {
        if (error instanceof HarnessSdkError && error.code === 'REQUEST_TIMEOUT') break;
        throw error;
      }
      if (!entry.info.exit) await new Promise(resolve => setTimeout(resolve, Math.min(125, Math.max(0, deadline - Date.now()))));
    }
    return structuredClone(entry.info);
  }

  async command(sessionId: string, id: string, action: GrokTerminalAction): Promise<GrokTerminalActionResult> {
    const entry = this.terminal(sessionId, id);
    const target = this.target(entry);
    if (action === 'background') {
      if ((await this.output(sessionId, id)).terminal.status === 'exited') return { status: 'already-exited' };
      entry.info = { ...entry.info, backgrounded: true };
      try { payload(await this.call('_x.ai/terminal/background', target), true); }
      catch (error) {
        if (!(error instanceof HarnessSdkError && error.outcomeUnknown)) entry.info = { ...entry.info, backgrounded: false };
        throw error;
      }
      return { status: 'backgrounded' };
    }
    if (action === 'stop') {
      return { status: (await this.stop(entry.owner, entry.nativeId)) === 'killed' ? 'stop-requested' : 'already-exited' };
    }
    if (!entry.info.exit) await this.cleanup(entry.owner, entry.nativeId);
    else payload(await this.call('_x.ai/terminal/release', target), true);
    this.owned.delete(id);
    return { status: 'released' };
  }

  async close(owner: Owner): Promise<void> {
    const entries = [...this.owned.values()].filter(entry => entry.owner === owner);
    const settled = await Promise.allSettled(entries.map(async entry => {
      if (entry.info.exit) payload(await this.call('_x.ai/terminal/release', this.target(entry)), true);
      else await this.cleanup(owner, entry.nativeId);
      this.owned.delete(entry.info.id);
    }));
    if (settled.some(result => result.status === 'rejected')) {
      throw new HarnessSdkError('RESULT_UNKNOWN', 'Could not verify Grok terminal cleanup', false, true);
    }
  }

  private terminal(sessionId: string, id: string): OwnedTerminal {
    const owner = this.session(sessionId);
    const entry = this.owned.get(id);
    if (!entry || entry.owner !== owner) throw new HarnessSdkError('GROK_TERMINAL_NOT_FOUND');
    return entry;
  }

  private target(entry: OwnedTerminal): { sessionId: string; terminalId: string } {
    return { sessionId: entry.owner.nativeId, terminalId: entry.nativeId };
  }

  private async stop(owner: Owner, terminalId: string): Promise<'killed' | 'already_exited'> {
    const { outcome } = payload(await this.call('_x.ai/terminal/kill', { sessionId: owner.nativeId, terminalId }), true);
    if (outcome !== 'killed' && outcome !== 'already_exited') throw badReply(true);
    return outcome;
  }

  private async cleanup(owner: Owner, terminalId: string): Promise<void> {
    await this.stop(owner, terminalId);
    payload(await this.call('_x.ai/terminal/release', { sessionId: owner.nativeId, terminalId }), true);
  }
}
